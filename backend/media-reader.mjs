import { execFile } from 'node:child_process';
import { open, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { HttpError } from './http-error.mjs';
import { storedFilePath } from './file-storage.mjs';

const convert = promisify(execFile);
const imageFormats = new Map([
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

export function createMediaReader(dataDir, ffmpeg = 'ffmpeg') {
  const thumbnailDir = join(dataDir, 'thumbnails');
  const pending = new Map();
  let conversion = Promise.resolve();

  async function preview(request, response, record) {
    let file;
    try {
      file = await open(storedFilePath(dataDir, record.storagePath), 'r');
    } catch (error) {
      if (error.code === 'ENOENT') throw missing();
      throw error;
    }
    try {
      const stat = await file.stat();
      if (!stat.isFile()) throw missing();
      if (stat.size !== record.size) throw new Error('素材文件大小与登记不一致');
      const etag = '"' + stat.size.toString(16) + '-' + Math.trunc(stat.mtimeMs).toString(16) + '"';
      const headers = { 'Content-Type': record.mimeType, 'Cache-Control': 'private, no-cache', ETag: etag };
      const video = record.mimeType.startsWith('video/');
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

  async function makeThumbnail(path, format, filename) {
    await mkdir(thumbnailDir, { recursive: true });
    const tempFile = filename + '.part';
    try {
      const { stdout } = await convert(ffmpeg, [
        '-nostdin', '-v', 'error', '-protocol_whitelist', 'file,pipe',
        '-f', format, '-max_pixels', '60000000', '-threads', '1', '-i', path,
        '-frames:v', '1', '-filter_threads', '1',
        '-vf', "scale=w='min(480,iw)':h='min(480,ih)':force_original_aspect_ratio=decrease",
        '-threads', '1', '-f', 'image2pipe', '-c:v', 'mjpeg', 'pipe:1',
      ], { encoding: 'buffer', timeout: 15_000, maxBuffer: 2 * 1024 * 1024, windowsHide: true });
      if (!stdout.length) throw new Error('图片解码结果为空');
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
    const format = imageFormats.get(record.mimeType);
    if (!format) throw new HttpError(404, 'THUMBNAIL_UNAVAILABLE', '该素材暂无缩略图');
    const path = storedFilePath(dataDir, record.storagePath);
    const file = await open(path, 'r').catch((error) => {
      if (error.code === 'ENOENT') throw missing();
      throw error;
    });
    let stat;
    try { stat = await file.stat(); }
    finally { await file.close(); }
    if (!stat.isFile()) throw missing();
    const version = 'thumb-' + stat.size.toString(16) + '-' + Math.trunc(stat.mtimeMs).toString(16);
    const etag = '"' + version + '"';
    const headers = { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, no-cache', ETag: etag };
    if (fresh(request, etag)) return response.writeHead(304, headers).end();
    const basename = path.split(/[\\/]/).at(-1);
    const filename = join(thumbnailDir, basename + '-' + version + '.jpg');
    let image;
    try {
      image = await readFile(filename);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      if (!pending.has(filename)) {
        if (pending.size >= 40) throw new HttpError(503, 'THUMBNAIL_BUSY', '缩略图正在处理，请稍后再试');
        const job = conversion.then(() => makeThumbnail(path, format, filename));
        conversion = job.catch(() => {});
        pending.set(filename, job);
        job.then(() => pending.delete(filename), () => pending.delete(filename));
      }
      image = await pending.get(filename);
    }
    response.writeHead(200, { ...headers, 'Content-Length': image.length });
    response.end(request.method === 'HEAD' ? undefined : image);
  }

  return { preview, thumbnail };
}
