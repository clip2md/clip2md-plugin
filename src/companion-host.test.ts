// @vitest-environment jsdom
import { webcrypto } from "node:crypto";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { Platform, TFile } from "obsidian";
import { CompanionHost } from "./companion-host";
import {
  BRIDGE_EVENTS,
  type HostBridge,
  type TaskContext,
} from "./companion-protocol";
import { readLocalProperties } from "./local-properties";
import { renderLocalSourceNote } from "./desktop-variables";
import BijiSyncPlugin from "./main";
const favoriteMocks = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('obsidian', async original => ({ ...await original<Record<string, unknown>>(), requestUrl: favoriteMocks.request }));
class Bus {
  listeners = new Map<string, Set<(...args: unknown[]) => unknown>>();
  on(name: string, callback: (...args: unknown[]) => unknown) {
    const set = this.listeners.get(name) || new Set();
    set.add(callback);
    this.listeners.set(name, set);
    return { name, callback };
  }
  trigger(name: string, ...args: unknown[]) {
    for (const callback of this.listeners.get(name) || []) callback(...args);
  }
  onLayoutReady(callback: () => void) {
    callback();
  }
}
function fixture(Host = CompanionHost, notePath = "Notes/a.md") {
  Platform.isDesktopApp = true;
  const bus = new Bus();
  const files = new Map([
    [
      notePath,
      "---\ntitle: Original\nurl: https://example.test/post\n---\n<!-- biji-task-id:42 -->\nCloud body",
    ],
  ]);
  const local = new Map<string, unknown>();
  const intervals: number[] = [];
  const file = (path: string) =>
    files.has(path) ? Object.assign(new TFile(), { path }) : null;
  let pending: unknown[] = [];
  let writing = Promise.resolve();
  const plugin = {
    clientInfoChanged: vi.fn(),
    settings: { apiKey: "test-key", installationId: "device-1" },
    app: {
      workspace: bus,
      loadLocalStorage: (key: string) => local.get(key),
      saveLocalStorage: (key: string, value: unknown) =>
        local.set(key, structuredClone(value)),
      vault: {
        getFileByPath: file,
        getMarkdownFiles: () => [...files.keys()].map(file),
        read: async (f: TFile) => files.get(f.path)!,
        process: async (f: TFile, update: (text: string) => string) =>
          files.set(f.path, update(files.get(f.path)!)),
      },
    },
    registerEvent: vi.fn(),
    registerInterval: (id: number) => intervals.push(id),
    addCommand: vi.fn(),
    syncService: {
      getTaskFileMap: () => ({ 42: notePath }),
      runExclusive: <T>(action: () => Promise<T>) => {
        const next = writing.then(action);
        writing = next.then(
          () => undefined,
          () => undefined,
        );
        return next;
      },
    },
    syncAckQueue: { snapshot: () => pending },
  };
  const host = new Host(plugin as unknown as BijiSyncPlugin);
  let bridge!: HostBridge;
  bus.on(BRIDGE_EVENTS.ready, (value) => {
    bridge = value as HostBridge;
  });
  return {
    plugin,
    host,
    bus,
    files,
    local,
    bridge: () => bridge,
    pending: (value: unknown[]) => (pending = value),
    close: () => intervals.forEach(clearInterval),
  };
}
beforeEach(() => {
  vi.stubGlobal("crypto", webcrypto);
  vi.useFakeTimers();
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});
describe("independent plugin bridge", () => {
  it('updates readable template properties while preserving user edits and deferring incompatible receipts',async()=>{
    const f=fixture();
    Object.assign(f.plugin.settings,{frontmatterTemplate:'---\ntitle: Cloud\n作者: {{local_author}}\n点赞数: {{local_likes}}\n---',sourcePropertiesTemplateInitialized:true});
    f.files.set('Notes/a.md','---\ntitle: Original\nurl: https://example.test/post\n作者: null\n点赞数: null\n---\n<!-- biji-task-id:42 -->\nCloud body');
    await f.host.start();const bridge=f.bridge(),context=(await bridge.listTasks())[0];
    f.pending([{taskId:42,savedProof:{projection:'local-properties-v1'}}]);
    expect((await bridge.applyMetadata({context,properties:{author:'原作者',likes:0},previous:{}})).status).toBe('deferred');
    f.pending([]);await bridge.applyMetadata({context,properties:{author:'原作者',likes:0},previous:{}});
    expect(f.files.get('Notes/a.md')).toContain('作者: 原作者');expect(f.files.get('Notes/a.md')).not.toContain('clip2md_local_');
    f.files.set('Notes/a.md',f.files.get('Notes/a.md')!.replace('作者: 原作者','作者: 我的作者'));
    const result=await bridge.applyMetadata({context:(await bridge.listTasks())[0],properties:{author:'新作者',likes:2},previous:{author:'原作者',likes:0}});
    expect(result.preserved).toContain('author');expect(f.files.get('Notes/a.md')).toContain('作者: 我的作者');expect(f.files.get('Notes/a.md')).toContain('点赞数: 2');
    expect(f.files.get('Notes/a.md')).toContain('Cloud body');f.close();
  });
  it('submits favorites through the credential-owning host and feeds accepted IDs to the existing sync path', async () => {
    const f = fixture();
    const markPending = vi.fn(), persist = vi.fn(async () => {}), syncNow = vi.fn(async () => {});
    Object.assign(f.plugin, { isUpdatePaused: () => false, persistSyncState: persist, syncNow });
    Object.assign(f.plugin.syncService, { markPending });
    await f.host.start();
    f.bus.trigger(BRIDGE_EVENTS.state, { version: 1, available: true, enabled: true, deployment: 'integrated' });
    favoriteMocks.request.mockImplementation(async (args: { url: string; body: string }) => ({ status: 200, headers: {}, json: args.url.endsWith('/auth/me')
      ? { daily_quota: 1, permanent_quota: 0 } : args.url.endsWith('/links/favorites/preflight')
        ? { matches: JSON.parse(args.body).urls.map((url: string) => ({ url, task_id: null })) } : { kind: 'task', task: { id: 99 } } }));
    const bridge = f.bridge(), scope = await bridge.bindingScope!(), saved = vi.fn(async () => {});
    const response = await bridge.submitFavoriteLinks!({ bindingScope: scope, platform: 'douyin', entries: [{ url: 'https://www.douyin.com/video/123', requestKey: 'favorite-request-123' }], shouldContinue: () => true, onResult: saved });
    expect(saved).toHaveBeenCalledWith({ url: 'https://www.douyin.com/video/123', status: 'created', taskId: 99 });
    expect(markPending).toHaveBeenCalledWith(99); expect(persist).toHaveBeenCalled(); expect(syncNow).toHaveBeenCalledWith('manual'); expect(response.syncTriggered).toBe(true);
    expect(favoriteMocks.request.mock.calls.every(([args]) => args.headers['X-API-Key'] === 'test-key')).toBe(true);
    f.close();
  });
  it("supports either load order and never exposes a cloud credential", async () => {
    const f = fixture();
    await f.host.start();
    const bridge = f.bridge();
    expect(bridge.version).toBe(1);
    let ready = 0;
    f.bus.on(BRIDGE_EVENTS.ready, () => ready++);
    f.bus.trigger(BRIDGE_EVENTS.hello, 1);
    expect(ready).toBe(1);
    f.bus.trigger(BRIDGE_EVENTS.hello, 2);
    expect(ready).toBe(2);
    expect(f.bridge().version).toBe(1);
    const tasks = await bridge.listTasks();
    expect(tasks).toHaveLength(1);
    expect(JSON.stringify(tasks)).not.toContain("test-key");
    expect(Object.keys(bridge).sort()).toEqual([
      "applyMetadata",
      "bindingScope",
      "capabilities",
      "enableSourceProperties",
      "flushLogs",
      "integratedDesktop",
      "listTasks",
      "openFeedback",
      "renderCloudAccount",
      "resolveTask",
      "setDesktopEnabled",
      "submitFavoriteLinks",
      "updatePaused",
      "version",
    ]);
    f.close();
  });
  it("keeps saved task context when optional source fields are absent", async () => {
    const f = fixture();
    await f.host.start();
    await f.host.taskSaved(
      {
        id: 42,
        status: "SUCCESS",
        url: "https://example.test/post",
        note_content_version: 1,
        source_content_version: 1,
      } as never,
      "Notes/a.md",
    );
    const context = await f.bridge().resolveTask(42);
    expect(context).toMatchObject({
      taskId: 42,
      sourceUrl: "https://example.test/post",
      notePath: "Notes/a.md",
      cloudStatus: "success",
    });
    expect(context).not.toHaveProperty("sourceTitle");
    expect(context).not.toHaveProperty("createdAt");
    expect(context).not.toHaveProperty("sourceDate");
    expect(context).not.toHaveProperty("contentSource");
    f.close();
  });
  it("accepts root-level notes when applying local metadata", async () => {
    const f = fixture(CompanionHost, "root.md");
    await f.host.start();
    const context = (await f.bridge().listTasks())[0];
    expect(context).not.toHaveProperty("commentFolder");
    expect((await f.bridge().applyMetadata({
      context,
      properties: { author: "根目录作者" },
      previous: {},
    })).status).toBe("applied");
    expect(f.files.get("root.md")).toContain("根目录作者");
    f.close();
  });
  it("defers old receipts and serializes allowed local property changes", async () => {
    const f = fixture();
    await f.host.start();
    const bridge = f.bridge(),
      context = (await bridge.listTasks())[0];
    f.pending([{ taskId: 42, savedProof: { contentHash: "old" } }]);
    expect(
      (
        await bridge.applyMetadata({
          context,
          properties: { author: "作者" },
          previous: {},
        })
      ).status,
    ).toBe("deferred");
    f.pending([]);
    expect(
      (
        await bridge.applyMetadata({
          context,
          properties: { author: "作者", likes: 0 },
          previous: {},
        })
      ).status,
    ).toBe("applied");
    const current = await bridge.resolveTask(42);
    expect(current?.contentVersion).toBe(context.contentVersion);
    expect(readLocalProperties(f.files.get("Notes/a.md")!)).toMatchObject({
      author: "作者",
      likes: 0,
    });
    f.close();
  });
  it("writes native media embeds with blank-line spacing, transcript links, and source note links into body markers", async () => {
    const f = fixture();
    f.files.set(
      "Notes/a.md",
      [
        "---",
        "title: Original",
        "url: https://example.test/post",
        "---",
        "<!-- biji-task-id:42 -->",
        "<!-- clip2md-local-variable:v1:42:local_media:0 --><!-- /clip2md-local-variable:42:local_media:0 -->",
        "<!-- clip2md-local-variable:v1:42:local_cover:1 --><!-- /clip2md-local-variable:42:local_cover:1 -->",
        "<!-- clip2md-local-variable:v1:42:local_gallery:2 --><!-- /clip2md-local-variable:42:local_gallery:2 -->",
        "<!-- clip2md-local-variable:v1:42:local_transcript:3 --><!-- /clip2md-local-variable:42:local_transcript:3 -->",
        "<!-- clip2md-local-variable:v1:42:local_source_note:4 --><!-- /clip2md-local-variable:42:local_source_note:4 -->",
      ].join("\n"),
    );
    await f.host.start();
    const context = (await f.bridge().listTasks())[0];
    const result = await f.bridge().applyMetadata({
      context,
      properties: {},
      previous: {},
      localValues: {
        local_media: ["aaa/42/video.mp4", "aaa/42/audio.m4a"],
        local_cover: "",
        local_gallery: ["aaa/42/pic 1.png"],
        local_transcript: "[00:01:05] 你好世界",
        local_source_note: "Clip2MD/_local/42/本地资料.md",
      },
    });
    expect(result.status).toBe("applied");
    const updated = f.files.get("Notes/a.md")!;
    expect(updated).toContain(
      "<!-- clip2md-local-variable:v1:42:local_media:0 -->\n\n![[aaa/42/video.mp4]]\n\n![[aaa/42/audio.m4a]]\n\n<!-- /clip2md-local-variable:42:local_media:0 -->",
    );
    expect(updated).toContain(
      "<!-- clip2md-local-variable:v1:42:local_cover:1 --><!-- /clip2md-local-variable:42:local_cover:1 -->",
    );
    expect(updated).toContain(
      "<!-- clip2md-local-variable:v1:42:local_gallery:2 -->\n\n![](</aaa/42/pic%201.png>)\n\n<!-- /clip2md-local-variable:42:local_gallery:2 -->",
    );
    expect(updated).toContain(
      "<!-- clip2md-local-variable:v1:42:local_transcript:3 -->[00:01:05](</aaa/42/video.mp4#t=65>) 你好世界<!-- /clip2md-local-variable:42:local_transcript:3 -->",
    );
    expect(updated).toContain(
      "<!-- clip2md-local-variable:v1:42:local_source_note:4 -->[[Clip2MD/_local/42/本地资料|本地资料]]<!-- /clip2md-local-variable:42:local_source_note:4 -->",
    );

    expect(renderLocalSourceNote("[[Notes/资料|资料页]]")).toBe("[[Notes/资料|资料页]]");
    expect(renderLocalSourceNote("../secret.md")).toBe("");
    expect(renderLocalSourceNote("[[../secret|bad]]")).toBe("");
    expect(renderLocalSourceNote("/etc/passwd")).toBe("");
    expect(renderLocalSourceNote("https://evil.test/a.md")).toBe("");
    expect(renderLocalSourceNote("Notes/a\nb.md")).toBe("");
    f.close();
  });
  it("forwards validated resolved_url, sanitizes multiline/long titles, and logs taskSaved emit and skip reasons", async () => {
    const f = fixture();
    const log = vi.fn();
    Object.assign(f.plugin, { logger: { log } });
    await f.host.start();
    const emitted: TaskContext[] = [];
    f.bus.on(BRIDGE_EVENTS.saved, (ctx) => emitted.push(ctx as TaskContext));

    const longMultilineTitle = `第一行标题\n第二行标题\r\n${"长".repeat(1200)}`;
    await f.host.taskSaved(
      {
        id: 42,
        status: "SUCCESS",
        url: "https://v.douyin.com/short123/",
        resolved_url: "https://www.douyin.com/video/7123456789012345678",
        title: longMultilineTitle,
        source_title: "原站标题\r\n第二行\0尾部",
        created_at: "2026-12-22T01:00:00Z\n",
        source_date: "2026-12-21\r\n",
        content_source: "douyin\n",
        note_content_version: 2,
        source_content_version: 3,
      } as never,
      "Notes/a.md",
    );

    expect(emitted).toHaveLength(1);
    expect(emitted[0].resolvedUrl).toBe("https://www.douyin.com/video/7123456789012345678");
    expect(emitted[0].noteTitle).not.toMatch(/[\r\n\0]/);
    expect(emitted[0].noteTitle!.length).toBeLessThanOrEqual(1024);
    expect(emitted[0].sourceTitle).toBe("原站标题 第二行 尾部");
    expect(emitted[0].contentSource).toBe("douyin");
    expect(log).toHaveBeenCalledWith("bridge.task_saved", { taskId: 42, daily: false });

    // Invalid resolved_url is dropped without discarding the TaskContext
    await f.host.taskSaved(
      {
        id: 42,
        status: "SUCCESS",
        url: "https://v.douyin.com/short123/",
        resolved_url: "https://user:secret@douyin.com/video/1",
        title: "正常标题",
        note_content_version: 2,
        source_content_version: 4,
      } as never,
      "Notes/a.md",
    );
    expect(emitted).toHaveLength(2);
    expect(emitted[1]).not.toHaveProperty("resolvedUrl");

    // Multiline YAML title in note file is sanitized during validateResolved
    f.files.set(
      "Notes/a.md",
      "---\ntitle: |\n  第一行\n  第二行\nurl: https://v.douyin.com/short123/\n---\n<!-- biji-task-id:42 -->\nBody",
    );
    const resolved = await f.bridge().resolveTask(42);
    expect(resolved?.noteTitle).toBe("第一行 第二行");

    // Skip reasons are logged cleanly without secrets/URLs
    log.mockClear();
    await f.host.taskSaved({ id: 101, status: "SUCCESS", url: "" } as never, "Notes/a.md");
    await f.host.taskSaved({ id: 102, status: "PENDING", url: "https://example.test/?token=secret" } as never, "Notes/a.md");
    await f.host.taskSaved({ id: 103, status: "SUCCESS", url: "https://example.test/?token=secret" } as never, "Notes/missing.md");
    await f.host.taskSaved({ id: 104, status: "SUCCESS", url: "javascript:alert(1)", note_content_version: 1, source_content_version: 1 } as never, "Notes/a.md");
    f.host.stop();
    await f.host.taskSaved({ id: 105, status: "SUCCESS", url: "https://example.test/post" } as never, "Notes/a.md");

    expect(log).toHaveBeenCalledWith("bridge.task_saved_skipped", { taskId: 101, reason: "no_url" });
    expect(log).toHaveBeenCalledWith("bridge.task_saved_skipped", { taskId: 102, reason: "status_not_success" });
    expect(log).toHaveBeenCalledWith("bridge.task_saved_skipped", { taskId: 103, reason: "file_missing" });
    expect(log).toHaveBeenCalledWith("bridge.task_saved_skipped", { taskId: 104, reason: "invalid_context" });
    expect(log).toHaveBeenCalledWith("bridge.task_saved_skipped", { taskId: 105, reason: "inactive" });
    expect(JSON.stringify(log.mock.calls)).not.toContain("secret");
    f.close();
  });
  it("triggers source property upgrade when companion enables and sourceNotePropertyInitialized is false", async () => {
    const f = fixture();
    const enableSourcePropertiesTemplate = vi.fn(async () => {});
    Object.assign(f.plugin, { enableSourcePropertiesTemplate });
    Object.assign(f.plugin.settings, {
      sourcePropertiesTemplateInitialized: true,
      sourceNotePropertyInitialized: false,
    });
    await f.host.start();
    f.bus.trigger(BRIDGE_EVENTS.state, { version: 1, available: true, enabled: true, deployment: "integrated", message: "ready" });
    expect(enableSourcePropertiesTemplate).toHaveBeenCalledOnce();
    f.close();
  });
  it("notifies companion.taskSaved even when remote images have pendingAssets or failedAssets and forwards resolvedUrl to prepareTemplateValues", async () => {
    Platform.isDesktopApp = true;
    const plugin = Object.create(BijiSyncPlugin.prototype) as BijiSyncPlugin;
    const prepareTemplateValues = vi.fn(async () => ({ local_author: "作者" }));
    const taskSaved = vi.fn(async () => {});
    const scope = "b".repeat(64);
    Object.assign(plugin, {
      settings: {
        apiKey: "test-key",
        targetFolder: "Clip2MD",
        template: "{{content}} {{local_author}}",
        frontmatterTemplate: '---\ntitle: "{{note_title}}"\n---',
        syncContentMode: "full",
        imageMode: "local",
      },
      app: { vault: {} },
      localState: { unresolvedTaskIds: [] },
      companion: {
        snapshot: () => ({ enabled: true, prepareTemplateValues }),
        bindingScope: async () => scope,
        taskSaved,
      },
      syncService: {
        folderForTask: () => "Clip2MD",
        renderToVault: vi.fn(async () => ({
          filepath: "Clip2MD/note.md",
          skipped: false,
          pendingAssets: true,
          failedAssets: false,
        })),
        markPending: vi.fn(),
        markComplete: vi.fn(),
      },
      syncAckQueue: {
        remove: vi.fn(async () => {}),
        enqueue: vi.fn(async () => {}),
        flush: vi.fn(async () => {}),
      },
      updateSyncProgress: vi.fn(),
      recordBlockedAck: vi.fn(),
      persistSyncState: vi.fn(async () => {}),
    });
    const counters = {
      total: 1, pages: 1, processed: 0, succeeded: 0, pending: 0, ignored: 0,
      skipped: 0, filtered: 0, keptLocal: 0, failed: 0, ackBlockedCount: 0, ackBlockedReasons: new Set<string>(),
    };
    const task = {
      id: 77,
      url: "https://v.douyin.com/abc/",
      resolved_url: "https://www.douyin.com/video/7777777777",
      status: "SUCCESS",
      title: "视频标题",
      note_content_version: 1,
      source_content_version: 2,
    };
    await plugin["processTasks"]([task as never], counters);
    expect(prepareTemplateValues).toHaveBeenCalledWith(
      expect.objectContaining({
        bindingScope: scope,
        taskId: 77,
        sourceUrl: "https://v.douyin.com/abc/",
        resolvedUrl: "https://www.douyin.com/video/7777777777",
        revision: "1:2",
        targetFolder: "Clip2MD",
      }),
      ["local_author"],
    );
    expect(taskSaved).toHaveBeenCalledWith(task, "Clip2MD/note.md");
    expect(counters.pending).toBe(1);
  });
  it("rejects stale binding, source and content version, and refuses unknown fields", async () => {
    const f = fixture();
    await f.host.start();
    const bridge = f.bridge(),
      context = (await bridge.listTasks())[0];
    for (const bad of [
      { ...context, sourceUrl: "https://other.test/" },
      { ...context, contentVersion: "changed" },
      { ...context, bindingScope: "a".repeat(64) },
    ])
      expect(
        (
          await bridge.applyMetadata({
            context: bad,
            properties: { author: "x" },
            previous: {},
          })
        ).status,
      ).toBe("stale");
    await expect(
      bridge.applyMetadata({
        context,
        properties: { apiKey: "bad" } as never,
        previous: {},
      }),
    ).rejects.toThrow();
    f.plugin.settings.apiKey = "new-account";
    expect(await bridge.resolveTask(42)).toBeNull();
    f.close();
  });
  it("follows moved notes and stops after unload", async () => {
    const f = fixture();
    await f.host.start();
    await f.bridge().listTasks();
    const body = f.files.get("Notes/a.md")!;
    f.files.delete("Notes/a.md");
    f.files.set("Moved/a.md", body);
    expect((await f.bridge().resolveTask(42))?.notePath).toBe("Moved/a.md");
    f.host.stop();
    expect(await f.bridge().resolveTask(42)).toBeNull();
    f.close();
  });
  it("does not treat an edited source URL as the same work", async () => {
    const f = fixture();
    await f.host.start();
    await f.bridge().listTasks();
    f.files.set(
      "Notes/a.md",
      f.files
        .get("Notes/a.md")!
        .replace("https://example.test/post", "https://example.test/other"),
    );
    expect(await f.bridge().resolveTask(42)).toBeNull();
    f.close();
  });
});

// A suppressed standalone instance must not replace the integrated runtime's API.
it("keeps website runtime state when a standalone plugin reports or unloads", async () => {
  vi.resetModules();
  vi.stubGlobal("CLIP2MD_CHANNEL", "website");
  try {
    const { CompanionHost: WebsiteHost } = await import("./companion-host");
    const f = fixture(WebsiteHost);
    await f.host.start();
    const integrated = { version: 1, deployment: "integrated", available: true, enabled: true, message: "ready" };
    f.bus.trigger(BRIDGE_EVENTS.state, integrated);
    expect(f.host.snapshot()).toBe(integrated);
    for (const state of [
      { version: 1, deployment: "companion", available: false, enabled: false, message: "suppressed" },
      { version: 1, available: false, message: "legacy unload" },
    ]) {
      f.bus.trigger(BRIDGE_EVENTS.state, state);
      expect(f.host.snapshot()).toBe(integrated);
    }
    const stopped = { ...integrated, available: false, enabled: false };
    f.bus.trigger(BRIDGE_EVENTS.state, stopped);
    expect(f.host.snapshot()).toBe(stopped);
    f.close();
  } finally {
    vi.unstubAllGlobals();
    vi.resetModules();
  }
});
