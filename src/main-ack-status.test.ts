import { describe, expect, it, vi } from 'vitest';
import BijiSyncPlugin from './main';
import { DEFAULT_FRONTMATTER_TEMPLATE, type BijiSyncSettings, type SyncRunSummary } from './settings';
import { type SyncTask } from './sync';

function testPlugin(tasks: SyncTask[], renderToVault: ReturnType<typeof vi.fn>) {
    const plugin = Object.create(BijiSyncPlugin.prototype) as BijiSyncPlugin;
    const notice = { setMessage: vi.fn(), hide: vi.fn() };
    const enqueue = vi.fn(async () => undefined);
    plugin.settings = {
        apiKey: 'api-key', installationId: 'test', settingsSchemaVersion: 3,
        syncInterval: 60, syncOnStart: false, preventReimportAfterLocalRemoval: false, targetFolder: 'Clippings',
        filenameTemplate: '{{title}}', filenameDateFormat: 'yyyy-MM-dd',
        template: '{{content}}', frontmatterTemplate: DEFAULT_FRONTMATTER_TEMPLATE,
        syncContentMode: 'full', imageMode: 'local', imageFolder: '',
        mergeMode: 'none',
    } as BijiSyncSettings;
    Object.assign(plugin, {
        app: { vault: {} }, syncing: false, connectionState: 'configured',
        syncAckQueue: { snapshot: () => [], enqueue, remove: vi.fn(async () => undefined), flush: vi.fn(async () => undefined) },
        syncService: {
            fetchPendingTasks: async () => [], fetchIgnoredTasks: async () => [], getCursor: () => null, setCursor: vi.fn(),
            markIgnored: vi.fn(),
            fetchNextPage: vi.fn(async () => ({ tasks, total: tasks.length, nextCursor: 'done', hasMore: false })),
            renderToVault, markPending: vi.fn(), markComplete: vi.fn(),
        },
        updateRibbonState: vi.fn(), updateViewActions: vi.fn(), refreshSettingTab: vi.fn(),
        updateSyncProgress: vi.fn(), persistSyncState: vi.fn(async () => undefined),
        saveSettings: vi.fn(async () => undefined),
        startSyncProgressNotice: vi.fn(() => { Object.assign(plugin, { syncNotice: notice }); }),
        timers: { setTimeout: vi.fn() },
    });
    return { plugin, notice, enqueue };
}

const task = {
    id: 42, status: 'SUCCESS', ack_token: 'signed-token',
    asset_count: 1, asset_ready_count: 1, asset_pending_count: 0, asset_failed_count: 0,
} as SyncTask;

