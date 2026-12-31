import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import BijiSyncPlugin from './main';
import { sanitizeConfigForBackup } from './config-backup';
import {
    getLocalSyncFilterSkipReason,
    localFilterSignature,
    resolveTaskTagNames,
    sanitizeObsidianTagName,
} from './local-sync-filter';
import {
    NEW_DEFAULT_FILENAME_TEMPLATE,
    NEW_DEFAULT_FRONTMATTER_TEMPLATE,
    type BijiSyncSettings,
} from './settings';
import { SyncService, type SyncTask } from './sync';

function makeSettings(overrides: Partial<BijiSyncSettings> = {}): BijiSyncSettings {
    const plugin = Object.create(BijiSyncPlugin.prototype) as BijiSyncPlugin;
    return {
        ...plugin['normalizeSettings']({}),
        apiKey: 'test-key',
        installationId: 'inst-1',
        syncInterval: 60,
        syncOnStart: false,
        preventReimportAfterLocalRemoval: false,
        targetFolder: 'Clip2MD',
        filenameTemplate: NEW_DEFAULT_FILENAME_TEMPLATE,
        filenameDateFormat: 'yyyy-MM-dd',
        titleMode: 'website',
        customTitleTemplate: '',
        stripDouyinTitleHashtags: false,
        sanitizeObsidianTags: false,
        aiTagSyncMode: 'all',
        aiTagPrefix: '',
        template: '{{content}}',
        frontmatterTemplate: NEW_DEFAULT_FRONTMATTER_TEMPLATE,
        dailyMergeFrontmatterTemplate: '',
        syncContentMode: 'full',
        syncContentOrder: 'note-first',
        imageMode: 'disabled',
        imageFolder: '',
        mergeMode: 'none',
        ...overrides,
    };
}

function makeTask(overrides: Partial<SyncTask> = {}): SyncTask {
    return {
        id: 501,
        url: 'https://mp.weixin.qq.com/s/demo',
        title: 'Obsidian 多级标签实践',
        display_title: 'Obsidian 多级标签实践',
        source_title: 'Obsidian 多级标签实践',
        source_date: '2026-12-30',
        note_markdown_content: '智能笔记正文',
        source_markdown_content: '原文正文',
        content_type: 'article',
        content_source: 'wechat',
        asset_count: 0,
        asset_ready_count: 0,
        asset_pending_count: 0,
        asset_failed_count: 0,
        assets_updated_at: null,
        created_at: '2026-12-30T10:00:00Z',
        updated_at: '2026-12-30T10:00:00Z',
        tags: [
            { id: 1, name: '  #AI / Claude Code / ', source: 'USER', upstream_type: 'manual' },
            { id: 2, name: 'Prompt Engineering', source: 'AI', upstream_type: 'topic' },
            { id: 3, name: '2026', source: 'AI', upstream_type: 'topic' },
            { id: 4, name: '编程/C#', source: 'USER', upstream_type: 'manual' },
            { id: 5, name: 'C++', source: 'USER', upstream_type: 'manual' },
        ],
        ...overrides,
    };
}

function parseFrontmatter(markdown: string): Record<string, unknown> {
    const yamlBlock = markdown.split('---')[1] || '';
    return (parse(yamlBlock) as Record<string, unknown>) || {};
}

