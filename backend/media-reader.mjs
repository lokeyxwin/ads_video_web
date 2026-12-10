import { execFile } from 'node:child_process';
import { open, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { HttpError } from './http-error.mjs';
import { storedFilePath } from './file-storage.mjs';

const convert = promisify(execFile);
const inputFormats = new Map([
  ['video/mp4', 'mov'], ['video/quicktime', 'mov'],
  ['image/jpeg', 'jpeg_pipe'], ['image/png', 'png_pipe'], ['image/webp', 'webp_pipe'],
]);
const missing = () => new HttpError(404, 'FILE_NOT_FOUND', '素材文件不存在');

function parseRange(value, size) {
  const parts = /^bytes=(\d*)-(\d*)$/.exec(value);
  if (!parts || (!parts[1] && !parts[2])) return null;
  const start = parts[1] ? Number(parts[1]) : Math.max(0, size - Number(parts[2]));
  const end = !parts[1] || !parts[2] ? size - 1 : Math.min(size - 1, Number(parts[2]));
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= size) return null;
  return { start, end };
}

function fresh(request, etag) {
  const tags = request.headers['if-none-match']?.split(',').map((part) => part.trim());
  return tags?.some((tag) => tag === '*' || tag.replace(/^W\//, '') === etag);
}

function queue(limit, errorCode, message) {
  const pending = new Map();
  let tail = Promise.resolve();
  return (key, run) => {
    const current = pending.get(key);
    if (current) return current;
    if (pending.size >= limit) throw new HttpError(503, errorCode, message);
    const job = tail.then(run);
    tail = job.then(() => {}, () => {});
    pending.set(key, job);
    job.then(() => pending.delete(key), () => pending.delete(key));
    return job;
  };
}

async function fileInfo(path) {
  const info = await stat(path).catch((error) => {
    if (error.code === 'ENOENT') throw missing();
    throw error;
  });
  if (!info.isFile()) throw missing();
  return info;
}

async function cachedFile(path) {
  try { return (await stat(path)).isFile(); }
  catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

export function createMediaReader(dataDir, ffmpeg = 'ffmpeg') {
  const thumbnailDir = join(dataDir, 'thumbnails');
  const previewDir = join(dataDir, 'playback');
  const thumbnails = queue(40, 'THUMBNAIL_BUSY', '缩略图正在处理，请稍后再试');
  const renders = queue(4, 'PREVIEW_BUSY', '预览任务较多，请稍后再试');
  const probes = queue(24, 'PREVIEW_BUSY', '预览任务较多，请稍后再试');
  const codecs = new Map();

  async function source(record) {
    const path = storedFilePath(dataDir, record.storagePath);
    const info = await fileInfo(path);
    if (info.size !== record.size) throw new Error('素材文件大小与登记不一致');
    const version = info.size.toString(16) + '-' + Math.trunc(info.mtimeMs).toString(16);
    return { path, version, format: inputFormats.get(record.mimeType), video: record.mimeType.startsWith('video/') };
  }

  function input({ format, path }) {
    return [
      '-nostdin', '-protocol_whitelist', 'file,pipe', '-f', format,
      '-max_pixels', '60000000', '-threads', '1', '-i', path,
    ];
  }

  function isHevc(original, key) {
    if (!codecs.has(key)) {
      const result = probes(key, async () => {
        try {
          const { stderr } = await convert(ffmpeg, [
            '-hide_banner', '-v', 'info', ...input(original),
            '-map', '0:V:0', '-c:v', 'copy', '-frames:v', '1', '-f', 'null', '-',
          ], { timeout: 8000, maxBuffer: 128 * 1024, windowsHide: true });
          return /Stream #0:\d+[^\r\n]*Video: hevc\b/.test(stderr);
        } catch (error) {
          console.warn('读取视频编码失败', error.code ?? error.name);
          return false;
        }
      });
      if (codecs.size >= 128) codecs.delete(codecs.keys().next().value);
      codecs.set(key, result);
    }
    return codecs.get(key);
  }

  async function makePlayback(original, output) {
    if (await cachedFile(output)) return;
    await mkdir(previewDir, { recursive: true, mode: 0o700 });
    const temporary = output + '.part.mp4';
    try {
      await convert(ffmpeg, [
        '-v', 'error', '-y', ...input(original), '-map', '0:V:0', '-map', '0:a:0?',
        '-filter_threads', '1', '-vf',
        "scale=w='min(1280,iw)':h='min(1280,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
        '-c:v', 'libx264', '-threads', '2', '-preset', 'ultrafast', '-crf', '25', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', temporary,
      ], { timeout: 180_000, maxBuffer: 512 * 1024, windowsHide: true });
      await rename(temporary, output);
    } catch (error) {
      console.warn('生成兼容视频预览失败', error.code ?? error.name);
      throw new HttpError(415, 'PREVIEW_UNAVAILABLE', '无法生成兼容视频预览，可以下载原件');
    } finally {
      await rm(temporary, { force: true });
    }
  }

  async function playbackFile(record, format) {
    const original = await source(record);
    if (!original.video) throw new HttpError(400, 'PREVIEW_FORMAT_INVALID', '图片素材请直接预览原图');
    const key = basename(original.path) + '-' + original.version;
    const filename = join(previewDir, key + '-h264-v1.mp4');
    if (await cachedFile(filename)) return filename;
    if (format === 'browser' && !await isHevc(original, key)) return null;
    await renders(filename, () => makePlayback(original, filename));
    return filename;
  }

  async function preview(request, response, record, format) {
    if (format !== null && format !== undefined && !['browser', 'compatible'].includes(format)) {
      throw new HttpError(400, 'PREVIEW_FORMAT_INVALID', '预览格式无效');
    }
    if (format) request.setTimeout(0);
    const converted = format ? await playbackFile(record, format) : null;
    if (request.aborted || response.destroyed) return;
    const path = converted || storedFilePath(dataDir, record.storagePath);
    const type = converted ? 'video/mp4' : record.mimeType;
    let file;
    try {
      file = await open(path, 'r');
    } catch (error) {
      if (error.code === 'ENOENT') throw missing();
      throw error;
    }
    try {
      const stat = await file.stat();
      if (!stat.isFile()) throw missing();
      if (!converted && stat.size !== record.size) throw new Error('素材文件大小与登记不一致');
      const etag = '"' + stat.size.toString(16) + '-' + Math.trunc(stat.mtimeMs).toString(16) + '"';
      const headers = { 'Content-Type': type, 'Cache-Control': 'private, no-cache', ETag: etag };
      const video = type.startsWith('video/');
      if (video) headers['Accept-Ranges'] = 'bytes';
      if (fresh(request, etag)) return response.writeHead(304, headers).end();
      const range = video && request.headers.range && (!request.headers['if-range'] || request.headers['if-range'] === etag);
      const segment = range ? parseRange(request.headers.range, stat.size) : undefined;
      if (segment === null) {
        throw new HttpError(416, 'RANGE_INVALID', '请求的视频范围无效', { 'Content-Range': 'bytes */' + stat.size });
      }
      headers['Content-Length'] = segment ? segment.end - segment.start + 1 : stat.size;
      if (segment) headers['Content-Range'] = 'bytes ' + segment.start + '-' + segment.end + '/' + stat.size;
      response.writeHead(segment ? 206 : 200, headers);
      if (request.method === 'HEAD') return response.end();
      await pipeline(file.createReadStream(segment), response);
    } finally {
      await file.close();
    }
  }

  async function makeThumbnail(original, filename) {
    await mkdir(thumbnailDir, { recursive: true });
    const tempFile = filename + '.part';
    try {
      const { stdout } = await convert(ffmpeg, [
        '-v', 'error', ...input(original), '-map', original.video ? '0:V:0' : '0:v:0',
        '-frames:v', '1', '-filter_threads', '1',
        '-vf', "scale=w='min(480,iw)':h='min(480,ih)':force_original_aspect_ratio=decrease",
        '-threads', '1', '-f', 'image2pipe', '-c:v', 'mjpeg', 'pipe:1',
      ], { encoding: 'buffer', timeout: 15_000, maxBuffer: 2 * 1024 * 1024, windowsHide: true });
      if (!stdout.length) throw new Error('首帧解码结果为空');
      await writeFile(tempFile, stdout, { mode: 0o600 });
      await rename(tempFile, filename);
      return stdout;
    } catch (error) {
      console.error('生成素材缩略图失败', error.code ?? error.name);
      throw new HttpError(415, 'THUMBNAIL_UNAVAILABLE', '暂时无法生成缩略图');
    } finally {
      await rm(tempFile, { force: true });
    }
  }

  async function thumbnail(request, response, record) {
    const original = await source(record);
    if (!original.format) throw new HttpError(404, 'THUMBNAIL_UNAVAILABLE', '该素材暂无缩略图');
    const version = 'thumb-' + original.version;
    const etag = '"' + version + '"';
    const headers = { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, no-cache', ETag: etag };
    if (fresh(request, etag)) return response.writeHead(304, headers).end();
    const filename = join(thumbnailDir, basename(original.path) + '-' + version + '.jpg');
    let image;
    try { image = await readFile(filename); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      image = await thumbnails(filename, () => makeThumbnail(original, filename));
    }
    response.writeHead(200, { ...headers, 'Content-Length': image.length });
    response.end(request.method === 'HEAD' ? undefined : image);
  }

  return { preview, thumbnail };
}
