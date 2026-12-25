import { webcrypto } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { parseDocument } from 'yaml';
import { extractDouyinTitleHashtags, isDouyinTask, mergeTaskTags } from './douyin-title';
import { resolveNoteTitle } from './note-title';
import { sanitizeConfigForBackup } from './config-backup';
import BijiSyncPlugin from './main';
import {
    DEFAULT_DAILY_MERGE_FRONTMATTER_TEMPLATE,
    DEFAULT_SETTINGS,
    NEW_DEFAULT_FILENAME_TEMPLATE,
    NEW_DEFAULT_FRONTMATTER_TEMPLATE,
    type BijiSyncSettings,
} from './settings';
import { SyncService, type SyncTask } from './sync';

function makeSettings(overrides: Partial<BijiSyncSettings> = {}): BijiSyncSettings {
    return {
        ...DEFAULT_SETTINGS,
        apiKey: 'test-key',
        installationId: 'device-1',
        settingsSchemaVersion: 3,
        syncInterval: 60,
        syncOnStart: false,
        preventReimportAfterLocalRemoval: false,
        targetFolder: 'Clip2MD',
        filenameTemplate: NEW_DEFAULT_FILENAME_TEMPLATE,
        filenameDateFormat: 'yyyy-MM-dd',
        titleMode: 'website',
        customTitleTemplate: '',
        stripDouyinTitleHashtags: false,
        template: '{{content}}',
        frontmatterTemplate: NEW_DEFAULT_FRONTMATTER_TEMPLATE,
        dailyMergeFrontmatterTemplate: DEFAULT_DAILY_MERGE_FRONTMATTER_TEMPLATE,
        syncContentMode: 'full',
        syncContentOrder: 'note-first',
        imageMode: 'local',
        imageFolder: '',
        mergeMode: 'none',
        ...overrides,
    };
}

function makeTask(overrides: Partial<SyncTask> = {}): SyncTask {
    return {
        id: 88,
        url: 'https://www.douyin.com/video/7123456789012345678',
        resolved_url: null,
        status: 'SUCCESS',
        title: 'AI 工具提效分享 #AI工具 #效率神器 #douyin_tips',
        display_title: 'AI 工具提效分享 #AI工具 #效率神器 #douyin_tips',
        source_title: 'AI 工具提效分享 #AI工具 #效率神器 #douyin_tips',
        summary: '摘要',
        note_markdown_content: '智能笔记正文',
        source_markdown_content: '原文正文',
        note_content_version: 1,
        source_content_version: 1,
        source_date: '2026-12-20',
        duration_seconds: 90,
        content_type: 'video',
        content_source: 'douyin',
        asset_count: 0,
        asset_ready_count: 0,
        asset_pending_count: 0,
        asset_failed_count: 0,
        assets_updated_at: null,
        created_at: '2026-12-20T08:00:00Z',
        updated_at: '2026-12-20T08:00:00Z',
        source_description: null,
        tags: [{ id: 1, name: '效率', source: 'USER', upstream_type: 'manual' }],
        ...overrides,
    };
}

function parseFrontmatter(markdown: string): Record<string, unknown> {
    const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown);
    expect(match).not.toBeNull();
    return parseDocument(match![1]).toJS() as Record<string, unknown>;
}

beforeEach(() => {
    Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
});