describe('Obsidian tag sanitization & AI tag sync modes', () => {
    it('sanitizes leading hashes, spaces, redundant slashes, and pure numbers while preserving C#, C++, .NET, and AI/2026', () => {
        expect(sanitizeObsidianTagName('  #AI / Claude Code / ')).toBe('AI/Claude_Code');
        expect(sanitizeObsidianTagName('＃读书//历史　笔记/')).toBe('读书/历史_笔记');
        expect(sanitizeObsidianTagName('2026')).toBe('');
        expect(sanitizeObsidianTagName('#2026')).toBe('');
        expect(sanitizeObsidianTagName('AI/2026')).toBe('AI/2026');
        expect(sanitizeObsidianTagName('#C#')).toBe('C#');
        expect(sanitizeObsidianTagName('编程语言/#C#')).toBe('编程语言/C#');
        expect(sanitizeObsidianTagName('C++')).toBe('C++');
        expect(sanitizeObsidianTagName('.NET')).toBe('.NET');
        expect(sanitizeObsidianTagName('###///')).toBe('');
    });

    it('preserves byte-identical cloudVersionKey and raw tag behavior when new settings are at upgrade defaults', async () => {
        const plugin = Object.create(BijiSyncPlugin.prototype) as BijiSyncPlugin;
        const normalized = plugin['normalizeSettings']({});
        expect(normalized.sanitizeObsidianTags).toBe(false);
        expect(normalized.aiTagSyncMode).toBe('all');
        expect(normalized.aiTagPrefix).toBe('');

        expect(plugin.isConfigCorrupted({ sanitizeObsidianTags: 'yes' })).toBe(true);
        expect(plugin.isConfigCorrupted({ aiTagSyncMode: 'invalid' })).toBe(true);
        expect(plugin.isConfigCorrupted({ aiTagPrefix: 42 })).toBe(true);

        expect(sanitizeConfigForBackup({
            apiKey: 'secret',
            sanitizeObsidianTags: true,
            aiTagSyncMode: 'prefix',
            aiTagPrefix: 'AI推荐',
        })).toEqual({
            sanitizeObsidianTags: true,
            aiTagSyncMode: 'prefix',
            aiTagPrefix: 'AI推荐',
        });

        const task = makeTask();
        const legacyService = new SyncService(makeSettings());
        const explicitDefaultService = new SyncService(makeSettings({
            sanitizeObsidianTags: false,
            aiTagSyncMode: 'all',
            aiTagPrefix: 'IgnoredWhenAll',
        }));
        const keyA = await legacyService['computeCloudVersionKey'](task, 'single', '{{content}}');
        const keyB = await explicitDefaultService['computeCloudVersionKey'](task, 'single', '{{content}}');
        expect(keyA).toBe(keyB);

        const fm = parseFrontmatter(legacyService.renderTemplatePreview('{{content}}'));
        expect(fm.tags).toEqual(['示例', '知识管理']);
    });

    it('formats frontmatter tags and supports user-only and prefix AI tag policies', () => {
        const task = makeTask();

        // 1. sanitizeObsidianTags = true, aiTagSyncMode = 'all'
        const sanitizedAll = new SyncService(makeSettings({ sanitizeObsidianTags: true }));
        const fmAll = parseFrontmatter(sanitizedAll['generateFrontmatter'](task, task.title!));
        expect(fmAll.tags).toEqual(['AI/Claude_Code', 'Prompt_Engineering', '编程/C#', 'C++']);

        // 2. aiTagSyncMode = 'user-only'
        const userOnly = new SyncService(makeSettings({
            sanitizeObsidianTags: true,
            aiTagSyncMode: 'user-only',
        }));
        const fmUser = parseFrontmatter(userOnly['generateFrontmatter'](task, task.title!));
        expect(fmUser.tags).toEqual(['AI/Claude_Code', '编程/C#', 'C++']);

        // 3. aiTagSyncMode = 'prefix' with custom prefix & duplicate avoidance
        const taskWithPrefixedAi = makeTask({
            tags: [
                { id: 1, name: 'AI/Codex', source: 'USER', upstream_type: 'manual' },
                { id: 2, name: 'codex', source: 'AI', upstream_type: 'topic' },
                { id: 3, name: 'AI/RAG', source: 'AI', upstream_type: 'topic' },
                { id: 4, name: 'Prompt Engineering', source: 'AI', upstream_type: 'topic' },
            ],
        });
        const prefixed = new SyncService(makeSettings({
            sanitizeObsidianTags: true,
            aiTagSyncMode: 'prefix',
            aiTagPrefix: '  #AI/  ',
        }));
        const fmPrefixed = parseFrontmatter(prefixed['generateFrontmatter'](taskWithPrefixedAi, taskWithPrefixedAi.title!));
        // 'codex' -> 'AI/codex' deduplicates case-insensitively against USER 'AI/Codex'; 'AI/RAG' is not double-prefixed
        expect(fmPrefixed.tags).toEqual(['AI/Codex', 'AI/RAG', 'AI/Prompt_Engineering']);
    });

    it('aligns local sync tag filters and filter signatures with active sanitization and AI tag modes', () => {
        const task: Pick<SyncTask, 'is_starred' | 'tags'> = {
            is_starred: false,
            tags: [
                { id: 1, name: 'AI/Claude Code', source: 'USER', upstream_type: 'manual' },
                { id: 2, name: '商业分析', source: 'AI', upstream_type: 'topic' },
            ],
        };

        // Matching works whether filter uses spaces or underscores when sanitizeObsidianTags is enabled
        expect(getLocalSyncFilterSkipReason(task, {
            localFilterIncludeTags: 'AI/Claude_Code',
            sanitizeObsidianTags: true,
        })).toBeNull();
        expect(getLocalSyncFilterSkipReason(task, {
            localFilterIncludeTags: 'AI/Claude Code',
            sanitizeObsidianTags: true,
        })).toBeNull();

        // When AI tags are ignored ('user-only'), an AI-only tag does not satisfy include filter
        expect(getLocalSyncFilterSkipReason(task, {
            localFilterIncludeTags: '商业分析',
            aiTagSyncMode: 'all',
        })).toBeNull();
        expect(getLocalSyncFilterSkipReason(task, {
            localFilterIncludeTags: '商业分析',
            aiTagSyncMode: 'user-only',
        })).toContain('未命中包含过滤规则');

        // Default signature remains backward-compatible 3-tuple when defaults are used
        const defaultSig = localFilterSignature({
            localFilterOnlyStarred: false,
            localFilterIncludeTags: 'AI',
            localFilterExcludeTags: '',
        });
        expect(defaultSig).toBe(JSON.stringify([false, ['ai'], []]));

        // Enabling non-default policy with active tag filters updates signature to trigger rescan
        const policySig = localFilterSignature({
            localFilterOnlyStarred: false,
            localFilterIncludeTags: 'AI',
            localFilterExcludeTags: '',
            aiTagSyncMode: 'user-only',
        });
        expect(policySig).not.toBe(defaultSig);

        expect(resolveTaskTagNames(task.tags, {
            sanitizeObsidianTags: true,
            aiTagSyncMode: 'prefix',
            aiTagPrefix: 'AI推荐',
        })).toEqual(['AI/Claude_Code', 'AI推荐/商业分析']);
    });
});
