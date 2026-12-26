import { afterEach, describe, expect, it, vi } from 'vitest';
import type { App } from 'obsidian';
import { LocalLogger, readLog, redact, errorDetail } from './diagnostic-log';
import { boundedFlush, trimReport } from './local-diagnostics';
function fixture() {
  const files = new Map<string, string>(); const folders = new Set<string>(); const local = new Map<string, unknown>();
  const adapter = { exists: async (path: string) => files.has(path) || folders.has(path),
    read: async (path: string) => { if (!files.has(path)) throw new Error('missing'); return files.get(path)!; },
    write: vi.fn(async (path: string, text: string) => { files.set(path, text); }), mkdir: async (path: string) => { folders.add(path); },
    rename: async (source: string, target: string) => { files.set(target, files.get(source)!); files.delete(source); }, remove: async (path: string) => { files.delete(path); } };
  const app = { vault: { configDir: '.obsidian', adapter }, loadLocalStorage: (key: string) => local.get(key), saveLocalStorage: (key: string, value: unknown) => local.set(key, value) } as unknown as App;
  return { files, adapter, logger: new LocalLogger(app, 'clipmd', '1.0.29') };
}
afterEach(() => { vi.useRealTimers(); });
describe('bounded detailed diagnostics', () => {
  it('recovers an error buffered by a failed write before a queued report flush completes', async () => {
    const { logger, adapter, files } = fixture(); await logger.flush();
    adapter.write.mockRejectedValueOnce(new Error('disk temporarily unavailable'));
    logger.log('sync.failed', {}, 'error', undefined, new Error('must survive'));
    await logger.flush();
    expect(readLog(files.get(logger.path)!).entries[0].details?.message).toBe('must survive');
    logger.stop();
  });
  it('scrubs credentials, private paths, links, emails and nested causes before persistence', async () => {
    const { logger, files } = fixture();
    const cause = new Error('Authorization: Bearer private-key\n/Users/private/file.md https://example.com/?secret=private');
    const error = new Error('write failed clip2md_12345678_sensitive person@example.com', { cause });
    logger.log('sync.failed', { taskId: 7 }, 'error', undefined, error);
    await logger.flush();
    const text = files.get(logger.path)!;
    expect(text).not.toMatch(/private-key|\/Users\/private|example.com|sensitive|person@/);
    const entry = readLog(text).entries[0];
    expect(entry.details?.cause?.name).toBe('Error'); expect(entry.fields.taskId).toBe(7);
    const cyclic = { name: 'Error', message: 'cycle', cause: {} }; cyclic.cause = cyclic;
    expect(errorDetail(cyclic)?.cause).toBeUndefined();
    expect(redact('at app://x/.obsidian/plugins/clipmd/main.js:1:123')).toContain('clipmd/main.js:1:123');
    expect(redact('write failed Notes/私人笔记.md and Command failed: ffmpeg --private-option')).not.toMatch(/私人笔记|--private-option/);
    expect(redact('原站媒体返回 HTTP 403（text/html），未取得完整媒体')).toBe('原站媒体返回 HTTP 403（text/html），未取得完整媒体');
    expect(redact('原站媒体返回 HTTP 503（text/plain; charset=UTF-8），未取得完整媒体')).toBe('原站媒体返回 HTTP 503（text/plain; charset=UTF-8），未取得完整媒体');
    const summaryError = '原站媒体返回 HTTP 403（text/html），未取得完整媒体（共尝试 2 个节点：upos-sz-mirrorcosov.bilivideo.com:567，upos-hz-mirrorakam.akamaized.net:403）；主节点失败：原站媒体返回 HTTP 567（text/html; charset=UTF-8），未取得完整媒体（共尝试 3 个节点：upos-sz-mirrorcosov.bilivideo.com:567×2，upos-hz-mirrorakam.akamaized.net:403）';
    expect(redact(summaryError)).toBe(summaryError);
    expect(redact('写入失败（Notes/私人笔记.md），以及 text/secret.md 和 video/private.mp4')).toBe('写入失败（[path]），以及 [path] 和 [path]');
    logger.log('queue.failed', { taskId: 48991 }, 'error', undefined, Object.assign(new Error('原站媒体返回 HTTP 403（text/html），未取得完整媒体'), { status: 403 }));
    await logger.flush();
    const httpEntry = readLog(files.get(logger.path)!).entries.at(-1)!;
    expect(httpEntry.fields.httpStatus).toBe(403);
    expect(httpEntry.details?.message).toBe('原站媒体返回 HTTP 403（text/html），未取得完整媒体');
    logger.stop();
  });
  it('batches ordinary logs and flushes immediately after errors', async () => {
    vi.useFakeTimers(); const { logger, adapter } = fixture(); await logger.flush(); adapter.write.mockClear();
    logger.log('sync.started'); await vi.advanceTimersByTimeAsync(4999); expect(adapter.write).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1); expect(adapter.write).toHaveBeenCalledOnce();
    logger.log('sync.failed', {}, 'error', undefined, new Error('failure'));
    await vi.advanceTimersByTimeAsync(0); expect(adapter.write).toHaveBeenCalledTimes(2);
    logger.stop();
  });
  it('redacts long path components completely and scrubs text that already contains markers', () => {
    const privateName = 'private'.repeat(1000);
    expect(redact(`write [path] ${privateName}/note.md`)).toBe('write [path] [path]');
    expect(redact(`write Notes/${privateName}`)).toBe('write [path]');
    expect(redact('[path] Authorization: Bearer secret-value')).toBe('[path] [credential]');
  });
  it('handles long non-matches within the redaction budget', () => {
    const text = 'a.'.repeat(32768);
    const started = performance.now();
    expect(redact(text, 65536)).toBe(text);
    expect(performance.now() - started).toBeLessThan(500);
  });
  it('cleans seven-day history, preserves optional details and ignores fields an old reader drops', async () => {
    const { logger, files } = fixture(); logger.log('plugin.start'); await logger.flush();
    const file = readLog(files.get(logger.path)!);
    file.entries[0].time = new Date(Date.now() - 8 * 86400000).toISOString();
    files.set(logger.path, JSON.stringify(file));
    logger.log('sync.finished'); await logger.flush();
    expect(readLog(files.get(logger.path)!).entries.map(entry => entry.event)).toEqual(['sync.finished']);
    logger.stop();
  });
  it('bounds plugin flush to two seconds and distinguishes failure, timeout and missing capability', async () => {
    vi.useFakeTimers();
    expect(await boundedFlush({ clipmd: async () => { throw new Error('disk'); } })).toEqual({ clipmd: 'error' });
    const timedOut = boundedFlush({ clipmd: () => new Promise(() => {}) });
    await vi.advanceTimersByTimeAsync(2000);
    expect(await timedOut).toEqual({ clipmd: 'timeout' });
    expect((await boundedFlush({})).clipmd).toBe('unavailable');
  });
  it('protects the latest 200 available errors while enforcing the byte limit', async () => {
    const { logger, files } = fixture(); logger.log('sync.failed', {}, 'error', undefined, new Error('x'.repeat(2048))); await logger.flush();
    const base = readLog(files.get(logger.path)!).entries[0];
    const entries = Array.from({ length: 700 }, (_, index) => ({ ...base, time: new Date(index * 1000).toISOString(), level: index < 400 ? 'info' as const : 'error' as const }));
    const report = { logs: [{ entries }], discarded: { info: 0, warn: 0, error: 0 }, protectedErrors: 0 };
    trimReport(report, 1200 * 1024);
    expect(report.protectedErrors).toBe(200);
    const errors = report.logs[0].entries.filter(entry => entry.level === 'error');
    expect(errors.length).toBeGreaterThanOrEqual(200);
    expect(errors.slice(-200).map(entry => entry.time)).toEqual(entries.slice(-200).map(entry => entry.time));
    expect(new TextEncoder().encode(JSON.stringify(report)).length).toBeLessThanOrEqual(1200 * 1024);
    logger.stop();
  });
  it('retains structured queue outcome, cancellation and artifact count fields while filtering arbitrary strings', async () => {
    const { logger, files } = fixture();
    logger.log('queue.finished', {
      taskId: 62555,
      feature: 'comments',
      status: 'complete',
      outcome: 'empty',
      resultCount: 0,
      resultType: 'verified_empty',
      skipReason: 'zero_comments',
      localArtifactCount: 0,
      cancelReason: 'note_missing',
      resolution: '360x640',
      message: 'should be filtered out because message is not in FIELDS',
    });
    await logger.flush();
    const entry = readLog(files.get(logger.path)!).entries[0];
    expect(entry.fields).toMatchObject({
      taskId: 62555,
      feature: 'comments',
      status: 'complete',
      outcome: 'empty',
      resultCount: 0,
      resultType: 'verified_empty',
      skipReason: 'zero_comments',
      localArtifactCount: 0,
      cancelReason: 'note_missing',
      resolution: '360x640',
    });
    expect(entry.fields).not.toHaveProperty('message');
    logger.stop();
  });
  it('retains sanitized transcription and image-summary diagnostic fields while dropping unsafe values', async () => {
    const { logger, files } = fixture();
    logger.log('local_dispatch.stopped', {
      taskId: 64113,
      stage: 'collect',
      subStage: 'decode_verify',
      detail: 'decode_truncated',
      expectedDuration: 7.9,
      decodedDuration: 4.5,
      reportedDuration: 4.5,
      mediaDuration: 10.912,
      discovered: 8,
      saved: 6,
      failed: 1,
      reused: 1,
    });
    logger.log('local_dispatch.stopped', {
      taskId: 64114,
      subStage: '/Users/private/secret.mp4',
      detail: 'Bearer clip2md_secret_token',
      expectedDuration: Number.NaN,
      decodedDuration: Number.POSITIVE_INFINITY,
    });
    await logger.flush();
    const entries = readLog(files.get(logger.path)!).entries;
    expect(entries[0].fields).toEqual({
      taskId: 64113,
      stage: 'collect',
      subStage: 'decode_verify',
      detail: 'decode_truncated',
      expectedDuration: 7.9,
      decodedDuration: 4.5,
      reportedDuration: 4.5,
      mediaDuration: 10.912,
      discovered: 8,
      saved: 6,
      failed: 1,
      reused: 1,
    });
    expect(entries[1].fields).toEqual({ taskId: 64114 });
    logger.stop();
  });
});
