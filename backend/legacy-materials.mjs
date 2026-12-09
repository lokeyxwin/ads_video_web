import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { storedFilePath } from './file-storage.mjs';

export async function readOptional(path, encoding) {
  try {
    return await readFile(path, encoding);
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

export async function readLegacyMaterials(dataDir) {
  const files = [['raw', 'raw-materials.jsonl'], ['cut', 'cuts.jsonl'], ['cover', 'covers.jsonl']];
  const oldJournal = JSON.parse(await readOptional(join(dataDir, '.upload-transaction.json'), 'utf8') ?? 'null');
  const oldCounters = JSON.parse(await readOptional(join(dataDir, 'counters.json'), 'utf8') ?? '{}');
  const records = [];
  const counters = new Map(Object.entries(oldCounters).map(([projectId, counts]) =>
    [projectId, typeof counts === 'number' ? { raw: counts } : counts]));

  for (const [kind, filename] of files) {
    let log = await readOptional(join(dataDir, filename));
    if (log === undefined && kind === 'raw') log = await readOptional(join(dataDir, 'materials.jsonl'));
    if (oldJournal?.record?.kind === kind) {
      const { offset, record, previousCounter } = oldJournal;
      const entry = Buffer.from(JSON.stringify(record) + '\n');
      const tail = log?.subarray(offset);
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > (log?.length ?? -1) ||
          !tail.equals(entry.subarray(0, tail.length))) {
        throw new Error('旧素材登记日志与恢复记录不一致');
      }
      if (tail.length !== entry.length) {
        log = log.subarray(0, offset);
        if (!counters.has(record.projectId)) counters.set(record.projectId, {});
        counters.get(record.projectId)[kind] = previousCounter ?? 0;
      }
    }
    if (!log) continue;
    for (const line of log.toString('utf8').split('\n').filter(Boolean)) {
      const record = JSON.parse(line);
      const sequence = Number(/^[A-Z]{2,4}-[PC]?(\d{4,})$/.exec(record.code)?.[1]);
      if (record.kind !== kind || !Number.isSafeInteger(sequence) || sequence < 1) {
        throw new Error('旧素材编号或分类无效');
      }
      storedFilePath(dataDir, record.storagePath);
      records.push(record);
      if (!counters.has(record.projectId)) counters.set(record.projectId, {});
      const project = counters.get(record.projectId);
      project[kind] = Math.max(project[kind] ?? 0, sequence);
    }
  }
  return { records, counters };
}
