import { beforeEach, describe, expect, it, vi } from 'vitest';
import { webcrypto } from 'node:crypto';
import { TFile } from 'obsidian';

const hoisted = vi.hoisted(() => {
    type CapturedButton = { text: string; onClick?: () => void };
    type CapturedModal = {
        title: string;
        opened: boolean;
        closed: boolean;
        buttons: CapturedButton[];
    };
    const modals: CapturedModal[] = [];
    const notices: string[] = [];

    class FakeElement {
        value = '';
        readOnly = false;
        rows = 0;
        text = '';
        constructor(public readonly modal?: CapturedModal) {}
        setText(text: string) {
            this.text = text;
            if (this.modal) this.modal.title = text;
        }
        createEl(_tag: string, _opts?: { text?: string }) {
            return new FakeElement(this.modal);
        }
        createDiv(_opts?: { cls?: string; text?: string; attr?: Record<string, string> }) {
            return new FakeElement(this.modal);
        }
        createSpan(_opts?: { cls?: string; text?: string; attr?: Record<string, string> }) {
            return new FakeElement(this.modal);
        }
    }

    class FakeModal {
        private readonly record: CapturedModal;
        titleEl: FakeElement;
        contentEl: FakeElement;
        constructor(_app: unknown) {
            this.record = { title: '', opened: false, closed: false, buttons: [] };
            this.titleEl = new FakeElement(this.record);
            this.contentEl = new FakeElement(this.record);
        }
        open() {
            this.record.opened = true;
            modals.push(this.record);
        }
        close() {
            this.record.closed = true;
        }
    }

    class FakeSetting {
        constructor(private readonly container: FakeElement) {}
        addButton(cb: (btn: { setButtonText: (t: string) => unknown; onClick: (fn: () => void) => unknown }) => void) {
            const entry: CapturedButton = { text: '' };
            const api = {
                setButtonText(text: string) {
                    entry.text = text;
                    return api;
                },
                onClick(fn: () => void) {
                    entry.onClick = fn;
                    return api;
                },
            };
            cb(api);
            this.container.modal?.buttons.push(entry);
            return this;
        }
    }

    class FakeNotice {
        constructor(message: string) {
            notices.push(message);
        }
        setMessage(message: string) {
            notices.push(message);
        }
        hide() {}
    }

    const requestUrl = vi.fn();
    return { modals, notices, requestUrl, FakeModal, FakeSetting, FakeNotice };
});

vi.mock('obsidian', async (original) => ({
    ...(await original<Record<string, unknown>>()),
    Modal: hoisted.FakeModal,
    Setting: hoisted.FakeSetting,
    Notice: hoisted.FakeNotice,
    requestUrl: hoisted.requestUrl,
}));

import BijiSyncPlugin from './main';
import { SyncService, type SyncTask } from './sync';
import { SyncAckQueue } from './sync-ack';

function createFixture() {
    const plugin = Object.create(BijiSyncPlugin.prototype) as BijiSyncPlugin;
    plugin.settings = plugin['normalizeSettings']({
        apiKey: 'account-a-key',
        targetFolder: 'Clippings',
        syncInterval: 0,
        syncOnStart: false,
    });
    plugin.syncService = new SyncService(plugin.settings);

    const files = new Map<string, string>();
    const binaries = new Map<string, ArrayBuffer>();
    let releaseSecondWrite: (() => void) | null = null;
    let secondWriteStartedResolve: (() => void) | null = null;
    const secondWriteStarted = new Promise<void>((resolve) => {
        secondWriteStartedResolve = resolve;
    });

    const vault = {
        getFileByPath: (path: string) => (files.has(path) || binaries.has(path) ? Object.assign(new TFile(), { path }) : null),
        getAbstractFileByPath: (path: string) => (files.has(path) || binaries.has(path) ? Object.assign(new TFile(), { path }) : null),
        read: vi.fn(async (file: TFile) => files.get(file.path)!),
        readBinary: vi.fn(async (file: TFile) => binaries.get(file.path)!),
        createFolder: vi.fn(async () => undefined),
        createBinary: vi.fn(async (path: string, data: ArrayBuffer) => {
            binaries.set(path, data);
        }),
        create: vi.fn(async (path: string, content: string) => {
            if (path.includes('任务二')) {
                secondWriteStartedResolve?.();
                await new Promise<void>((resolve) => {
                    releaseSecondWrite = resolve;
                });
            }
            files.set(path, content);
        }),
        modify: vi.fn(async (file: TFile, content: string) => {
            files.set(file.path, content);
        }),
        process: vi.fn(async (file: TFile, fn: (data: string) => string) => {
            const next = fn(files.get(file.path)!);
            files.set(file.path, next);
            return next;
        }),
        rename: vi.fn(async (file: TFile, nextPath: string) => {
            files.set(nextPath, files.get(file.path)!);
            files.delete(file.path);
        }),
    };

    let localSaved: Record<string, unknown> = {};
    const secrets = new Map<string, string>([['clip2md-api-key', 'account-a-key']]);
    Object.assign(plugin, {
        app: {
            vault,
            loadLocalStorage: () => localSaved,
            saveLocalStorage: (_key: string, value: Record<string, unknown>) => {
                localSaved = structuredClone(value);
            },
            secretStorage: {
                getSecret: (id: string) => secrets.get(id) ?? null,
                setSecret: (id: string, value: string) => {
                    secrets.set(id, value);
                },
            },
        },
        syncing: false,
        syncWriteInProgress: false,
        appVisible: true,
        unloading: false,
        configurationCleared: false,
        updatePaused: false,
        connectionState: 'connected',
        localState: {
            version: 1,
            installationId: 'test-inst',
            cursor: null,
            taskFileMap: {},
            pendingTaskIds: [],
            ignoredTaskIds: [],
            pendingAcks: [],
            restoreMissingMappedTasksOnNextSync: false,
            unresolvedTaskIds: [],
            legacyKeyMigrated: false,
        },
        restoreMissingMappedTasksOnNextSync: false,
        persistenceQueue: Promise.resolve(),
        saveData: vi.fn(async () => undefined),
        backupConfig: vi.fn(async () => undefined),
        startSyncInterval: vi.fn(),
        startAckRetryInterval: vi.fn(),
        updateRibbonState: vi.fn(),
        updateViewActions: vi.fn(),
        refreshSettingTab: vi.fn(),
        updateSyncProgress: vi.fn(),
        startSyncProgressNotice: vi.fn(),
        completeSyncProgressNotice: vi.fn(),
        failSyncProgressNotice: vi.fn(),
    });
    plugin.syncAckQueue = new SyncAckQueue(
        () => plugin.persistSyncState(),
        async () => ({ status: 200 }),
    );

    const preview = plugin.syncService.createPreviewTask();
    const task1V1: SyncTask = {
        ...preview,
        id: 101,
        title: '冲突笔记一',
        display_title: '冲突笔记一',
        source_title: '冲突笔记一',
        note_markdown_content: '云端第一版正文',
        source_markdown_content: '原文一',
        updated_at: '2026-12-12T08:00:00Z',
        ack_token: null,
    };
    const task1V2: SyncTask = {
        ...task1V1,
        note_markdown_content: '云端更新后的新正文',
        updated_at: '2026-12-12T09:00:00Z',
    };
    const task2: SyncTask = {
        ...preview,
        id: 102,
        title: '任务二正在写入',
        display_title: '任务二正在写入',
        source_title: '任务二正在写入',
        note_markdown_content: '任务二正文',
        source_markdown_content: '原文二',
        updated_at: '2026-12-12T09:01:00Z',
        ack_token: null,
    };

    const tasksById = new Map<number, SyncTask>([
        [101, task1V1],
        [102, task2],
    ]);
    let pageTasks: SyncTask[] = [task1V1];

    const fetchTasksByIdsSpy = vi.spyOn(plugin.syncService, 'fetchTasksByIds').mockImplementation(async (ids) =>
        ids.map((taskId) => ({
            taskId,
            task: tasksById.get(taskId) ?? null,
            missing: !tasksById.has(taskId),
        })),
    );
    const fetchNextPageSpy = vi.spyOn(plugin.syncService, 'fetchNextPage').mockImplementation(async () => {
        const current = pageTasks;
        pageTasks = [];
        return {
            tasks: current,
            total: current.length,
            nextCursor: 'cursor-next',
            hasMore: false,
        };
    });

    return {
        plugin,
        files,
        vault,
        task1V1,
        task1V2,
        task2,
        tasksById,
        fetchTasksByIdsSpy,
        fetchNextPageSpy,
        getSavedLocalState: () => localSaved,
        setPage: (items: SyncTask[]) => {
            pageTasks = items;
        },
        secondWriteStarted,
        releaseSecondWrite: () => releaseSecondWrite?.(),
    };
}

beforeEach(() => {
    hoisted.modals.length = 0;
    hoisted.notices.length = 0;
    hoisted.requestUrl.mockReset();
    vi.stubGlobal('crypto', webcrypto);
});