describe('douyin title hashtag extraction and YAML integration', () => {
    it('detects Douyin tasks by content_source, url, or resolved_url without false positives', () => {
        expect(isDouyinTask({ content_source: 'douyin' })).toBe(true);
        expect(isDouyinTask({ content_source: '抖音' })).toBe(true);
        expect(isDouyinTask({ content_source: 'web', url: 'https://v.douyin.com/short/' })).toBe(true);
        expect(isDouyinTask({ content_source: 'web', url: 'https://www.iesdouyin.com/share/video/123/' })).toBe(true);
        expect(isDouyinTask({ content_source: 'web', url: 'https://example.test/r', resolved_url: 'https://www.douyin.com/video/123' })).toBe(true);

        expect(isDouyinTask({ content_source: 'bilibili', url: 'https://www.bilibili.com/video/BV123' })).toBe(false);
        expect(isDouyinTask({ content_source: 'xiaohongshu', url: 'https://www.xiaohongshu.com/explore/abc' })).toBe(false);
        expect(isDouyinTask({ content_source: 'web', url: 'https://notdouyin.com/video/123' })).toBe(false);
        expect(isDouyinTask({ content_source: 'web', url: 'https://douyin.com.evil.com/video/123' })).toBe(false);
    });

    it('extracts CJK/alphanumeric/underscore/hyphen hashtags, skips pure numbers and URL anchors, and cleans separators', () => {
        expect(extractDouyinTitleHashtags('AI 工具提效分享 #AI工具 #效率神器 #douyin_tips #chat-gpt')).toEqual({
            cleanTitle: 'AI 工具提效分享',
            hashtags: ['AI工具', '效率神器', 'douyin_tips', 'chat-gpt'],
            changed: true,
            allHashtags: false,
        });

        expect(extractDouyinTitleHashtags('今天学会了！#AI工具#效率神器 #AI工具')).toEqual({
            cleanTitle: '今天学会了！',
            hashtags: ['AI工具', '效率神器'],
            changed: true,
            allHashtags: false,
        });

        expect(extractDouyinTitleHashtags('#开头话题 | 干货分享 — #尾部话题')).toEqual({
            cleanTitle: '干货分享',
            hashtags: ['开头话题', '尾部话题'],
            changed: true,
            allHashtags: false,
        });

        expect(extractDouyinTitleHashtags('第 #1 期 #2026 技巧 #AI工具')).toEqual({
            cleanTitle: '第 #1 期 #2026 技巧',
            hashtags: ['AI工具'],
            changed: true,
            allHashtags: false,
        });

        expect(extractDouyinTitleHashtags('参考 https://example.com/docs#section-1 和 C#教程 #效率')).toEqual({
            cleanTitle: '参考 https://example.com/docs#section-1 和 C#教程',
            hashtags: ['效率'],
            changed: true,
            allHashtags: false,
        });

        expect(extractDouyinTitleHashtags('参考 C# 教程 # 效率')).toEqual({
            cleanTitle: '参考 C# 教程',
            hashtags: ['效率'],
            changed: true,
            allHashtags: false,
        });

        expect(extractDouyinTitleHashtags('# 教育反思 # 励志演讲 # 正能量')).toEqual({
            cleanTitle: '教育反思 励志演讲 正能量',
            hashtags: ['教育反思', '励志演讲', '正能量'],
            changed: true,
            allHashtags: true,
        });
    });

    it('falls back to hash-free tag words when title contains only hashtags', () => {
        expect(extractDouyinTitleHashtags('#AI工具 #效率神器')).toEqual({
            cleanTitle: 'AI工具 效率神器',
            hashtags: ['AI工具', '效率神器'],
            changed: true,
            allHashtags: true,
        });
    });

    it('merges and deduplicates tags while preserving order and skipping invalid entries', () => {
        expect(mergeTaskTags(['效率', '#AI工具', '123'], ['#AI工具', '效率神器', '456', '  ', '效率'])).toEqual([
            '效率',
            'AI工具',
            '效率神器',
        ]);
    });

    it('is disabled by default and leaves Douyin titles and tags untouched', () => {
        const plugin = Object.create(BijiSyncPlugin.prototype) as BijiSyncPlugin;
        const normalized = plugin['normalizeSettings']({});
        expect(normalized.stripDouyinTitleHashtags).toBe(false);
        expect(sanitizeConfigForBackup({ stripDouyinTitleHashtags: true, apiKey: 'secret' })).toEqual({
            stripDouyinTitleHashtags: true,
        });

        const settings = makeSettings({ stripDouyinTitleHashtags: false });
        const task = makeTask();
        const service = new SyncService(settings);
        const rendered = service.previewTask(task);
        const fm = parseFrontmatter(rendered);
        expect(fm.title).toBe('AI 工具提效分享 #AI工具 #效率神器 #douyin_tips');
        expect(fm.tags).toEqual(['效率']);
        expect(fm).not.toHaveProperty('source_title');
        expect(resolveNoteTitle(settings, task, 'douyin', '2026-12-20')).toBe('AI 工具提效分享 #AI工具 #效率神器 #douyin_tips');
    });

    it('strips Douyin hashtags from title and filename, merges into YAML tags, preserves source_title, and leaves non-Douyin tasks untouched', () => {
        const settings = makeSettings({ stripDouyinTitleHashtags: true });
        const service = new SyncService(settings);
        const douyinTask = makeTask({
            display_title: '工具评测: "AI" #AI工具 #效率神器 #123',
            title: '工具评测: "AI" #AI工具 #效率神器 #123',
            source_title: '工具评测: "AI" #AI工具 #效率神器 #123',
            tags: [{ id: 1, name: '效率神器', source: 'AI', upstream_type: 'topic' }, { id: 2, name: '笔记', source: 'USER', upstream_type: 'manual' }],
        });

        const rendered = service.previewTask(douyinTask);
        const fm = parseFrontmatter(rendered);
        expect(fm.title).toBe('工具评测: "AI" #123');
        expect(fm.tags).toEqual(['效率神器', '笔记', 'AI工具']);
        expect(fm.source_title).toBe('工具评测: "AI" #AI工具 #效率神器 #123');

        const filename = service['generateFilename'](douyinTask);
        expect(filename).toBe('2026-12-20-工具评测_ _AI_ 123.md');

        // {{source_title}} in body template remains untouched raw original title
        const bodyRendered = service['renderBodyTemplate']('{{note_title}} | {{source_title}} | {{tags}}', douyinTask);
        expect(bodyRendered).toBe('工具评测: "AI" #123 | 工具评测: "AI" #AI工具 #效率神器 #123 | 效率神器, 笔记, AI工具');

        // Does NOT duplicate source_title when template already binds {{source_title}}
        const templateWithSourceTitle = new SyncService(makeSettings({
            stripDouyinTitleHashtags: true,
            frontmatterTemplate: '---\ntitle: "{{note_title}}"\nsource_title: "{{source_title}}"\ntags: {{tags}}\n---',
        }));
        const renderedWithExplicit = templateWithSourceTitle.previewTask(douyinTask);
        expect(renderedWithExplicit.match(/^source_title:/gm)).toHaveLength(1);
        expect(parseFrontmatter(renderedWithExplicit).source_title).toBe('工具评测: "AI" #AI工具 #效率神器 #123');

        // All-hashtag title without distinct AI title falls back to hash-free words, merges tags, and preserves source_title
        const onlyTagsTask = makeTask({
            display_title: '#教育反思 #励志演讲 #正能量',
            title: '#教育反思 #励志演讲 #正能量',
            source_title: '#教育反思 #励志演讲 #正能量',
            tags: [],
        });
        const onlyTagsFm = parseFrontmatter(service.previewTask(onlyTagsTask));
        expect(onlyTagsFm.title).toBe('教育反思 励志演讲 正能量');
        expect(onlyTagsFm.tags).toEqual(['教育反思', '励志演讲', '正能量']);
        expect(onlyTagsFm.source_title).toBe('#教育反思 #励志演讲 #正能量');
        expect(service['generateFilename'](onlyTagsTask)).toBe('2026-12-20-教育反思 励志演讲 正能量.md');

        // All-hashtag title with a distinct AI task title prefers AI title under website mode, but respects source mode
        const allTagWithAiTask = makeTask({
            display_title: '# 教育反思 # 励志演讲 # 正能量',
            title: '恭禧演讲：真正的教育反思',
            source_title: '# 教育反思 # 励志演讲 # 正能量',
            tags: [],
        });
        const aiFallbackFm = parseFrontmatter(service.previewTask(allTagWithAiTask));
        expect(aiFallbackFm.title).toBe('恭禧演讲：真正的教育反思');
        expect(aiFallbackFm.tags).toEqual(['教育反思', '励志演讲', '正能量']);
        expect(aiFallbackFm.source_title).toBe('# 教育反思 # 励志演讲 # 正能量');

        const sourceModeService = new SyncService(makeSettings({ stripDouyinTitleHashtags: true, titleMode: 'source' }));
        const sourceModeFm = parseFrontmatter(sourceModeService.previewTask(allTagWithAiTask));
        expect(sourceModeFm.title).toBe('教育反思 励志演讲 正能量');
        expect(sourceModeFm.source_title).toBe('# 教育反思 # 励志演讲 # 正能量');

        // Even when stripDouyinTitleHashtags is OFF, generated filenames still strip Obsidian link-breaking # ^ [ ] |
        const defaultOffService = new SyncService(makeSettings({ stripDouyinTitleHashtags: false }));
        expect(defaultOffService['generateFilename'](onlyTagsTask)).toBe('2026-12-20-教育反思 励志演讲 正能量.md');
        expect(defaultOffService['generateFilename'](allTagWithAiTask)).toBe('2026-12-20-教育反思 励志演讲 正能量.md');

        // Non-Douyin task is completely untouched even when enabled
        const xhsTask = makeTask({
            content_source: 'xiaohongshu',
            url: 'https://www.xiaohongshu.com/explore/65a1b2c3d4e5f60718293a4b',
            display_title: '小红书笔记 #好物推荐 #日常',
            title: '小红书笔记 #好物推荐 #日常',
            source_title: '小红书笔记 #好物推荐 #日常',
            tags: [{ id: 1, name: '种草', source: 'USER', upstream_type: 'manual' }],
        });
        const xhsFm = parseFrontmatter(service.previewTask(xhsTask));
        expect(xhsFm.title).toBe('小红书笔记 #好物推荐 #日常');
        expect(xhsFm.tags).toEqual(['种草']);
        expect(xhsFm).not.toHaveProperty('source_title');
    });

    it('keeps computeCloudVersionKey stable when disabled and changes it when enabled', async () => {
        const task = makeTask();
        const offService = new SyncService(makeSettings({ stripDouyinTitleHashtags: false }));
        const unsetService = new SyncService(makeSettings({ stripDouyinTitleHashtags: undefined }));
        const onService = new SyncService(makeSettings({ stripDouyinTitleHashtags: true }));

        const offKey = await offService.computeCloudVersionKey(task, 'single', '{{content}}');
        const unsetKey = await unsetService.computeCloudVersionKey(task, 'single', '{{content}}');
        const onKey = await onService.computeCloudVersionKey(task, 'single', '{{content}}');

        expect(offKey).toBe(unsetKey);
        expect(onKey).not.toBe(offKey);
    });

});
