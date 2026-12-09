import { createWriteStream } from 'node:fs';
import { open } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { HttpError } from './http-error.mjs';

export const defaultUploadMaxBytes = 4 * 1024 ** 3;
export const uploadInactivityMs = 60_000;

const types = new Map([
  ['.mp4', 'video/mp4'],
  ['.mov', 'video/quicktime'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.png', 'image/png'],
  ['.webp', 'image/webp'],
]);

export function describeUpload(request, originalName, maxBytes, imagesOnly) {
  if (!originalName?.trim() || [...originalName].length > 255 || /[/\\\p{Cc}]/u.test(originalName)) {
    throw new HttpError(400, 'FILENAME_INVALID', '文件名无效');
  }
  const suffix = extname(originalName);
  const extension = suffix.toLowerCase();
  const mimeType = types.get(extension);
  if (!mimeType || (imagesOnly && !mimeType.startsWith('image/')) ||
      request.headers['content-type']?.toLowerCase() !== mimeType) {
    const message = imagesOnly ? '只支持 JPG、PNG、WEBP' : '只支持 MP4、MOV、JPG、PNG、WEBP';
    throw new HttpError(415, 'FILE_TYPE_NOT_ALLOWED', message);
  }
  const length = request.headers['content-length'];
  if (!/^\d+$/.test(length ?? '')) throw new HttpError(411, 'LENGTH_REQUIRED', '缺少文件大小');
  const size = Number(length);
  if (size === 0) throw new HttpError(400, 'FILE_EMPTY', '文件为空');
  if (size > maxBytes) throw new HttpError(413, 'FILE_TOO_LARGE', '文件超过大小上限');
  return { originalName, title: originalName.slice(0, -suffix.length), extension, mimeType, size };
}

export function incompleteUpload() {
  return new HttpError(400, 'UPLOAD_INCOMPLETE', '文件上传不完整，请重试');
}

export async function receiveFile(request, filename, expectedSize) {
  let received = 0;
  try {
    await pipeline(async function* () {
      for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        received += chunk.length;
        if (received > expectedSize) throw incompleteUpload();
        yield chunk;
      }
      if (!request.complete || received !== expectedSize) throw incompleteUpload();
    }, createWriteStream(filename, { flags: 'wx', mode: 0o600, flush: true }));
  } catch (error) {
    if (error.code === 'ECONNRESET' || (request.aborted && error.code === 'ERR_STREAM_PREMATURE_CLOSE')) {
      throw incompleteUpload();
    }
    throw error;
  }
}

export function storedFilePath(dataDir, storagePath) {
  if (!/^storage\/\d{4}\/(0[1-9]|1[0-2])\/[0-9a-f-]{36}\.[a-z0-9]+$/.test(storagePath) ||
      !types.has(extname(storagePath))) {
    throw new Error('素材存储路径无效');
  }
  return join(dataDir, storagePath);
}

export async function sendDownload(response, dataDir, record) {
  const missing = new HttpError(404, 'FILE_NOT_FOUND', '素材文件不存在');
  let file;
  try {
    file = await open(storedFilePath(dataDir, record.storagePath), 'r');
  } catch (error) {
    if (error.code === 'ENOENT') throw missing;
    throw error;
  }

  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw missing;
    if (stat.size !== record.size) throw new Error('素材文件大小与登记不一致');
    if (!/^[A-Z]{2,4}-[PC]?\d{4,}$/.test(record.code)) throw new Error('素材编号无效');
    const extension = extname(record.storagePath);
    const title = record.title.replace(/[/\\:*?"<>|\p{Cc}]/gu, '_').replace(/[. ]+$/u, '') || '素材';
    const suffix = encodeURIComponent(`${record.code}_${title}${extension}`)
      .replace(/['()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
    response.writeHead(200, {
      'Content-Type': types.get(extension),
      'Content-Length': stat.size,
      'Content-Disposition': `attachment; filename="${record.code}${extension}"; filename*=UTF-8''${suffix}`,
    });
    await pipeline(file.createReadStream(), response);
  } finally {
    await file.close();
  }
}