function pngBytes(): ArrayBuffer {
    return new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]).buffer;
}

describe('Local edit conflict resolution confirmed mid-batch', () => {
    it('queues and automatically runs a follow-up sync right after the active batch finishes', async () => {
        const f = createFixture();

        // 1) Initial sync writes Task 101 cleanly.
        await f.plugin.syncNow('manual');
        const task1Path = f.plugin.syncService.getTaskFileMap()[101];
        expect(task1Path).toBeTruthy();
        expect(f.files.get(task1Path)).toContain('云端第一版正文');

        // 2) User edits Task 101 locally; cloud produces V2 for Task 101 plus a new Task 102 in the same batch.
        const locallyEdited = `${f.files.get(task1Path)!}\n\n用户在本地补充的批注`;
        f.files.set(task1Path, locallyEdited);
        f.tasksById.set(101, f.task1V2);
        f.setPage([f.task1V2, f.task2]);

        const syncNowSpy = vi.spyOn(f.plugin, 'syncNow');

        // 3) Start batch sync: Task 101 hits localEditConflict and opens the modal,
        //    then the batch proceeds to write Task 102 and pauses mid-write (`syncing === true`).
        const firstBatchPromise = f.plugin.syncNow('manual');
        await f.secondWriteStarted;

        expect(f.plugin['syncing']).toBe(true);
        expect(hoisted.modals).toHaveLength(1);
        const applyBtn = hoisted.modals[0].buttons.find((b) => b.text === '备份原文件并应用云端更新');
        expect(applyBtn?.onClick).toBeTypeOf('function');

        // 4) User confirms replacement WHILE Task 102 is still mid-write.
        applyBtn!.onClick!();
        expect(hoisted.modals[0].closed).toBe(true);
        // Must NOT drop the action with "同步正在进行中".
        expect(hoisted.notices.some((msg) => msg.includes('同步正在进行中'))).toBe(false);

        // 5) Task 102 finishes writing -> active batch completes -> queued follow-up sync runs automatically!
        f.releaseSecondWrite();
        await firstBatchPromise;

        // Allow the queued microtask follow-up syncNow() to run and settle.
        for (let i = 0; i < 20; i++) {
            await Promise.resolve();
        }
        await vi.waitFor(() => {
            expect(syncNowSpy).toHaveBeenCalledTimes(2);
            expect(f.files.get(task1Path)).toContain('云端更新后的新正文');
        });

        // Original locally edited content was backed up to .clip2md-note-backups before replacement.
        const backupPaths = [...f.files.keys()].filter((p) => p.includes('.clip2md-note-backups/'));
        expect(backupPaths).toHaveLength(1);
        expect(f.files.get(backupPaths[0])).toContain('用户在本地补充的批注');
        // Task 102 was also written intact.
        expect([...f.files.keys()].some((p) => p.includes('任务二'))).toBe(true);
    });

    it('does not trigger a follow-up sync or apply conflict authorization after switching API key', async () => {
        const f = createFixture();
        await f.plugin.syncNow('manual');
        const task1Path = f.plugin.syncService.getTaskFileMap()[101];
        f.files.set(task1Path, `${f.files.get(task1Path)!}\n\n本地修改`);
        f.tasksById.set(101, f.task1V2);
        f.setPage([f.task1V2, f.task2]);

        const syncNowSpy = vi.spyOn(f.plugin, 'syncNow');
        const firstBatchPromise = f.plugin.syncNow('manual');
        await f.secondWriteStarted;

        const applyBtn = hoisted.modals[0].buttons.find((b) => b.text === '备份原文件并应用云端更新')!;
        applyBtn.onClick!();

        // Simulate account / API key change before the batch finishes.
        f.plugin.settings.apiKey = 'account-b-key';
        f.releaseSecondWrite();
        await firstBatchPromise;
        for (let i = 0; i < 10; i++) {
            await Promise.resolve();
        }

        expect(syncNowSpy).toHaveBeenCalledTimes(1);
        expect(f.files.get(task1Path)).toContain('本地修改');
        expect(f.files.get(task1Path)).not.toContain('云端更新后的新正文');
    });

    it('still triggers the confirmed conflict follow-up sync when post-sync comment link refresh fails with a vault read error', async () => {
        const f = createFixture();
        await f.plugin.syncNow('manual');
        const task1Path = f.plugin.syncService.getTaskFileMap()[101];
        f.files.set(task1Path, `${f.files.get(task1Path)!}\n\n用户在本地补充的批注`);
        f.tasksById.set(101, f.task1V2);
        f.setPage([f.task1V2, f.task2]);

        // Inject a one-time vault.read error on the unrelated note (Task 102)
        // when post-sync refreshCommentLinks runs in finally.
        let failCommentRefreshOnce = true;
        (f.vault as Record<string, unknown>).getMarkdownFiles = vi.fn(() => []);
        const origRead = f.vault.read;
        f.vault.read = vi.fn(async (file: TFile) => {
            if (failCommentRefreshOnce && file.path.includes('任务二')) {
                failCommentRefreshOnce = false;
                throw new Error('EIO: transient vault read error during comment refresh');
            }
            return origRead(file);
        });
        Object.assign(f.plugin, {
            rebuildSubscriptions: vi.fn(async () => undefined),
            refreshSubscriptionSnapshot: vi.fn(async () => undefined),
            getSubscriptionState: vi.fn(() => ({
                excludedTaskIds: [],
                keptLocalTaskIds: [],
                statuses: {},
                unverified: false,
            })),
        });

        const syncNowSpy = vi.spyOn(f.plugin, 'syncNow');
        const firstBatchPromise = f.plugin.syncNow('manual');
        await f.secondWriteStarted;

        const applyBtn = hoisted.modals[0].buttons.find((b) => b.text === '备份原文件并应用云端更新')!;
        applyBtn.onClick!();

        f.releaseSecondWrite();
        await expect(firstBatchPromise).rejects.toThrow('transient vault read error');

        for (let i = 0; i < 20; i++) {
            await Promise.resolve();
        }
        await vi.waitFor(() => {
            expect(syncNowSpy).toHaveBeenCalledTimes(2);
            expect(f.files.get(task1Path)).toContain('云端更新后的新正文');
        });
        const backupPaths = [...f.files.keys()].filter((p) => p.includes('.clip2md-note-backups/'));
        expect(backupPaths).toHaveLength(1);
        expect(f.files.get(backupPaths[0])).toContain('用户在本地补充的批注');
    });

    it('does not let an earlier run finishing post-sync hooks steal a conflict follow-up confirmed during a newer run', async () => {
        const f = createFixture();
        await f.plugin.syncNow('manual');
        const task1Path = f.plugin.syncService.getTaskFileMap()[101];

        // Configure Run 1 to pause in rebuildSubscriptions AFTER releasing this.syncing = false.
        let pauseRun1PostSync = true;
        let run1PostSyncStartedResolve!: () => void;
        const run1PostSyncStarted = new Promise<void>((resolve) => {
            run1PostSyncStartedResolve = resolve;
        });
        let releaseRun1PostSync!: () => void;
        (f.vault as Record<string, unknown>).getMarkdownFiles = vi.fn(() => []);
        Object.assign(f.plugin, {
            refreshSubscriptionSnapshot: vi.fn(async () => undefined),
            getSubscriptionState: vi.fn(() => ({
                excludedTaskIds: [],
                keptLocalTaskIds: [],
                statuses: {},
                unverified: false,
            })),
            rebuildSubscriptions: vi.fn(async () => {
                // Only pause during Run 1's finally (after Run 1 has already released syncing = false).
                if (pauseRun1PostSync && !f.plugin['syncing']) {
                    pauseRun1PostSync = false;
                    run1PostSyncStartedResolve();
                    await new Promise<void>((resolve) => {
                        releaseRun1PostSync = resolve;
                    });
                }
            }),
        });

        // Start Run 1 (empty page) and pause it inside finally's post-sync hooks.
        f.setPage([]);
        const syncNowSpy = vi.spyOn(f.plugin, 'syncNow');
        const run1Promise = f.plugin.syncNow('manual');
        await run1PostSyncStarted;
        expect(f.plugin['syncing']).toBe(false);

        // Now user edits Task 101 locally and Run 2 starts overlapping with Run 1's finally!
        f.files.set(task1Path, `${f.files.get(task1Path)!}\n\n重叠同步期间的本地修改`);
        f.tasksById.set(101, f.task1V2);
        f.setPage([f.task1V2, f.task2]);
        const run2Promise = f.plugin.syncNow('manual');
        await f.secondWriteStarted;
        expect(f.plugin['syncing']).toBe(true);

        // User confirms conflict modal while Run 2 is actively writing Task 102.
        const applyBtn = hoisted.modals[0].buttons.find((b) => b.text === '备份原文件并应用云端更新')!;
        applyBtn.onClick!();

        // Run 1 finishes its finally WHILE Run 2 is still syncing -> Run 1 MUST NOT steal the flag!
        releaseRun1PostSync();
        await run1Promise;
        for (let i = 0; i < 10; i++) {
            await Promise.resolve();
        }
        // Run 3 must NOT have been prematurely fired while Run 2 is still running!
        expect(syncNowSpy).toHaveBeenCalledTimes(2);

        // Now Run 2 finishes -> Run 2 owns activeSyncRunId and fires the follow-up sync automatically!
        f.releaseSecondWrite();
        await run2Promise;
        for (let i = 0; i < 20; i++) {
            await Promise.resolve();
        }
        await vi.waitFor(() => {
            expect(syncNowSpy).toHaveBeenCalledTimes(3);
            expect(f.files.get(task1Path)).toContain('云端更新后的新正文');
        });
        const backupPaths = [...f.files.keys()].filter((p) => p.includes('.clip2md-note-backups/'));
        expect(backupPaths).toHaveLength(1);
        expect(f.files.get(backupPaths[0])).toContain('重叠同步期间的本地修改');
    });

    it('schedules confirmed conflict follow-up immediately on syncing release without waiting for slow refreshCommentLinks Vault reads', async () => {
        const f = createFixture();

        // 1) Initial sync writes Task 101 cleanly.
        await f.plugin.syncNow('manual');
        const task1Path = f.plugin.syncService.getTaskFileMap()[101];
        expect(task1Path).toBeTruthy();

        // 2) Stall the unrelated Task 102 note read when post-sync refreshCommentLinks runs.
        let slowReadStartedResolve!: () => void;
        const slowReadStarted = new Promise<void>((resolve) => {
            slowReadStartedResolve = resolve;
        });
        let releaseSlowRead!: () => void;
        let blockedOnce = false;
        const origRead = f.vault.read;
        f.vault.read = vi.fn(async (file: TFile) => {
            if (file.path.includes('任务二') && !blockedOnce) {
                blockedOnce = true;
                slowReadStartedResolve();
                await new Promise<void>((resolve) => {
                    releaseSlowRead = resolve;
                });
            }
            return origRead(file);
        });
        (f.vault as Record<string, unknown>).getMarkdownFiles = vi.fn(() => []);
        Object.assign(f.plugin, {
            rebuildSubscriptions: vi.fn(async () => undefined),
            refreshSubscriptionSnapshot: vi.fn(async () => undefined),
            getSubscriptionState: vi.fn(() => ({
                excludedTaskIds: [],
                keptLocalTaskIds: [],
                statuses: {},
                unverified: false,
            })),
        });

        // 3) User edits Task 101 locally; cloud produces V2 for Task 101 plus Task 102 in the same batch.
        f.files.set(task1Path, `${f.files.get(task1Path)!}\n\n待备份的本地修改`);
        f.tasksById.set(101, f.task1V2);
        f.setPage([f.task1V2, f.task2]);

        const syncNowSpy = vi.spyOn(f.plugin, 'syncNow');
        const firstBatchPromise = f.plugin.syncNow('manual');
        await f.secondWriteStarted;

        // 4) User confirms replacement while Task 102 is mid-write.
        const applyBtn = hoisted.modals[0].buttons.find((b) => b.text === '备份原文件并应用云端更新')!;
        applyBtn.onClick!();

        // 5) Release Task 102 write -> syncing becomes false and Run 1 enters slow refreshCommentLinks.
        f.releaseSecondWrite();
        await slowReadStarted;

        // 6) EVEN WHILE the unrelated Vault read inside refreshCommentLinks is STILL stalled,
        //    the confirmed follow-up sync MUST already run and apply Task 101's cloud update!
        await vi.waitFor(() => {
            expect(syncNowSpy).toHaveBeenCalledTimes(2);
            expect(f.files.get(task1Path)).toContain('云端更新后的新正文');
        });
        const backupPaths = [...f.files.keys()].filter((p) => p.includes('.clip2md-note-backups/'));
        expect(backupPaths).toHaveLength(1);
        expect(f.files.get(backupPaths[0])).toContain('待备份的本地修改');

        // 7) Release the stalled read so Run 1's post-sync cleanup finishes cleanly without triggering a 3rd sync.
        releaseSlowRead();
        await firstBatchPromise;
        for (let i = 0; i < 10; i++) {
            await Promise.resolve();
        }
        expect(syncNowSpy).toHaveBeenCalledTimes(2);
    });

    it('keeps "保留本地修改" removal when another note finishes writing mid-batch, and does not reopen the conflict on next sync', async () => {
        const f = createFixture();

        // 1) Initial sync writes Task 101 cleanly.
        await f.plugin.syncNow('manual');
        const task1Path = f.plugin.syncService.getTaskFileMap()[101];
        expect(task1Path).toBeTruthy();

        // 2) User edits Task 101 locally; cloud returns Task 101 V2 + Task 102 in the same batch.
        const locallyEdited = `${f.files.get(task1Path)!}\n\n用户保留的本地修改内容`;
        f.files.set(task1Path, locallyEdited);
        f.tasksById.set(101, f.task1V2);
        f.setPage([f.task1V2, f.task2]);

        // 3) Batch hits conflict on Task 101, opens modal, then pauses mid-write on Task 102.
        const firstBatchPromise = f.plugin.syncNow('manual');
        await f.secondWriteStarted;

        expect(hoisted.modals).toHaveLength(1);
        expect(f.plugin.syncService.getPendingTaskIds()).toContain(101);
        const keepLocalBtn = hoisted.modals[0].buttons.find((b) => b.text === '保留本地修改');
        expect(keepLocalBtn?.onClick).toBeTypeOf('function');

        // 4) User clicks "保留本地修改" WHILE Task 102 is mid-write inside renderToVault.
        keepLocalBtn!.onClick!();
        expect(hoisted.modals[0].closed).toBe(true);
        expect(f.plugin.syncService.getPendingTaskIds()).not.toContain(101);
        expect(f.plugin.syncService.localEditConflict(101)).toBeUndefined();

        // 5) Task 102 finishes writing -> its renderToVault finally MUST NOT restore stale pendingTaskIds containing 101.
        f.releaseSecondWrite();
        await firstBatchPromise;
        await f.plugin['persistenceQueue'];

        expect(f.plugin.syncService.getPendingTaskIds()).not.toContain(101);
        expect(f.plugin.localState.pendingTaskIds).not.toContain(101);
        expect(f.getSavedLocalState().pendingTaskIds).not.toContain(101);
        expect(f.files.get(task1Path)).toBe(locallyEdited);
        expect([...f.files.keys()].some((p) => p.includes('任务二'))).toBe(true);

        // 6) Next manual sync must NOT re-fetch Task 101 via fetchPendingTasks or pop the conflict modal again.
        f.fetchTasksByIdsSpy.mockClear();
        await f.plugin.syncNow('manual');

        expect(f.fetchTasksByIdsSpy).toHaveBeenCalledWith([]);
        expect(hoisted.modals).toHaveLength(1);
        expect(f.files.get(task1Path)).toBe(locallyEdited);
    });

    it('preserves a concurrent task write delta (pendingTaskIds and collisionTaskIds) without restoring a kept-local task', async () => {
        const f = createFixture();
        f.plugin.settings.filenameTemplate = '{{title}}';
        f.plugin.syncService.updateSettings(f.plugin.settings);

        // 1) Initial sync writes Task 101 and Task 102 cleanly.
        const task2V1: SyncTask = {
            ...f.task2,
            title: '普通笔记旧标题',
            display_title: '普通笔记旧标题',
            source_title: '普通笔记旧标题',
            note_markdown_content: '任务二初始正文',
        };
        const task2Renamed: SyncTask = {
            ...task2V1,
            title: '普通笔记新标题',
            display_title: '普通笔记新标题',
            source_title: '普通笔记新标题',
            note_markdown_content: '任务二云端新版正文',
        };
        const task3Colliding: SyncTask = {
            ...f.task2,
            id: 103,
            title: '同名碰撞笔记',
            display_title: '同名碰撞笔记',
            source_title: '同名碰撞笔记',
            note_markdown_content: '任务三正文',
        };
        f.tasksById.set(102, task2V1);
        f.tasksById.set(103, task3Colliding);
        f.setPage([f.task1V1, task2V1]);
        await f.plugin.syncNow('manual');

        const task1Path = f.plugin.syncService.getTaskFileMap()[101];
        const locallyEditedTask1 = `${f.files.get(task1Path)!}\n\n任务一本地批注`;
        f.files.set(task1Path, locallyEditedTask1);

        // Place an unmanaged file at Task 103's target path so Task 103 records itself in collisionTaskIds.
        f.files.set('Clippings/同名碰撞笔记.md', '# 用户手写的同名文件');

        // Pause Task 102 during vault.rename and inject a concurrent edit right before vault.process
        // so writer.markPending(102) executes inside writeTaskToVault.
        let task2RenameStartedResolve!: () => void;
        const task2RenameStarted = new Promise<void>((resolve) => {
            task2RenameStartedResolve = resolve;
        });
        let releaseTask2Rename!: () => void;
        const origRename = f.vault.rename;
        f.vault.rename = vi.fn(async (file: TFile, nextPath: string) => {
            if (nextPath.includes('普通笔记新标题')) {
                task2RenameStartedResolve();
                await new Promise<void>((resolve) => {
                    releaseTask2Rename = resolve;
                });
            }
            await origRename(file, nextPath);
            if (nextPath.includes('普通笔记新标题')) {
                f.files.set(nextPath, `${f.files.get(nextPath)!}\n\n重命名期间的本地新编辑`);
            }
        });

        f.tasksById.set(101, f.task1V2);
        f.tasksById.set(102, task2Renamed);
        f.setPage([f.task1V2, task2Renamed, task3Colliding]);

        const batchPromise = f.plugin.syncNow('manual');
        await task2RenameStarted;

        // Task 101 modal is open while Task 102 is mid-rename; user chooses "保留本地修改" for Task 101.
        expect(hoisted.modals).toHaveLength(1);
        const keepTask1Btn = hoisted.modals[0].buttons.find((b) => b.text === '保留本地修改')!;
        keepTask1Btn.onClick!();

        // Release Task 102 -> Task 102 hits ConcurrentNoteEditError (writer.markPending(102)),
        // then Task 103 writes to its collision path (writer.collisionTaskIds.add(103)).
        releaseTask2Rename();
        await batchPromise;
        await f.plugin['persistenceQueue'];

        // Task 101 MUST stay removed, while Task 102's pending delta and Task 103's collision delta MUST be preserved.
        expect(f.plugin.syncService.getPendingTaskIds()).toEqual([102]);
        expect(f.plugin.localState.pendingTaskIds).toEqual([102]);
        expect(f.getSavedLocalState().pendingTaskIds).toEqual([102]);
        expect(f.plugin.syncService['collisionTaskIds'].has(103)).toBe(true);
        expect(f.files.get(task1Path)).toBe(locallyEditedTask1);

        // Next sync must ONLY fetch pending Task 102, never Task 101.
        f.fetchTasksByIdsSpy.mockClear();
        await f.plugin.syncNow('manual');
        expect(f.fetchTasksByIdsSpy).toHaveBeenCalledWith([102]);
        expect(hoisted.modals.filter((m) => m.title.includes('#101'))).toHaveLength(1);
    });

    it('skips a pending task in processPendingQueue and clears stale queued ack if "保留本地修改" is clicked before processing it', async () => {
        const f = createFixture();

        // 1) Initial sync writes Task 101.
        await f.plugin.syncNow('manual');
        const task1Path = f.plugin.syncService.getTaskFileMap()[101];
        const locallyEdited = `${f.files.get(task1Path)!}\n\n用户保留的本地修改`;
        f.files.set(task1Path, locallyEdited);

        // 2) Run 1 hits localEditConflict on Task 101; user leaves the modal open so 101 stays pending.
        f.tasksById.set(101, f.task1V2);
        f.setPage([f.task1V2]);
        await f.plugin.syncNow('manual');
        expect(hoisted.modals).toHaveLength(1);
        expect(f.plugin.syncService.getPendingTaskIds()).toContain(101);

        // Seed a stale queued ack for Task 101 to verify keep-local cleans it up too.
        f.plugin.syncAckQueue.load([{ taskId: 101, ackToken: 'stale-token', imagesProcessed: 0, imagesFailed: 0 }]);

        // 3) Run 2 starts and pauses in fetchNextPage AFTER fetchPendingTasks has already fetched Task 101.
        let fetchPageStartedResolve!: () => void;
        const fetchPageStarted = new Promise<void>((resolve) => {
            fetchPageStartedResolve = resolve;
        });
        let releaseFetchPage!: () => void;
        f.fetchNextPageSpy.mockImplementationOnce(async () => {
            fetchPageStartedResolve();
            await new Promise<void>((resolve) => {
                releaseFetchPage = resolve;
            });
            return { tasks: [], total: 0, nextCursor: 'cursor-next-2', hasMore: false };
        });

        // Prevent the initial flush from draining the seeded ack before the click.
        vi.spyOn(f.plugin.syncAckQueue, 'flush').mockResolvedValueOnce(undefined);

        const run2Promise = f.plugin.syncNow('manual');
        await fetchPageStarted;

        // 4) User clicks "保留本地修改" on Run 1's still-open modal before Run 2 reaches processPendingQueue.
        const keepLocalBtn = hoisted.modals[0].buttons.find((b) => b.text === '保留本地修改')!;
        keepLocalBtn.onClick!();

        releaseFetchPage();
        await run2Promise;
        await f.plugin['persistenceQueue'];

        // Run 2 must NOT reopen a second modal for Task 101 or re-add 101 to pendingTaskIds, and stale ack is gone.
        expect(hoisted.modals).toHaveLength(1);
        expect(f.plugin.syncService.getPendingTaskIds()).toEqual([]);
        expect(f.plugin.localState.pendingTaskIds).toEqual([]);
        expect(f.plugin.syncAckQueue.snapshot()).toEqual([]);
        expect(f.files.get(task1Path)).toBe(locallyEdited);
    });

    it('does not re-trigger conflict or re-queue Task 201 when the same-round incremental batch delivers the same cloud version after "保留本地修改"', async () => {
        const f = createFixture();
        const task201V1: SyncTask = {
            ...f.task1V1,
            id: 201,
            title: '同轮增量复现笔记',
            display_title: '同轮增量复现笔记',
            source_title: '同轮增量复现笔记',
            note_markdown_content: '云端初版正文 201',
            source_markdown_content: '原文 201',
        };
        const task201V2: SyncTask = {
            ...task201V1,
            note_markdown_content: '云端更新正文 201 V2',
            updated_at: '2026-12-13T05:00:00Z',
            ack_token: 'ack-201-v2',
        };

        // 1) Initial sync writes Task 201 cleanly.
        f.tasksById.set(201, task201V1);
        f.setPage([task201V1]);
        await f.plugin.syncNow('manual');
        const task201Path = f.plugin.syncService.getTaskFileMap()[201];
        expect(task201Path).toBeTruthy();

        // 2) User edits Task 201 locally; Run 1 hits localEditConflict and leaves the modal open so 201 is pending.
        const locallyEdited = `${f.files.get(task201Path)!}\n\n用户保留的本地修改 201`;
        f.files.set(task201Path, locallyEdited);
        f.tasksById.set(201, task201V2);
        f.setPage([task201V2]);
        await f.plugin.syncNow('manual');
        expect(hoisted.modals).toHaveLength(1);
        expect(f.plugin.syncService.getPendingTaskIds()).toContain(201);
        const expectedHash = f.plugin.syncService.localEditConflict(201)!.proposedHash;
        expect(expectedHash).toMatch(/^[a-f0-9]{64}$/);

        // 3) Run 2 fetches pending Task 201 AND incremental fetchNextPage ALSO returns Task 201 V2 in the SAME round!
        let fetchPageStartedResolve!: () => void;
        const fetchPageStarted = new Promise<void>((resolve) => {
            fetchPageStartedResolve = resolve;
        });
        let releaseFetchPage!: () => void;
        f.fetchNextPageSpy.mockImplementationOnce(async () => {
            fetchPageStartedResolve();
            await new Promise<void>((resolve) => {
                releaseFetchPage = resolve;
            });
            return { tasks: [task201V2], total: 1, nextCursor: 'cursor-201-same-round', hasMore: false };
        });

        const run2Promise = f.plugin.syncNow('manual');
        await fetchPageStarted;

        // 4) User clicks "保留本地修改" BEFORE Run 2 processes pendingQueue or incremental batch.
        const keepLocalBtn = hoisted.modals[0].buttons.find((b) => b.text === '保留本地修改')!;
        keepLocalBtn.onClick!();
        expect(hoisted.modals[0].closed).toBe(true);

        releaseFetchPage();
        const summary = await run2Promise;
        await f.plugin['persistenceQueue'];

        // Incremental batch delivered the SAME Task 201 V2 in the same round:
        // NO second conflict modal, pendingTaskIds stays empty, local file untouched,
        // no blocked deletion receipt, and keptLocalConflictVersions[201] is persisted!
        expect(hoisted.modals).toHaveLength(1);
        expect(f.plugin.syncService.getPendingTaskIds()).toEqual([]);
        expect(f.plugin.localState.pendingTaskIds).toEqual([]);
        expect(f.files.get(task201Path)).toBe(locallyEdited);
        expect(f.plugin.syncService.getKeptLocalConflictVersions()).toEqual({ 201: expectedHash });
        expect(f.plugin.localState.keptLocalConflictVersions).toEqual({ 201: expectedHash });
        expect(f.getSavedLocalState().keptLocalConflictVersions).toEqual({ 201: expectedHash });
        expect(summary).toMatchObject({ outcome: 'success', pending: 0, skipped: 1, ackBlockedCount: 0 });
    });

    it('silently keeps local edits across next sync for the same cloud body, re-opens conflict for a newer cloud body, and clears kept version on apply', async () => {
        const f = createFixture();
        const task201V1: SyncTask = {
            ...f.task1V1,
            id: 201,
            title: '跨轮次版本对比笔记',
            display_title: '跨轮次版本对比笔记',
            source_title: '跨轮次版本对比笔记',
            note_markdown_content: '云端初版 201',
            source_markdown_content: '原文 201',
        };
        const task201V2: SyncTask = {
            ...task201V1,
            note_markdown_content: '云端第二版 201',
            updated_at: '2026-12-13T05:10:00Z',
        };
        const task201V3: SyncTask = {
            ...task201V1,
            note_markdown_content: '云端第三版 201（有新变更）',
            updated_at: '2026-12-13T05:20:00Z',
        };

        // 1) Initial sync writes Task 201 V1, then user edits locally.
        f.tasksById.set(201, task201V1);
        f.setPage([task201V1]);
        await f.plugin.syncNow('manual');
        const task201Path = f.plugin.syncService.getTaskFileMap()[201];
        const locallyEdited = `${f.files.get(task201Path)!}\n\n本地重要批注`;
        f.files.set(task201Path, locallyEdited);

        // 2) V2 hits conflict; user clicks "保留本地修改".
        f.tasksById.set(201, task201V2);
        f.setPage([task201V2]);
        await f.plugin.syncNow('manual');
        expect(hoisted.modals).toHaveLength(1);
        const v2Hash = f.plugin.syncService.localEditConflict(201)!.proposedHash;
        hoisted.modals[0].buttons.find((b) => b.text === '保留本地修改')!.onClick!();
        await f.plugin['persistenceQueue'];

        // 3) Next sync round delivers V2 AGAIN (same cloud body) -> still silently preserved, no modal, not pending.
        f.setPage([task201V2]);
        const sameVersionSummary = await f.plugin.syncNow('manual');
        await f.plugin['persistenceQueue'];
        expect(hoisted.modals).toHaveLength(1);
        expect(f.plugin.syncService.getPendingTaskIds()).toEqual([]);
        expect(f.files.get(task201Path)).toBe(locallyEdited);
        expect(f.plugin.syncService.getKeptLocalConflictVersions()).toEqual({ 201: v2Hash });
        expect(sameVersionSummary).toMatchObject({ outcome: 'success', pending: 0, skipped: 1 });

        // 4) Subsequent sync round delivers V3 (NEW cloud body!) -> conflict modal DOES open for V3!
        f.tasksById.set(201, task201V3);
        f.setPage([task201V3]);
        await f.plugin.syncNow('manual');
        await f.plugin['persistenceQueue'];
        expect(hoisted.modals).toHaveLength(2);
        expect(f.plugin.syncService.getKeptLocalConflictVersions()).toEqual({});
        expect(f.getSavedLocalState().keptLocalConflictVersions).toBeUndefined();
        expect(f.files.get(task201Path)).toBe(locallyEdited);

        // 5) User clicks "备份原文件并应用云端更新" -> clears keptLocalConflictVersions[201] and applies V3 cleanly!
        const applyBtn = hoisted.modals[1].buttons.find((b) => b.text === '备份原文件并应用云端更新')!;
        applyBtn.onClick!();
        await vi.waitFor(() => {
            expect(f.files.get(task201Path)).toContain('云端第三版 201（有新变更）');
        });
        await f.plugin['persistenceQueue'];
        expect(f.plugin.syncService.getKeptLocalConflictVersions()).toEqual({});
        expect(f.plugin.localState.keptLocalConflictVersions).toBeUndefined();
        expect(f.getSavedLocalState().keptLocalConflictVersions).toBeUndefined();
        const backupPaths = [...f.files.keys()].filter((p) => p.includes('.clip2md-note-backups/201-'));
        expect(backupPaths).toHaveLength(1);
        expect(f.files.get(backupPaths[0])).toContain('本地重要批注');
    });

    it('restores keptLocalConflictVersions across plugin reload and wipes it on API key switch or configuration clear', async () => {
        const f = createFixture();
        const task201V1: SyncTask = {
            ...f.task1V1,
            id: 201,
            title: '持久化与切号隔离笔记',
            display_title: '持久化与切号隔离笔记',
            source_title: '持久化与切号隔离笔记',
            note_markdown_content: '云端初版 201',
            source_markdown_content: '原文 201',
        };
        const task201V2: SyncTask = {
            ...task201V1,
            note_markdown_content: '云端第二版 201',
            updated_at: '2026-12-13T05:30:00Z',
        };

        // 1) Sync V1, edit locally, hit conflict on V2, click "保留本地修改", persist state.
        f.tasksById.set(201, task201V1);
        f.setPage([task201V1]);
        await f.plugin.syncNow('manual');
        const task201Path = f.plugin.syncService.getTaskFileMap()[201];
        const locallyEdited = `${f.files.get(task201Path)!}\n\n重启后仍需保留的本地修改`;
        f.files.set(task201Path, locallyEdited);

        f.tasksById.set(201, task201V2);
        f.setPage([task201V2]);
        await f.plugin.syncNow('manual');
        expect(hoisted.modals).toHaveLength(1);
        const v2Hash = f.plugin.syncService.localEditConflict(201)!.proposedHash;
        hoisted.modals[0].buttons.find((b) => b.text === '保留本地修改')!.onClick!();
        await f.plugin['persistenceQueue'];
        expect(f.getSavedLocalState().keptLocalConflictVersions).toEqual({ 201: v2Hash });

        // 2) Simulate plugin reload sharing the same persisted localStorage, secretStorage, and Vault.
        const reloaded = Object.create(BijiSyncPlugin.prototype) as BijiSyncPlugin;
        reloaded.settings = reloaded['normalizeSettings']({
            apiKey: 'account-a-key',
            targetFolder: 'Clippings',
            syncInterval: 0,
            syncOnStart: false,
        });
        Object.assign(reloaded, {
            app: f.plugin.app,
            syncing: false,
            syncWriteInProgress: false,
            appVisible: true,
            unloading: false,
            configurationCleared: false,
            updatePaused: false,
            connectionState: 'connected',
            restoreMissingMappedTasksOnNextSync: false,
            persistenceQueue: Promise.resolve(),
            saveData: vi.fn(async () => undefined),
            backupConfig: vi.fn(async () => undefined),
            startSyncInterval: vi.fn(),
            startAckRetryInterval: vi.fn(),
            updateRibbonState: vi.fn(),
            updateViewActions: vi.fn(),
            refreshSettingTab: vi.fn(),
            updateSyncProgress: vi.fn(),
            startSyncProgressNotice: vi.fn(),
            completeSyncProgressNotice: vi.fn(),
            failSyncProgressNotice: vi.fn(),
        });
        reloaded['localState'] = await reloaded['loadOrMigrateLocalState']({});
        reloaded.syncService = new SyncService(reloaded.settings);
        reloaded['restoreLocalSyncState']();
        reloaded.syncAckQueue = new SyncAckQueue(
            () => reloaded.persistSyncState(),
            async () => ({ status: 200 }),
        );
        reloaded.syncAckQueue.load(reloaded['localState'].pendingAcks);

        expect(reloaded.syncService.getKeptLocalConflictVersions()).toEqual({ 201: v2Hash });

        // Syncing the same V2 after reload must NOT open a conflict modal or add 201 to pending.
        vi.spyOn(reloaded.syncService, 'fetchTasksByIds').mockResolvedValue([]);
        vi.spyOn(reloaded.syncService, 'fetchNextPage').mockResolvedValue({
            tasks: [task201V2],
            total: 1,
            nextCursor: 'cursor-after-reload',
            hasMore: false,
        });
        await reloaded.syncNow('manual');
        await reloaded['persistenceQueue'];
        expect(hoisted.modals).toHaveLength(1);
        expect(reloaded.syncService.getPendingTaskIds()).toEqual([]);
        expect(f.files.get(task201Path)).toBe(locallyEdited);

        // 3) Switching API key via saveSettings() MUST wipe keptLocalConflictVersions in memory and localStorage!
        reloaded.settings.apiKey = 'account-b-key';
        await reloaded.saveSettings();
        expect(reloaded.syncService.getKeptLocalConflictVersions()).toEqual({});
        expect(reloaded['localState'].keptLocalConflictVersions).toBeUndefined();
        expect(f.getSavedLocalState().keptLocalConflictVersions).toBeUndefined();

        // 4) Clearing configuration via diagnostics callback MUST also wipe keptLocalConflictVersions!
        reloaded.syncService.setKeptLocalConflictVersions({ 201: v2Hash });
        await reloaded.persistSyncState();
        expect(f.getSavedLocalState().keptLocalConflictVersions).toEqual({ 201: v2Hash });

        let clearCallback: (() => Promise<void>) | undefined;
        reloaded.diagnostics = {
            render: (_container: HTMLElement, clear: () => Promise<void>) => {
                clearCallback = clear;
            },
        } as never;
        (reloaded.app.vault as Record<string, unknown>).configDir = '.obsidian';
        (reloaded.app.vault as Record<string, unknown>).adapter = {
            exists: vi.fn(async () => false),
            list: vi.fn(async () => ({ files: [], folders: [] })),
            remove: vi.fn(async () => undefined),
        };
        reloaded.renderDiagnostics({} as HTMLElement);
        expect(clearCallback).toBeTypeOf('function');
        await clearCallback!();

        expect(reloaded.syncService.getKeptLocalConflictVersions()).toEqual({});
        expect(reloaded['localState'].keptLocalConflictVersions).toBeUndefined();
        expect(f.getSavedLocalState().keptLocalConflictVersions).toBeUndefined();
    });

    it('keeps "保留本地修改" suppressed in single-note syncNow across transient 503 image errors and rotated presigned URLs, then re-alerts on a genuinely new cloud version', async () => {
        const f = createFixture();
        f.plugin.settings.imageMode = 'local';
        f.plugin.syncService.updateSettings(f.plugin.settings);

        const task301V1: SyncTask = {
            ...f.task1V1,
            id: 301,
            title: '含图冲突单篇同步测试',
            display_title: '含图冲突单篇同步测试',
            source_title: '含图冲突单篇同步测试',
            note_markdown_content: '## 智能笔记\n\n第一版含图\n\n![初版图](https://media.clip2md.cn/assets/301-v1.png?sign=1000-a-0-111)',
            source_markdown_content: '原文 301',
            ack_token: null,
        };
        const task301V2Sign1: SyncTask = {
            ...task301V1,
            note_content_version: 2,
            note_markdown_content: [
                '## 智能笔记',
                '',
                '第二版含图正文',
                '',
                '![云图](https://media.clip2md.cn/assets/301-v2.png?sign=2000-a-0-222)',
                '![TOS图](https://bucket.tos-cn-beijing.volces.com/assets/301-tos.png?X-Tos-Date=20261213T010000Z&X-Tos-Expires=3600&X-Tos-Signature=tos-sig-1)',
            ].join('\n'),
            updated_at: '2026-12-13T06:00:00Z',
            ack_scope: {
                version: 2,
                content_mode: 'full',
                image_mode: 'local',
                required_assets: [
                    { id: 30101, url: 'https://media.clip2md.cn/assets/301-v2.png?sign=2000-a-0-222', status: 'READY' },
                ],
            },
        };
        const task301V2Rotated: SyncTask = {
            ...task301V2Sign1,
            note_markdown_content: [
                '## 智能笔记',
                '',
                '第二版含图正文',
                '',
                '![云图](https://media.clip2md.cn/assets/301-v2.png?sign=3000-b-0-333)',
                '![TOS图](https://bucket.tos-cn-beijing.volces.com/assets/301-tos.png?X-Tos-Date=20261213T020000Z&X-Tos-Expires=3600&X-Tos-Signature=tos-sig-2)',
            ].join('\n'),
            ack_scope: {
                version: 2,
                content_mode: 'full',
                image_mode: 'local',
                required_assets: [
                    { id: 30101, url: 'https://media.clip2md.cn/assets/301-v2.png?sign=3000-b-0-333', status: 'READY' },
                ],
            },
        };
        const task301V3NewCloud: SyncTask = {
            ...task301V2Sign1,
            note_content_version: 3,
            note_markdown_content: '## 智能笔记\n\n第三版云端新正文\n\n![云图](https://media.clip2md.cn/assets/301-v3.png?sign=4000-c-0-444)',
            updated_at: '2026-12-13T07:00:00Z',
            ack_scope: {
                version: 2,
                content_mode: 'full',
                image_mode: 'local',
                required_assets: [
                    { id: 30102, url: 'https://media.clip2md.cn/assets/301-v3.png?sign=4000-c-0-444', status: 'READY' },
                ],
            },
        };

        hoisted.requestUrl.mockResolvedValue({
            status: 200,
            headers: { 'content-type': 'image/png', 'x-asset-status': 'READY' },
            arrayBuffer: pngBytes(),
        });

        // 1) Initial sync writes V1 cleanly, then user edits locally.
        f.tasksById.set(301, task301V1);
        f.setPage([task301V1]);
        await f.plugin.syncNow('manual');
        expect(hoisted.requestUrl).toHaveBeenCalledTimes(1);
        const task301Path = f.plugin.syncService.getTaskFileMap()[301];
        expect(task301Path).toBeTruthy();
        const locallyEdited = `${f.files.get(task301Path)!}\n\n用户手写保留的内容 301`;
        f.files.set(task301Path, locallyEdited);

        // 2) Sync #1 delivers V2 (image downloads succeed) -> modal pops -> user chooses "保留本地修改".
        hoisted.requestUrl.mockClear();
        f.tasksById.set(301, task301V2Sign1);
        f.setPage([task301V2Sign1]);
        await f.plugin.syncNow('manual');
        expect(hoisted.requestUrl).toHaveBeenCalledTimes(1);
        expect(hoisted.modals).toHaveLength(1);
        const v2Hash = f.plugin.syncService.localEditConflict(301)!.proposedHash;
        hoisted.modals[0].buttons.find((b) => b.text === '保留本地修改')!.onClick!();
        await f.plugin['persistenceQueue'];
        expect(f.plugin.syncService.getKeptLocalConflictVersions()).toEqual({ 301: v2Hash });

        // 3) Sync #2 delivers exact SAME V2 with rotated presigned URLs while image downloads return 503!
        hoisted.requestUrl.mockReset();
        hoisted.requestUrl.mockResolvedValue({
            status: 503,
            headers: {},
            arrayBuffer: new ArrayBuffer(0),
        });
        f.tasksById.set(301, task301V2Rotated);
        f.setPage([task301V2Rotated]);
        const summary503 = await f.plugin.syncNow('manual');
        await f.plugin['persistenceQueue'];

        expect(hoisted.requestUrl).not.toHaveBeenCalled();
        expect(hoisted.modals).toHaveLength(1);
        expect(f.plugin.syncService.getPendingTaskIds()).toEqual([]);
        expect(f.plugin.localState.pendingTaskIds).toEqual([]);
        expect(f.plugin.syncService.getKeptLocalConflictVersions()).toEqual({ 301: v2Hash });
        expect(f.plugin.localState.keptLocalConflictVersions).toEqual({ 301: v2Hash });
        expect(f.getSavedLocalState().keptLocalConflictVersions).toEqual({ 301: v2Hash });
        expect(f.files.get(task301Path)).toBe(locallyEdited);
        expect(summary503).toMatchObject({ outcome: 'success', pending: 0, skipped: 1, failed: 0, ackBlockedCount: 0 });

        // 4) Sync #3 delivers SAME V2 when image downloads succeed (200 OK) again -> STILL suppressed!
        hoisted.requestUrl.mockReset();
        hoisted.requestUrl.mockResolvedValue({
            status: 200,
            headers: { 'content-type': 'image/png', 'x-asset-status': 'READY' },
            arrayBuffer: pngBytes(),
        });
        f.tasksById.set(301, task301V2Sign1);
        f.setPage([task301V2Sign1]);
        const summary200 = await f.plugin.syncNow('manual');
        await f.plugin['persistenceQueue'];

        expect(hoisted.modals).toHaveLength(1);
        expect(f.plugin.syncService.getKeptLocalConflictVersions()).toEqual({ 301: v2Hash });
        expect(f.files.get(task301Path)).toBe(locallyEdited);
        expect(summary200).toMatchObject({ outcome: 'success', pending: 0, skipped: 1, failed: 0, ackBlockedCount: 0 });

        // 5) Sync #4 delivers genuinely NEW cloud version V3 -> conflict modal DOES pop up again!
        f.tasksById.set(301, task301V3NewCloud);
        f.setPage([task301V3NewCloud]);
        await f.plugin.syncNow('manual');
        await f.plugin['persistenceQueue'];

        expect(hoisted.requestUrl).toHaveBeenCalledTimes(1);
        expect(hoisted.modals).toHaveLength(2);
        expect(f.plugin.syncService.getKeptLocalConflictVersions()).toEqual({});
        expect(f.getSavedLocalState().keptLocalConflictVersions).toBeUndefined();
        expect(f.files.get(task301Path)).toBe(locallyEdited);
    });

    it('keeps "保留本地修改" suppressed in daily-merge syncNow across transient 503 image errors and rotated URLs, then re-alerts on a genuinely new cloud version', async () => {
        const f = createFixture();
        f.plugin.settings.imageMode = 'local';
        f.plugin.settings.mergeMode = 'daily';
        f.plugin.syncService.updateSettings(f.plugin.settings);

        const dailyV1: SyncTask = {
            ...f.task1V1,
            id: 302,
            content_source: 'wechat',
            title: '按日合并含图冲突测试',
            display_title: '按日合并含图冲突测试',
            source_title: '按日合并含图冲突测试',
            note_markdown_content: '## 智能笔记\n\n按日初版\n\n![初图](https://media.clip2md.cn/assets/302-v1.png?sign=100-a)',
            source_markdown_content: null,
            ack_token: null,
        };
        const dailyV2Sign1: SyncTask = {
            ...dailyV1,
            note_content_version: 2,
            note_markdown_content: '## 智能笔记\n\n按日第二版\n\n![新图](https://media.clip2md.cn/assets/302-v2.png?sign=200-b)',
            updated_at: '2026-12-13T06:10:00Z',
        };
        const dailyV2Rotated: SyncTask = {
            ...dailyV2Sign1,
            note_markdown_content: '## 智能笔记\n\n按日第二版\n\n![新图](https://media.clip2md.cn/assets/302-v2.png?sign=300-c)',
        };
        const dailyV3: SyncTask = {
            ...dailyV2Sign1,
            note_content_version: 3,
            note_markdown_content: '## 智能笔记\n\n按日第三版新正文\n\n![新图](https://media.clip2md.cn/assets/302-v2.png?sign=400-d)',
            updated_at: '2026-12-13T07:10:00Z',
        };

        hoisted.requestUrl.mockResolvedValue({
            status: 200,
            headers: { 'content-type': 'image/png', 'x-asset-status': 'READY' },
            arrayBuffer: pngBytes(),
        });

        // 1) Initial sync writes daily note cleanly, then user edits the block locally.
        f.tasksById.set(302, dailyV1);
        f.setPage([dailyV1]);
        await f.plugin.syncNow('manual');
        expect(hoisted.requestUrl).toHaveBeenCalledTimes(1);
        const dailyPath = f.plugin.syncService.getTaskFileMap()[302];
        expect(dailyPath).toBeTruthy();
        const editedDaily = f.files.get(dailyPath)!.replace('按日初版', '按日初版（本地已改）');
        f.files.set(dailyPath, editedDaily);

        // 2) Sync #1 delivers V2 (200 OK) -> modal opens -> user chooses "保留本地修改".
        hoisted.requestUrl.mockClear();
        f.tasksById.set(302, dailyV2Sign1);
        f.setPage([dailyV2Sign1]);
        await f.plugin.syncNow('manual');
        expect(hoisted.requestUrl).toHaveBeenCalledTimes(1);
        expect(hoisted.modals).toHaveLength(1);
        const dailyV2Hash = f.plugin.syncService.localEditConflict(302)!.proposedHash;
        hoisted.modals[0].buttons.find((b) => b.text === '保留本地修改')!.onClick!();
        await f.plugin['persistenceQueue'];
        expect(f.plugin.syncService.getKeptLocalConflictVersions()).toEqual({ 302: dailyV2Hash });

        // 3) Sync #2 delivers SAME V2 with rotated URL + transient 503 -> NO second modal, clean success!
        hoisted.requestUrl.mockReset();
        hoisted.requestUrl.mockResolvedValue({
            status: 503,
            headers: {},
            arrayBuffer: new ArrayBuffer(0),
        });
        f.tasksById.set(302, dailyV2Rotated);
        f.setPage([dailyV2Rotated]);
        const summary503 = await f.plugin.syncNow('manual');
        await f.plugin['persistenceQueue'];

        expect(hoisted.requestUrl).not.toHaveBeenCalled();
        expect(hoisted.modals).toHaveLength(1);
        expect(f.plugin.syncService.getPendingTaskIds()).toEqual([]);
        expect(f.plugin.syncService.getKeptLocalConflictVersions()).toEqual({ 302: dailyV2Hash });
        expect(f.getSavedLocalState().keptLocalConflictVersions).toEqual({ 302: dailyV2Hash });
        expect(f.files.get(dailyPath)).toBe(editedDaily);
        expect(summary503).toMatchObject({ outcome: 'success', pending: 0, skipped: 1, failed: 0, ackBlockedCount: 0 });

        // 4) Sync #3 delivers genuinely NEW V3 -> modal #2 DOES open!
        hoisted.requestUrl.mockReset();
        hoisted.requestUrl.mockResolvedValue({
            status: 200,
            headers: { 'content-type': 'image/png', 'x-asset-status': 'READY' },
            arrayBuffer: pngBytes(),
        });
        f.tasksById.set(302, dailyV3);
        f.setPage([dailyV3]);
        await f.plugin.syncNow('manual');
        await f.plugin['persistenceQueue'];

        expect(hoisted.requestUrl).toHaveBeenCalledTimes(1);
        expect(hoisted.modals).toHaveLength(2);
        expect(f.plugin.syncService.getKeptLocalConflictVersions()).toEqual({});
        expect(f.getSavedLocalState().keptLocalConflictVersions).toBeUndefined();
        expect(f.files.get(dailyPath)).toBe(editedDaily);
    });

    it('applies single-note "备份原文件并应用云端更新" without a second modal when 503 image download recovers to 200 OK with rotated URLs, while guarding local and cloud edits', async () => {
        const f = createFixture();
        f.plugin.settings.imageMode = 'local';
        f.plugin.syncService.updateSettings(f.plugin.settings);

        const task303V1: SyncTask = {
            ...f.task1V1,
            id: 303,
            title: '确认覆盖单篇图片恢复测试',
            display_title: '确认覆盖单篇图片恢复测试',
            source_title: '确认覆盖单篇图片恢复测试',
            note_markdown_content: '## 智能笔记\n\n第一版正文',
            source_markdown_content: null,
            ack_token: null,
        };
        const task303V2Sign1: SyncTask = {
            ...task303V1,
            note_content_version: 2,
            note_markdown_content: '## 智能笔记\n\n云端第二版含图\n\n![云图](https://media.clip2md.cn/assets/303-v2.png?sign=100-aaa)',
            updated_at: '2026-12-13T06:30:00Z',
            ack_scope: {
                version: 2,
                content_mode: 'full',
                image_mode: 'local',
                required_assets: [
                    { id: 30301, url: 'https://media.clip2md.cn/assets/303-v2.png?sign=100-aaa', status: 'READY' },
                ],
            },
        };
        const task303V2Rotated: SyncTask = {
            ...task303V2Sign1,
            note_markdown_content: '## 智能笔记\n\n云端第二版含图\n\n![云图](https://media.clip2md.cn/assets/303-v2.png?sign=200-bbb)',
            ack_scope: {
                version: 2,
                content_mode: 'full',
                image_mode: 'local',
                required_assets: [
                    { id: 30301, url: 'https://media.clip2md.cn/assets/303-v2.png?sign=200-bbb', status: 'READY' },
                ],
            },
        };
        const task303V3Changed: SyncTask = {
            ...task303V2Rotated,
            note_content_version: 3,
            note_markdown_content: '## 智能笔记\n\n云端第三版新正文\n\n![云图](https://media.clip2md.cn/assets/303-v2.png?sign=300-ccc)',
            updated_at: '2026-12-13T07:30:00Z',
        };

        // 1) Initial sync writes V1 cleanly, then user edits locally.
        f.tasksById.set(303, task303V1);
        f.setPage([task303V1]);
        await f.plugin.syncNow('manual');
        const notePath = f.plugin.syncService.getTaskFileMap()[303];
        expect(notePath).toBeTruthy();
        const locallyEdited = `${f.files.get(notePath)!}\n\n本地重要批注 303`;
        f.files.set(notePath, locallyEdited);

        // 2) Sync #1 delivers V2 while image download hits 503 -> Modal #1 opens.
        hoisted.requestUrl.mockResolvedValue({ status: 503, headers: {}, arrayBuffer: new ArrayBuffer(0) });
        f.tasksById.set(303, task303V2Sign1);
        f.setPage([task303V2Sign1]);
        await f.plugin.syncNow('manual');
        expect(hoisted.modals).toHaveLength(1);
        expect(f.plugin.syncService.localEditConflict(303)?.proposed).toContain('图片仍在处理中');

        // 3) Guard 1: User edits local note AGAIN before clicking confirm -> follow-up sync MUST re-prompt (Modal #2) without overwriting!
        const editedAgain = `${locallyEdited}\n\n确认前又补写了一行`;
        f.files.set(notePath, editedAgain);
        hoisted.requestUrl.mockResolvedValue({
            status: 200,
            headers: { 'content-type': 'image/png', 'x-asset-status': 'READY' },
            arrayBuffer: pngBytes(),
        });
        f.tasksById.set(303, task303V2Rotated);
        hoisted.modals[0].buttons.find((b) => b.text === '备份原文件并应用云端更新')!.onClick!();
        await vi.waitFor(() => {
            expect(hoisted.modals).toHaveLength(2);
            expect(f.plugin['syncing']).toBe(false);
        });
        expect(f.files.get(notePath)).toBe(editedAgain);

        // 4) Guard 2: Cloud genuinely changes to V3 before follow-up -> clicking confirm on V2 modal MUST re-prompt (Modal #3) without overwriting!
        hoisted.requestUrl.mockResolvedValue({ status: 503, headers: {}, arrayBuffer: new ArrayBuffer(0) });
        f.tasksById.set(303, task303V2Sign1);
        f.setPage([task303V2Sign1]);
        await f.plugin.syncNow('manual');
        expect(hoisted.modals).toHaveLength(3);

        hoisted.requestUrl.mockResolvedValue({
            status: 200,
            headers: { 'content-type': 'image/png', 'x-asset-status': 'READY' },
            arrayBuffer: pngBytes(),
        });
        f.tasksById.set(303, task303V3Changed);
        hoisted.modals[2].buttons.find((b) => b.text === '备份原文件并应用云端更新')!.onClick!();
        await vi.waitFor(() => {
            expect(hoisted.modals).toHaveLength(4);
            expect(f.plugin['syncing']).toBe(false);
        });
        expect(f.files.get(notePath)).toBe(editedAgain);
        expect(f.plugin.syncService.localEditConflict(303)?.proposed).toContain('云端第三版新正文');

        // 5) Happy path: 503 conflict on V2 -> click confirm -> follow-up sync gets same V2 (rotated sign) + 200 OK -> applies cleanly with ZERO extra modal!
        hoisted.requestUrl.mockResolvedValue({ status: 503, headers: {}, arrayBuffer: new ArrayBuffer(0) });
        f.tasksById.set(303, task303V2Sign1);
        f.setPage([task303V2Sign1]);
        await f.plugin.syncNow('manual');
        const modalCountBeforeConfirm = hoisted.modals.length;
        expect(f.plugin.syncService.localEditConflict(303)?.proposed).toContain('图片仍在处理中');

        hoisted.requestUrl.mockResolvedValue({
            status: 200,
            headers: { 'content-type': 'image/png', 'x-asset-status': 'READY' },
            arrayBuffer: pngBytes(),
        });
        f.tasksById.set(303, task303V2Rotated);
        hoisted.modals[modalCountBeforeConfirm - 1].buttons
            .find((b) => b.text === '备份原文件并应用云端更新')!
            .onClick!();

        await vi.waitFor(() => {
            expect(f.files.get(notePath)).toContain('云端第二版含图');
            expect(f.plugin['syncing']).toBe(false);
        });
        await f.plugin['persistenceQueue'];

        expect(hoisted.modals).toHaveLength(modalCountBeforeConfirm);
        expect(f.files.get(notePath)).toMatch(/!\[云图\]\([^\n]+\.png\)/);
        expect(f.files.get(notePath)).not.toContain('图片仍在处理中');
        expect(f.plugin.syncService.localEditConflict(303)).toBeUndefined();
        expect(f.plugin.syncService.getPendingTaskIds()).toEqual([]);
        const backupPaths = [...f.files.keys()].filter((p) => p.includes('.clip2md-note-backups/303-'));
        expect(backupPaths).toHaveLength(1);
        expect(f.files.get(backupPaths[0])).toBe(editedAgain);
    });

    it('applies daily-merge "备份原文件并应用云端更新" without a second modal when 503 image download recovers to 200 OK with rotated URLs, while guarding local and cloud edits', async () => {
        const f = createFixture();
        f.plugin.settings.imageMode = 'local';
        f.plugin.settings.mergeMode = 'daily';
        f.plugin.syncService.updateSettings(f.plugin.settings);

        const dailyV1: SyncTask = {
            ...f.task1V1,
            id: 304,
            content_source: 'wechat',
            title: '按日确认覆盖恢复测试',
            display_title: '按日确认覆盖恢复测试',
            source_title: '按日确认覆盖恢复测试',
            note_markdown_content: '## 智能笔记\n\n按日初版 304',
            source_markdown_content: null,
            ack_token: null,
        };
        const dailyV2Sign1: SyncTask = {
            ...dailyV1,
            note_content_version: 2,
            note_markdown_content: '## 智能笔记\n\n按日云端第二版 304\n\n![按日图](https://media.clip2md.cn/assets/304-v2.png?sign=100-aaa)',
            updated_at: '2026-12-13T06:40:00Z',
        };
        const dailyV2Rotated: SyncTask = {
            ...dailyV2Sign1,
            note_markdown_content: '## 智能笔记\n\n按日云端第二版 304\n\n![按日图](https://media.clip2md.cn/assets/304-v2.png?sign=200-bbb)',
        };
        const dailyV3Changed: SyncTask = {
            ...dailyV2Rotated,
            note_content_version: 3,
            note_markdown_content: '## 智能笔记\n\n按日云端第三版 304\n\n![按日图](https://media.clip2md.cn/assets/304-v2.png?sign=300-ccc)',
            updated_at: '2026-12-13T07:40:00Z',
        };

        // 1) Sync V1 cleanly and edit local daily block.
        f.tasksById.set(304, dailyV1);
        f.setPage([dailyV1]);
        await f.plugin.syncNow('manual');
        const dailyPath = f.plugin.syncService.getTaskFileMap()[304];
        expect(dailyPath).toBeTruthy();
        const editedDaily = f.files.get(dailyPath)!.replace('按日初版 304', '按日初版 304（本地已改）');
        f.files.set(dailyPath, editedDaily);

        // 2) Sync #1 hits 503 -> Modal #1 opens.
        hoisted.requestUrl.mockResolvedValue({ status: 503, headers: {}, arrayBuffer: new ArrayBuffer(0) });
        f.tasksById.set(304, dailyV2Sign1);
        f.setPage([dailyV2Sign1]);
        await f.plugin.syncNow('manual');
        expect(hoisted.modals).toHaveLength(1);
        expect(f.plugin.syncService.localEditConflict(304)?.proposed).toContain('图片仍在处理中');

        // 3) Local edit guard: edit daily block again before confirm -> re-prompts (Modal #2) without overwriting!
        const editedDailyAgain = editedDaily.replace('本地已改', '本地二次修改');
        f.files.set(dailyPath, editedDailyAgain);
        hoisted.requestUrl.mockResolvedValue({
            status: 200,
            headers: { 'content-type': 'image/png', 'x-asset-status': 'READY' },
            arrayBuffer: pngBytes(),
        });
        f.tasksById.set(304, dailyV2Rotated);
        hoisted.modals[0].buttons.find((b) => b.text === '备份原文件并应用云端更新')!.onClick!();
        await vi.waitFor(() => {
            expect(hoisted.modals).toHaveLength(2);
            expect(f.plugin['syncing']).toBe(false);
        });
        expect(f.files.get(dailyPath)).toBe(editedDailyAgain);

        // 4) Cloud edit guard: cloud changes to V3 before confirm -> re-prompts without overwriting!
        hoisted.requestUrl.mockResolvedValue({ status: 503, headers: {}, arrayBuffer: new ArrayBuffer(0) });
        f.tasksById.set(304, dailyV2Sign1);
        f.setPage([dailyV2Sign1]);
        await f.plugin.syncNow('manual');
        expect(hoisted.modals).toHaveLength(3);

        hoisted.requestUrl.mockResolvedValue({
            status: 200,
            headers: { 'content-type': 'image/png', 'x-asset-status': 'READY' },
            arrayBuffer: pngBytes(),
        });
        f.tasksById.set(304, dailyV3Changed);
        hoisted.modals[2].buttons.find((b) => b.text === '备份原文件并应用云端更新')!.onClick!();
        await vi.waitFor(() => {
            expect(hoisted.modals).toHaveLength(4);
            expect(f.plugin['syncing']).toBe(false);
        });
        expect(f.files.get(dailyPath)).toBe(editedDailyAgain);

        // 5) Happy path: 503 conflict -> confirm -> 200 OK follow-up with rotated URL -> backs up & applies with ZERO extra modal!
        hoisted.requestUrl.mockResolvedValue({ status: 503, headers: {}, arrayBuffer: new ArrayBuffer(0) });
        f.tasksById.set(304, dailyV2Sign1);
        f.setPage([dailyV2Sign1]);
        await f.plugin.syncNow('manual');
        const modalCountBeforeConfirm = hoisted.modals.length;

        hoisted.requestUrl.mockResolvedValue({
            status: 200,
            headers: { 'content-type': 'image/png', 'x-asset-status': 'READY' },
            arrayBuffer: pngBytes(),
        });
        f.tasksById.set(304, dailyV2Rotated);
        hoisted.modals[modalCountBeforeConfirm - 1].buttons
            .find((b) => b.text === '备份原文件并应用云端更新')!
            .onClick!();

        await vi.waitFor(() => {
            expect(f.files.get(dailyPath)).toContain('按日云端第二版 304');
            expect(f.plugin['syncing']).toBe(false);
        });
        await f.plugin['persistenceQueue'];

        expect(hoisted.modals).toHaveLength(modalCountBeforeConfirm);
        expect(f.files.get(dailyPath)).toMatch(/!\[按日图\]\([^\n]+\.png\)/);
        expect(f.files.get(dailyPath)).not.toContain('图片仍在处理中');
        expect(f.plugin.syncService.localEditConflict(304)).toBeUndefined();
        expect(f.plugin.syncService.getPendingTaskIds()).toEqual([]);
        const backupPaths = [...f.files.keys()].filter((p) => p.includes('.clip2md-note-backups/304-'));
        expect(backupPaths).toHaveLength(1);
        expect(f.files.get(backupPaths[0])).toBe(editedDailyAgain);
    });
});