describe('local deletion receipt feedback', () => {
    it.each([true, false])('requires image omission confirmation even in full content mode: %s', async accepted => {
        const scoped = { ...task, ack_scope: { version: 2 as const, content_mode: 'full' as const, image_mode: 'disabled' as const, required_assets: [] } };
        const result = { filepath: 'Clippings/task.md', skipped: false, selectedContentWritten: true, imagesOmitted: true,
            verifiedAssetIds: [], imageErrors: [], savedProof: { filepath: 'Clippings/task.md', contentHash: 'hash', images: [] } };
        const { plugin, enqueue } = testPlugin([scoped], vi.fn(async () => result));
        plugin.settings.imageMode = 'disabled';
        const confirm = vi.fn(async () => accepted);
        Object.assign(plugin, { confirmSubsetDelete: confirm });
        const summary = await plugin.syncNow();
        expect(confirm).toHaveBeenCalledWith('full');
        expect(enqueue).toHaveBeenCalledTimes(accepted ? 1 : 0);
        if (!accepted) expect(summary?.ackBlockedReasons).toEqual(['未确认删除未保存图片，已保留云端任务']);
    });
    it('resynchronizes instead of sending a receipt if image settings change during confirmation', async () => {
        const scoped = { ...task, ack_scope: { version: 2 as const, content_mode: 'full' as const, image_mode: 'disabled' as const, required_assets: [] } };
        const result = { filepath: 'Clippings/task.md', skipped: false, selectedContentWritten: true, imagesOmitted: true,
            verifiedAssetIds: [], imageErrors: [], savedProof: { filepath: 'Clippings/task.md', contentHash: 'hash', images: [] } };
        const { plugin, enqueue } = testPlugin([scoped], vi.fn(async () => result));
        plugin.settings.imageMode = 'disabled';
        Object.assign(plugin, { confirmSubsetDelete: async () => { plugin.settings.imageMode = 'local'; return true; } });
        const summary = await plugin.syncNow();
        expect(enqueue).not.toHaveBeenCalled();
        expect(plugin.syncService.markPending).toHaveBeenCalledWith(task.id);
        expect(summary).toMatchObject({ pending: 1, succeeded: 0, ackBlockedReasons: ['同步设置或账号已变化，请重新同步'] });
    });

    it.each([true, false])('requires the subset confirmation before enqueueing v2 receipts: %s', async accepted => {
        const scoped = { ...task, ack_scope: { version: 2 as const, content_mode: 'source' as const, required_assets: [] } };
        const result = { filepath: 'Clippings/task.md', skipped: false, selectedContentWritten: true,
            verifiedAssetIds: [], imageErrors: [], savedProof: { filepath: 'Clippings/task.md', contentHash: 'hash', images: [] } };
        const { plugin, enqueue } = testPlugin([scoped, { ...scoped, id: 43 }], vi.fn(async () => result));
        plugin.settings.syncContentMode = 'source';
        const confirm = vi.fn(async () => accepted);
        Object.assign(plugin, { confirmSubsetDelete: confirm });
        const summary = await plugin.syncNow();
        expect(confirm).toHaveBeenCalledTimes(2);
        expect(enqueue).toHaveBeenCalledTimes(accepted ? 2 : 0);
        expect(summary?.ackBlockedCount).toBe(accepted ? 0 : 2);
    });

    it('does not reuse a source-only decision for note-only tasks when the mode changes during a run', async () => {
        const source = { ...task, ack_scope: { version: 2 as const, content_mode: 'source' as const, required_assets: [] } };
        const note = { ...source, id: 43, ack_scope: { ...source.ack_scope, content_mode: 'note' as const } };
        const result = { filepath: 'Clippings/task.md', skipped: false, selectedContentWritten: true,
            verifiedAssetIds: [], imageErrors: [], savedProof: { filepath: 'Clippings/task.md', contentHash: 'hash', images: [] } };
        const render = vi.fn(async (_vault: unknown, taskToRender: SyncTask) => {
            plugin.settings.syncContentMode = taskToRender.ack_scope!.content_mode;
            return result;
        });
        const { plugin, enqueue } = testPlugin([source, note], render);
        const confirm = vi.fn(async (mode: string) => mode === 'source');
        Object.assign(plugin, { confirmSubsetDelete: confirm });
        await plugin.syncNow();
        expect(confirm.mock.calls).toEqual([['source'], ['note']]);
        expect(enqueue).toHaveBeenCalledOnce();
        expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ contentMode: 'source' }));
    });
    it('blocks a handwritten body YAML before fetching tasks or moving the cursor', async () => {
        const render = vi.fn();
        const { plugin } = testPlugin([task], render);
        plugin.settings.template = '---\ntitle: duplicate\n---\n{{content}}';
        const result = await plugin.syncNow('scheduled');
        expect(result).toBeUndefined();
        expect(plugin.syncAckQueue.flush).toHaveBeenCalledOnce();
        expect(plugin.syncService.fetchNextPage).not.toHaveBeenCalled();
        expect(plugin.syncService.setCursor).not.toHaveBeenCalled();
        expect(render).not.toHaveBeenCalled();
    });

    it('counts intentional local ignores as success without retries or receipts', async () => {
        const { plugin, notice, enqueue } = testPlugin([task], vi.fn(async () => ({
            filepath: null, skipped: true, ignoredLocally: true,
        })));
        plugin.settings.preventReimportAfterLocalRemoval = true;
        const summary = await plugin.syncNow();
        expect(summary).toMatchObject({ outcome: 'success', ignored: 1, skipped: 0, pending: 0, ackBlockedCount: 0 });
        expect(plugin.syncService.markPending).not.toHaveBeenCalled();
        expect(enqueue).not.toHaveBeenCalled();
        expect(plugin.syncAckQueue.remove).toHaveBeenCalledWith(42);
        expect(notice.setMessage).toHaveBeenCalledWith(expect.stringContaining('1 篇主动忽略'));
    });

    it('summarizes all withheld receipts in one completion notice and persists the reasons', async () => {
        const render = vi.fn(async () => ({ filepath: 'Clippings/task.md', skipped: false, unlocalizedImages: true }));
        const { plugin, notice, enqueue } = testPlugin([task, { ...task, id: 43 }], render);

        const summary = await plugin.syncNow();

        expect(summary).toMatchObject({
            outcome: 'partial', succeeded: 2, ackBlockedCount: 2,
            ackBlockedReasons: ['部分图片未保存到 Vault'],
        });
        expect(plugin.settings.lastSyncSummary).toEqual(summary);
        expect(enqueue).not.toHaveBeenCalled();
        expect(notice.setMessage).toHaveBeenCalledTimes(1);
        expect(notice.setMessage).toHaveBeenCalledWith(expect.stringContaining('2 篇未发送删除回执：部分图片未保存到 Vault'));
        expect(plugin.getStatusSnapshot().description).toContain('2 篇未发送删除回执：部分图片未保存到 Vault');
        expect(plugin.timers.setTimeout).toHaveBeenCalledWith(expect.any(Function), 8000, 'notice');
    });

    it('explains a failed Vault write without enqueueing a partial receipt', async () => {
        const warning = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const { plugin, notice, enqueue } = testPlugin([task], vi.fn(async () => { throw new Error('disk full'); }));
        const summary = await plugin.syncNow();

        expect(summary).toMatchObject({ outcome: 'partial', pending: 1, ackBlockedCount: 1, ackBlockedReasons: ['Vault 文件未写入'] });
        expect(enqueue).not.toHaveBeenCalled();
        expect(notice.setMessage).toHaveBeenCalledWith(expect.stringContaining('Vault 文件未写入'));
        warning.mockRestore();
    });

    it('shows stored feedback after restart and accepts summaries from older versions', () => {
        const { plugin } = testPlugin([], vi.fn());
        const summary: SyncRunSummary = {
            startedAt: '2026-09-28T01:00:00Z', finishedAt: '2026-09-28T01:01:00Z',
            trigger: 'manual', outcome: 'partial', pages: 1, processed: 1, succeeded: 1,
            pending: 0, skipped: 0, failed: 0, ackBlockedCount: 1,
            ackBlockedReasons: ['同步内容未选择“完整内容”'],
        };
        plugin.settings.lastSyncSummary = summary;
        expect(plugin.getStatusSnapshot().description).toContain('1 篇未发送删除回执：同步内容未选择“完整内容”');
        expect(plugin['normalizeSettings']({ ...plugin.settings, lastSyncSummary: summary }).lastSyncSummary).toEqual(summary);
        const { ackBlockedCount: _count, ackBlockedReasons: _reasons, ...oldSummary } = summary;
        expect(plugin['normalizeSettings']({ ...plugin.settings, lastSyncSummary: oldSummary }).lastSyncSummary).toEqual(oldSummary);
    });

    it('keeps ordinary sync completion unchanged when no deletion token was issued', async () => {
        const { plugin, notice, enqueue } = testPlugin([{ ...task, ack_token: null }], vi.fn(async () => ({
            filepath: 'Clippings/task.md', skipped: false, unlocalizedImages: true,
        })));
        const summary = await plugin.syncNow();
        expect(summary).toMatchObject({ outcome: 'success', ackBlockedCount: 0, ackBlockedReasons: [] });
        expect(enqueue).not.toHaveBeenCalled();
        expect(notice.setMessage).toHaveBeenCalledWith('■ ■ ■ ■ ■  同步完成！1 篇文章');
        expect(plugin.getStatusSnapshot().description).not.toContain('未发送删除回执');
    });

    it('stops sync before fetching tasks when frontmatterTemplate is invalid while flushing pending acks', async () => {
        const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const render = vi.fn();
        const { plugin } = testPlugin([task], render);
        const log = vi.fn();
        plugin.logger = { log } as never;
        plugin.settings.frontmatterTemplate = `${plugin.settings.frontmatterTemplate}{{tags}}`;

        const summary = await plugin.syncNow('startup');

        expect(summary).toBeUndefined();
        expect(plugin.syncAckQueue.flush).toHaveBeenCalledTimes(1);
        expect(plugin.syncService.fetchNextPage).not.toHaveBeenCalled();
        expect(render).not.toHaveBeenCalled();
        expect(log).toHaveBeenCalledWith('sync.template_invalid', { source: 'startup', stage: 'preflight', reason: 'frontmatter' }, 'warn');
        warning.mockRestore();
    });

    it('stops sync before fetching tasks when dailyMergeFrontmatterTemplate is invalid in daily merge mode', async () => {
        const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const render = vi.fn();
        const { plugin } = testPlugin([task], render);
        const log = vi.fn();
        plugin.logger = { log } as never;
        plugin.settings.mergeMode = 'daily';
        plugin.settings.dailyMergeFrontmatterTemplate = '---\ntitle: "{{title}}"\n---{{tags}}';

        const summary = await plugin.syncNow('startup');

        expect(summary).toBeUndefined();
        expect(plugin.syncAckQueue.flush).toHaveBeenCalledTimes(1);
        expect(plugin.syncService.fetchNextPage).not.toHaveBeenCalled();
        expect(render).not.toHaveBeenCalled();
        expect(log).toHaveBeenCalledWith('sync.template_invalid', { source: 'startup', stage: 'preflight', reason: 'daily_frontmatter' }, 'warn');
        warning.mockRestore();
    });
});
