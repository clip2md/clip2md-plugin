import { parse } from 'yaml';
import { webcrypto } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TFile, TFolder } from 'obsidian';
import { isInvalidApiKeyError, SyncRequestError, SyncService, validateFrontmatterTemplate, validateMarkdownBodyTemplate, validateRenderedFrontmatter, type SyncTask } from './sync';
import { DEFAULT_DAILY_MERGE_FRONTMATTER_TEMPLATE, DEFAULT_FRONTMATTER_TEMPLATE, NEW_DEFAULT_FRONTMATTER_TEMPLATE, NEW_DEFAULT_FILENAME_TEMPLATE, type BijiSyncSettings } from './settings';
import { buildSyncAck } from './sync-ack';
import { verifySavedSyncProof } from './saved-sync-proof';
import { applySourceProperties } from './property-template';

const requestUrlMock = vi.hoisted(() => vi.fn());
vi.mock('obsidian', () => {
    class Stub {}
    return {
        requestUrl: requestUrlMock,
        App: Stub,
        FuzzySuggestModal: Stub,
        Modal: Stub,
        Notice: Stub,
        PluginSettingTab: Stub,
        Setting: Stub,
        SettingPage: Stub,
        TAbstractFile: Stub,
        TFile: Stub,
        TFolder: Stub,
    };
});

const makeSettings = (overrides: Partial<BijiSyncSettings> = {}): BijiSyncSettings => ({
    apiKey: 'clip2md_test',
    installationId: 'test',
    settingsSchemaVersion: 4,
    syncInterval: 60,
    syncOnStart: true,
    preventReimportAfterLocalRemoval: false,
    targetFolder: 'Clippings',
    filenameTemplate: '{{created_date}}-{{title}}',
    filenameDateFormat: 'yyyy-MM-dd',
    template: '{{content}}',
    frontmatterTemplate: DEFAULT_FRONTMATTER_TEMPLATE,
    dailyMergeFrontmatterTemplate: DEFAULT_DAILY_MERGE_FRONTMATTER_TEMPLATE,
    syncContentMode: 'full',
    imageMode: 'local',
    imageFolder: '',
    mergeMode: 'none',
    ...overrides,
});

const makeTask = (overrides: Partial<SyncTask> = {}): SyncTask => ({
    id: 101,
    url: 'https://example.com/post',
    status: 'SUCCESS',
    title: 'Test Title',
    summary: 'summary',
    note_markdown_content: '## Note\n\nhello',
    source_markdown_content: '# Source\n\nworld',
    note_content_version: 1,
    source_content_version: 1,
    source_date: '2026-08-07T10:00:00Z',
    duration_seconds: 300,
    content_type: 'article',
    content_source: 'wechat',
    asset_count: 0,
    asset_ready_count: 0,
    asset_pending_count: 0,
    asset_failed_count: 0,
    assets_updated_at: null,
    created_at: '2026-08-08T09:00:00Z',
    updated_at: '2026-08-08T09:00:00Z',
    source_title: 'Source title',
    source_description: 'Source description',
    tags: [],
    ...overrides,
});

const pngBytes = () => new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]).buffer;

class FakeVault {
    private files = new Map<string, string | ArrayBuffer>();
    private folders = new Set<string>();

    private file(path: string): TFile {
        return Object.assign(new TFile(), { path });
    }

    private folder(path: string): TFolder {
        return Object.assign(new TFolder(), { path });
    }

    getAbstractFileByPath(path: string) {
        if (this.folders.has(path)) return this.folder(path);
        return this.files.has(path) ? this.file(path) : null;
    }

    getFileByPath(path: string) {
        return this.files.has(path) ? this.file(path) : null;
    }

    getMarkdownFiles() {
        return [...this.files.keys()]
            .filter(path => !this.folders.has(path) && path.endsWith('.md'))
            .map(path => this.file(path));
    }

    async createFolder(path: string) {
        this.folders.add(path);
        this.files.set(path, '');
    }

    async create(path: string, content: string) {
        this.files.set(path, content);
    }

    async createBinary(path: string, bytes: ArrayBuffer) {
        this.files.set(path, bytes);
    }

    async modifyBinary(file: TFile, bytes: ArrayBuffer) {
        this.files.set(file.path, bytes);
    }

    async read(file: TFile) {
        return String(this.files.get(file.path) || '');
    }

    async readBinary(file: TFile): Promise<ArrayBuffer> {
        const bytes = this.files.get(file.path);
        if (!(bytes instanceof ArrayBuffer)) throw new Error('not a binary file');
        return bytes;
    }

    async process(file: TFile, updater: (content: string) => string) {
        this.files.set(file.path, updater(await this.read(file)));
    }

    async modify(file: TFile, content: string) {
        this.files.set(file.path, content);
    }

    async rename(file: TFile, nextPath: string) {
        const value = this.files.get(file.path);
        this.files.delete(file.path);
        this.files.set(nextPath, value || '');
    }

    remove(path: string) { this.files.delete(path); }

    content(path: string) {
        return this.files.get(path);
    }

    paths() {
        return [...this.files.keys()];
    }
}

describe('SyncService', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
        requestUrlMock.mockReset();
        vi.stubGlobal('crypto', webcrypto);
    });

    const scopedTask = (mode: 'full' | 'note' | 'source', overrides: Partial<SyncTask> = {}): SyncTask => makeTask({
        ack_token: 'v2-token', ack_scope: { version: 2, content_mode: mode, required_assets: [] }, ...overrides,
    });
    it.each(['note-first', 'source-first'] as const)('renders %s consistently in cloud and daily blocks', async order => {
        const settings = makeSettings({ syncContentOrder: order, imageMode: 'disabled', mergeMode: 'daily' });
        const service = new SyncService(settings);
        const task = makeTask({ note_markdown_content: 'unique-ai-body', source_markdown_content: 'unique-source-body' });
        const preview = service.previewTask(task);
        const first = order === 'note-first' ? 'unique-ai-body' : 'unique-source-body';
        const second = order === 'note-first' ? 'unique-source-body' : 'unique-ai-body';
        expect(preview.indexOf(first)).toBeLessThan(preview.indexOf(second));
        expect(preview).toContain(order === 'note-first' ? '# 原文' : '# 智能笔记');
        const vault = new FakeVault();
        const saved = await service.renderToVault(vault as never, task, 'Clippings', '{{content}}');
        expect(saved.filepath).not.toBeNull();
        const body = String(vault.content(saved.filepath!));
        expect(body.indexOf(first)).toBeLessThan(body.indexOf(second));
        const original = body;
        service.updateSettings({ ...settings, syncContentOrder: order === 'note-first' ? 'source-first' : 'note-first' });
        // A new daily block follows the new order, without reordering the old one.
        const next = await service.renderToVault(vault as never, makeTask({ id: 102, note_markdown_content: 'second-ai', source_markdown_content: 'second-source' }), 'Clippings', '{{content}}');
        const updated = String(vault.content(next.filepath!));
        const priorBlock = original.match(/<!-- clip2md-task-start:101 -->[\s\S]*?<!-- clip2md-task-end:101 -->/);
        expect(priorBlock).not.toBeNull();
        expect(updated).toContain(priorBlock![0]);
        expect(updated.indexOf(order === 'note-first' ? 'second-source' : 'second-ai')).toBeLessThan(updated.indexOf(order === 'note-first' ? 'second-ai' : 'second-source'));
    });
    it('preserves explicit templates and omits empty sections regardless of order', () => {
        const service = new SyncService(makeSettings({ syncContentOrder: 'source-first' }));
        expect(service.previewTask(makeTask())).toContain('# Source');
        const render = (task: SyncTask, template = '{{content}}') => service['renderBodyTemplate'](template, task);
        expect(render(makeTask({ note_markdown_content: 'ai', source_markdown_content: 'source' }), '{{note_content}}|{{source_content}}')).toBe('ai|source');
        expect(render(makeTask({ note_markdown_content: ' ', source_markdown_content: 'source' }))).toBe('source');
        expect(render(makeTask({ note_markdown_content: 'ai', source_markdown_content: null }))).toBe('ai');
        expect(render(makeTask({ note_markdown_content: null, source_markdown_content: null }))).toBe('');
        service.updateSettings(makeSettings({ syncContentOrder: 'source-first', syncContentMode: 'note' }));
        expect(render(makeTask({ note_markdown_content: 'ai', source_markdown_content: 'source' }))).toBe('ai');
        service.updateSettings(makeSettings({ syncContentOrder: 'source-first', syncContentMode: 'source' }));
        expect(render(makeTask({ note_markdown_content: 'ai', source_markdown_content: 'source' }))).toBe('source');
    });
    it('protects cloud text in receipts while allowing editable template source properties',async()=>{
        const settings=makeSettings({frontmatterTemplate:'---\ntitle: "{{title}}"\n作者: {{local_author}}\n点赞数: {{local_likes}}\n---'});
        const service=new SyncService(settings),vault=new FakeVault(),task=scopedTask('full',{local_values:{local_author:'原作者',local_likes:0}});
        const result=await service.renderToVault(vault as never,task,'Clippings','{{content}}');
        expect(result.savedProof?.localPropertyKeys).toEqual(['作者','点赞数']);
        const before=String(vault.content(result.filepath!));
        const edited=applySourceProperties(before,settings.frontmatterTemplate,{author:'新作者',likes:2},{author:'原作者',likes:0}).content;
        await vault.modify(vault.getFileByPath(result.filepath!)!,edited);
        expect(await verifySavedSyncProof(vault as never,task.id,result.savedProof!)).toBe(true);
        const reformatted=edited.replace('title: "Test Title"','title: Test Title');
        await vault.modify(vault.getFileByPath(result.filepath!)!,reformatted);
        expect(await verifySavedSyncProof(vault as never,task.id,result.savedProof!)).toBe(true);
        await vault.modify(vault.getFileByPath(result.filepath!)!,edited.replace('hello','被改写的云端正文'));
        expect(await verifySavedSyncProof(vault as never,task.id,result.savedProof!)).toBe(false);
    });

    it.each(['full', 'note', 'source'] as const)('verifies and acknowledges actual selected text in %s mode', async mode => {
        const settings = makeSettings({ syncContentMode: mode });
        const vault = new FakeVault();
        const task = scopedTask(mode, { asset_count: 3, asset_failed_count: 2, asset_pending_count: 1 });
        const result = await new SyncService(settings).renderToVault(vault as never, task, 'Clippings', '{{content}}');
        expect(result).toMatchObject({ selectedContentWritten: true, verifiedAssetIds: [], imageErrors: [] });
        expect(buildSyncAck(task, result, settings, true)).toMatchObject({ scopeVersion: 2, contentMode: mode, imagesProcessed: 0 });
        if (mode !== 'full') expect(buildSyncAck(task, result, settings)).toBeNull();
        expect(await verifySavedSyncProof(vault as never, task.id, result.savedProof!)).toBe(true);
        const content = String(vault.content(result.filepath!));
        expect(content.includes('## Note')).toBe(mode !== 'source');
        expect(content.includes('# Source')).toBe(mode !== 'note');
    });

    it.each(['full', 'note', 'source'] as const)('withholds a receipt for omitted selected text in %s mode', async mode => {
        const settings = makeSettings({ syncContentMode: mode });
        const task = scopedTask(mode);
        const result = await new SyncService(settings).renderToVault(new FakeVault() as never, task, 'Clippings', '{{title}}');
        expect(result.selectedContentWritten).toBe(false);
        expect(buildSyncAck(task, result, settings, true)).toBeNull();
    });

    it('accepts an explicit source template and rejects an empty selected source', async () => {
        const settings = makeSettings({ syncContentMode: 'source', template: '{{source_content}}' });
        const service = new SyncService(settings);
        const task = scopedTask('source');
        const result = await service.renderToVault(new FakeVault() as never, task, 'Clippings', settings.template);
        expect(buildSyncAck(task, result, settings, true)).not.toBeNull();
        const empty = scopedTask('source', { source_markdown_content: '' });
        const emptyResult = await service.renderToVault(new FakeVault() as never, empty, 'Clippings', settings.template);
        expect(buildSyncAck(empty, emptyResult, settings, true)).toBeNull();
    });

    it('preserves explicitly requested unselected text in a custom template without treating it as the selected body', async () => {
        const settings = makeSettings({ syncContentMode: 'source', template: '{{note_content}}' });
        const task = scopedTask('source');
        const vault = new FakeVault();
        const result = await new SyncService(settings).renderToVault(vault as never, task, 'Clippings', settings.template);
        expect(String(vault.content(result.filepath!))).toContain(task.note_markdown_content);
        expect(result.selectedContentWritten).toBe(false);
        expect(buildSyncAck(task, result, settings, true)).toBeNull();
    });

    it('keeps image references correct when an existing daily note lives in a different folder', async () => {
        const settings = makeSettings({ syncContentMode: 'source', mergeMode: 'daily', imageFolder: '附件 图片' });
        const url = '/api/v1/assets/7';
        const task = scopedTask('source', { source_markdown_content: `source ![a](${url})`,
            ack_scope: { version: 2, content_mode: 'source', required_assets: [{ id: 7, url, status: 'READY' }] } });
        const vault = new FakeVault();
        const service = new SyncService(settings);
        requestUrlMock.mockResolvedValue({ status: 200, headers: { 'content-type': 'image/png' }, arrayBuffer: pngBytes() });
        const first = await service.renderToVault(vault as never, task, 'Clippings', '{{content}}');
        await vault.rename(vault.getFileByPath(first.filepath!)!, 'Other/Nested/daily.md');
        service.loadTaskFileMap({ [task.id]: 'Other/Nested/daily.md' });
        const result = await service.renderToVault(vault as never, task, 'Clippings', '{{content}}');
        expect(result.filepath).toBe('Other/Nested/daily.md');
        expect(result.imageErrors).toEqual([]);
        expect(String(vault.content(result.filepath!))).toContain('../../');
        expect(buildSyncAck(task, result, settings, true)).not.toBeNull();
    });

    it.each(['附件 图片', '/', 'Clippings/中文 附件'] as const)('verifies images in custom folder %s and ignores unselected remote images', async imageFolder => {
        const settings = makeSettings({ syncContentMode: 'source', imageFolder });
        const assetUrl = '/api/v1/assets/7?signature=fresh';
        const task = scopedTask('source', {
            source_markdown_content: `source ![one](${assetUrl}) ![two](${assetUrl})`,
            note_markdown_content: 'note ![external](https://other.test/unselected.png)',
            asset_count: 5, asset_failed_count: 4,
            ack_scope: { version: 2, content_mode: 'source', required_assets: [{ id: 7, url: assetUrl, status: 'READY' }] },
        });
        requestUrlMock.mockResolvedValue({ status: 200, headers: { 'content-type': 'image/png' }, arrayBuffer: pngBytes() });
        const vault = new FakeVault();
        const service = new SyncService(settings);
        const result = await service.renderToVault(vault as never, task, 'Clippings', '{{content}}');
        expect(result.imageErrors).toEqual([]);
        expect(result.verifiedAssetIds).toEqual([7]);
        expect(requestUrlMock).toHaveBeenCalledOnce();
        expect(result.savedProof!.images).toHaveLength(2);
        expect(buildSyncAck(task, result, settings, true)).toMatchObject({ imagesProcessed: 1 });
        const modify = vi.spyOn(vault, 'modifyBinary');
        await service.renderToVault(vault as never, task, 'Clippings', '{{content}}');
        expect(modify).not.toHaveBeenCalled();
        vault.remove(result.savedProof!.images[0].path);
        expect(await verifySavedSyncProof(vault as never, task.id, result.savedProof!)).toBe(false);
    });

    it('withholds a receipt when the scoped manifest names an omitted failed asset', async () => {
        const settings = makeSettings({ syncContentMode: 'source' });
        const task = scopedTask('source', { ack_scope: { version: 2, content_mode: 'source', required_assets: [
            { id: 7, url: '/api/v1/assets/7', status: 'FAILED' },
        ] } });
        const result = await new SyncService(settings).renderToVault(new FakeVault() as never, task, 'Clippings', '{{content}}');
        expect(result.imageErrors?.join()).toContain('FAILED');
        expect(buildSyncAck(task, result, settings, true)).toBeNull();
    });

    it('retains a task when a text link still depends on a hosted attachment', async () => {
        const settings = makeSettings({ syncContentMode: 'source' });
        const task = scopedTask('source', { source_markdown_content: 'source [download](/api/v1/assets/7)' });
        const result = await new SyncService(settings).renderToVault(new FakeVault() as never, task, 'Clippings', '{{content}}');
        expect(result.imageErrors?.join()).toContain('托管素材引用');
        expect(buildSyncAck(task, result, settings, true)).toBeNull();
    });

    it.each(['<img src="https://other.test/a.png">', '![a][image]\n\n[image]: https://other.test/a.png',
        '![image]', '![a](https://other.test/a.png)', '![a](./missing.png)'])('retains a task with unverified image syntax: %s', async image => {
        const settings = makeSettings({ syncContentMode: 'source' });
        const task = scopedTask('source', { source_markdown_content: `source ${image}` });
        const result = await new SyncService(settings).renderToVault(new FakeVault() as never, task, 'Clippings', '{{content}}');
        expect(result.imageErrors?.length).toBeGreaterThan(0);
        expect(buildSyncAck(task, result, settings, true)).toBeNull();
    });

    it('verifies an existing relative attachment with Chinese, spaces and angle brackets', async () => {
        const settings = makeSettings({ syncContentMode: 'source' });
        const task = scopedTask('source', { source_markdown_content: 'source ![a](<../附件 图片/图.png>)' });
        const vault = new FakeVault();
        await vault.createBinary('附件 图片/图.png', pngBytes());
        const result = await new SyncService(settings).renderToVault(vault as never, task, 'Clippings', '{{content}}');
        expect(result.imageErrors).toEqual([]);
        expect(result.savedProof?.images[0].path).toBe('附件 图片/图.png');
        expect(buildSyncAck(task, result, settings, true)).not.toBeNull();
        await vault.modify(vault.getFileByPath(result.filepath!)!, 'modified body');
        expect(await verifySavedSyncProof(vault as never, task.id, result.savedProof!)).toBe(false);
    });

    it('withholds receipts for disabled external images or failed downloads, with an actionable path', async () => {
        const disabled = makeSettings({ syncContentMode: 'source', imageMode: 'disabled' });
        const external = scopedTask('source', { source_markdown_content: 'source ![a](https://other.test/a.png)' });
        const result = await new SyncService(disabled).renderToVault(new FakeVault() as never, external, 'Clippings', '{{content}}');
        expect(buildSyncAck(external, result, disabled, true)).toBeNull();
        requestUrlMock.mockResolvedValue({ status: 503 });
        const settings = makeSettings({ syncContentMode: 'source', imageFolder: '附件' });
        const task = scopedTask('source', { source_markdown_content: 'source ![a](/api/v1/assets/7)',
            ack_scope: { version: 2, content_mode: 'source', required_assets: [{ id: 7, url: '/api/v1/assets/7', status: 'READY' }] } });
        const failed = await new SyncService(settings).renderToVault(new FakeVault() as never, task, 'Clippings', '{{content}}');
        expect(failed.imageErrors?.join()).toContain('附件/task-101');
        expect(failed.imageErrors?.join()).toContain('HTTP 503');
        expect(buildSyncAck(task, failed, settings, true)).toBeNull();
    });

    it.each(['full', 'note', 'source'] as const)('allows explicitly ignored images after verifying text and confirming deletion in %s mode', async mode => {
        const settings = makeSettings({ syncContentMode: mode, imageMode: 'disabled' });
        const task = scopedTask(mode, {
            note_markdown_content: 'note ![note](/api/v1/assets/7)',
            source_markdown_content: 'source ![source](https://other.test/a.png)',
            asset_count: 2, asset_failed_count: 2,
            ack_scope: { version: 2, content_mode: mode, image_mode: 'disabled', required_assets: [] },
        });
        const vault = new FakeVault();
        const result = await new SyncService(settings).renderToVault(vault as never, task, 'Clippings', '{{content}}');
        expect(result).toMatchObject({ selectedContentWritten: true, imagesOmitted: true, verifiedAssetIds: [], imageErrors: [] });
        expect(result.savedProof?.images).toEqual([]);
        expect(String(vault.content(result.filepath!))).not.toContain('![');
        expect(requestUrlMock).not.toHaveBeenCalled();
        expect(buildSyncAck(task, result, settings)).toBeNull();
        expect(buildSyncAck(task, result, settings, true)).toMatchObject({ imageMode: 'disabled', imagesProcessed: 0, imagesOmittedConfirmed: true });
        expect(buildSyncAck(task, result, { ...settings, imageMode: 'local' }, true)).toBeNull();
    });

    it.each(['![a](/api/v1/assets/7)', '<img src="/api/v1/assets/7">', '![a][img]\n\n[img]: /api/v1/assets/7', '![[a.png]]'])('omits image syntax without deleting other text: %s', async image => {
        const settings = makeSettings({ syncContentMode: 'source', imageMode: 'disabled' });
        const task = scopedTask('source', { source_markdown_content: `source ${image}\n\nafter`,
            ack_scope: { version: 2, content_mode: 'source', image_mode: 'disabled', required_assets: [] } });
        const vault = new FakeVault();
        const result = await new SyncService(settings).renderToVault(vault as never, task, 'Clippings', '{{content}}');
        const content = String(vault.content(result.filepath!));
        expect(content).toContain('source');
        expect(content).toContain('after');
        expect(content).not.toContain('/api/v1/assets/7');
        expect(content).not.toContain('![');
        expect(buildSyncAck(task, result, settings, true)).not.toBeNull();
    });

    it('keeps code examples and shared text-link definitions when images are omitted', async () => {
        const settings = makeSettings({ syncContentMode: 'source', imageMode: 'disabled' });
        const source = 'source `![example](./code.png)`\n\n```md\n![example](./fence.png)\n```\n\n![photo][shared] [download][shared]\n\n[shared]: https://example.test/image.png';
        const task = scopedTask('source', { source_markdown_content: source,
            ack_scope: { version: 2, content_mode: 'source', image_mode: 'disabled', required_assets: [] } });
        const vault = new FakeVault();
        const result = await new SyncService(settings).renderToVault(vault as never, task, 'Clippings', '{{content}}');
        const content = String(vault.content(result.filepath!));
        expect(content).toContain('`![example](./code.png)`');
        expect(content).toContain('![example](./fence.png)');
        expect(content).not.toContain('![photo]');
        expect(content).toContain('[download][shared]');
        expect(content).toContain('[shared]: https://example.test/image.png');
        expect(buildSyncAck(task, result, settings, true)).not.toBeNull();
    });

    it('retains an image-only selection even after the user has confirmed omission', async () => {
        const settings = makeSettings({ syncContentMode: 'source', imageMode: 'disabled' });
        const task = scopedTask('source', { source_markdown_content: '![a](/api/v1/assets/7)',
            ack_scope: { version: 2, content_mode: 'source', image_mode: 'disabled', required_assets: [] } });
        const result = await new SyncService(settings).renderToVault(new FakeVault() as never, task, 'Clippings', '{{content}}');
        expect(result.selectedContentWritten).toBe(false);
        expect(buildSyncAck(task, result, settings, true)).toBeNull();
    });

    it.each(['full', 'note', 'source'] as const)('keeps frontmatter at the top in %s mode', async mode => {
        const settings = makeSettings({ syncContentMode: mode, imageMode: 'disabled' });
        const service = new SyncService(settings);
        const vault = new FakeVault();
        const task = makeTask();
        const template = '# {{title}}\n\n{{content}}\n\n{{url}}';
        const result = await service.renderToVault(vault as never, task, 'Clippings', template);
        const markdown = String(vault.content(result.filepath!));
        expect(markdown).toMatch(/^---\ntitle: "Test Title"[\s\S]*?\n---\n\n<!-- biji-task-id:101 -->/);
        expect(markdown.match(/^---$/gm)).toHaveLength(2);
        expect(markdown).toContain('# Test Title');
        expect(markdown).toContain('https://example.com/post');
        expect(markdown.includes('## Note')).toBe(mode !== 'source');
        expect(markdown.includes('# Source')).toBe(mode !== 'note');
    });

    it('writes frontmatter and other fields when the body template omits content', async () => {
        const settings = makeSettings({ imageMode: 'disabled' });
        const service = new SyncService(settings);
        const vault = new FakeVault();
        const template = '# {{title}}\n{{url}}';
        const task = makeTask({ ack_token: 'signed-token' });
        const result = await service.renderToVault(vault as never, task, 'Clippings', template);
        const markdown = String(vault.content(result.filepath!));
        expect(markdown).toContain('task_id: 101\n---\n\n<!-- biji-task-id:101 -->');
        expect(markdown).toContain('# Test Title\nhttps://example.com/post');
        expect(markdown).not.toContain('## Note');
        expect(buildSyncAck(task, result, { ...settings, template })).toBeNull();
    });

    it('writes an HTML task marker when the properties template omits task_id', async () => {
        const settings = makeSettings({ imageMode: 'disabled', frontmatterTemplate: '---\ntitle: "{{title}}"\n---' });
        const service = new SyncService(settings);
        const vault = new FakeVault();
        const result = await service.renderToVault(vault as never, makeTask(), 'Clippings', '{{content}}');
        const markdown = String(vault.content(result.filepath!));
        expect(markdown).not.toContain('task_id:');
        expect(markdown).toContain('<!-- biji-task-id:101 -->');
    });

    it('keeps frontmatter when a full-mode task has only one content source', async () => {
        const service = new SyncService(makeSettings({ imageMode: 'disabled' }));
        const vault = new FakeVault();
        const result = await service.renderToVault(vault as never,
            makeTask({ note_markdown_content: null }), 'Clippings', '{{content}}');
        expect(String(vault.content(result.filepath!))).toMatch(/^---\ntitle: /);
        expect(String(vault.content(result.filepath!))).toContain('# Source');
    });

    it('uses the same composed output for preview and Vault writes', async () => {
        const settings = makeSettings({ imageMode: 'disabled' });
        const service = new SyncService(settings);
        const vault = new FakeVault();
        const preview = service.createPreviewTask();
        const result = await service.renderToVault(vault as never, preview, 'Clippings', settings.template);
        expect(vault.content(result.filepath!)).toBe(service.renderTemplatePreview(settings.template));
    });

    it('rejects a body frontmatter before creating a Vault file, but allows later separators', async () => {
        const service = new SyncService(makeSettings());
        const vault = new FakeVault();
        const yaml = '---\ntitle: duplicate\n---\n{{content}}';
        expect(service.validateTemplate(yaml)).toMatchObject({ valid: false });
        expect(validateMarkdownBodyTemplate('')).toMatchObject({ valid: false });
        expect(validateMarkdownBodyTemplate('正文\n---\n分隔')).toMatchObject({ valid: true });
        await expect(service.renderToVault(vault as never, makeTask(), 'Clippings', yaml))
            .rejects.toThrow('请将 YAML 移到前置元数据模板');
        expect(vault.paths()).toEqual([]);
    });

    it.each(['delete', 'rename', 'move'])('ignores a local %s before downloading images and keeps the decision after restart', async action => {
        const settings = makeSettings({ preventReimportAfterLocalRemoval: true });
        const service = new SyncService(settings);
        const vault = new FakeVault();
        const task = makeTask();
        const first = await service.renderToVault(vault as never, task, 'Clippings', '{{content}}');
        if (action === 'delete') vault.remove(first.filepath!);
        else await vault.rename(vault.getFileByPath(first.filepath!)!, `Personal/${action}.md`);
        service.markPending(task.id);
        const withImage = { ...task, note_markdown_content: '![image](https://media.clip2md.cn/assets/test.png)' };
        const result = await service.renderToVault(vault as never, withImage, 'Clippings', '{{content}}');
        expect(result.ignoredLocally).toBe(true);
        expect(vault.getFileByPath(first.filepath!)).toBeNull();
        expect(requestUrlMock).not.toHaveBeenCalled();
        expect(service.getPendingTaskIds()).toEqual([]);
        const restarted = new SyncService(settings);
        restarted.loadTaskFileMap({ ...service.getTaskFileMap() });
        restarted.loadIgnoredTaskIds(service.getIgnoredTaskIds());
        expect((await restarted.renderToVault(vault as never, task, 'Clippings', '{{content}}')).ignoredLocally).toBe(true);
        if (action !== 'delete') expect(vault.content(`Personal/${action}.md`)).toBeTruthy();
    });

    it('keeps normal updates and plugin-driven renames and accepts a new task with the same URL', async () => {
        const service = new SyncService(makeSettings({ preventReimportAfterLocalRemoval: true }));
        const vault = new FakeVault();
        const task = makeTask();
        const first = await service.renderToVault(vault as never, task, 'Clippings', '{{content}}');
        const updated = await service.renderToVault(vault as never, { ...task, title: 'Updated', note_markdown_content: 'new content' }, 'Clippings', '{{content}}');
        expect(updated.ignoredLocally).toBeUndefined();
        expect(vault.content(updated.filepath!)).toContain('new content');
        expect(vault.getFileByPath(first.filepath!)).toBeNull();
        vault.remove(updated.filepath!);
        await service.renderToVault(vault as never, task, 'Clippings', '{{content}}');
        const fresh = await service.renderToVault(vault as never, { ...task, id: 102 }, 'Clippings', '{{content}}');
        expect(fresh.filepath).toBeTruthy();
        expect(service.getIgnoredTaskIds()).toEqual([101]);
    });

    it('restores ignored articles to a safe path when disabled and retries a failed write', async () => {
        const settings = makeSettings({ preventReimportAfterLocalRemoval: true });
        const service = new SyncService(settings);
        const vault = new FakeVault();
        const task = makeTask();
        const first = await service.renderToVault(vault as never, task, 'Clippings', '{{content}}');
        vault.remove(first.filepath!);
        await service.renderToVault(vault as never, task, 'Clippings', '{{content}}');
        settings.preventReimportAfterLocalRemoval = false;
        await vault.create(first.filepath!, 'personal content');
        vi.spyOn(vault, 'create').mockRejectedValueOnce(new Error('disk full'));
        await expect(service.renderToVault(vault as never, task, 'Clippings', '{{content}}')).rejects.toThrow('disk full');
        expect(service.getIgnoredTaskIds()).toEqual([101]);
        const restored = await service.renderToVault(vault as never, task, 'Clippings', '{{content}}');
        expect(restored.filepath).toBe('Clippings/2026-08-08-Test Title (任务 101).md');
        expect(vault.content(first.filepath!)).toBe('personal content');
        expect(service.getIgnoredTaskIds()).toEqual([]);
        const updated = { ...task, note_markdown_content: 'updated after restoration' };
        const refreshed = await service.renderToVault(vault as never, updated, 'Clippings', '{{content}}');
        expect(refreshed.filepath).toBe(restored.filepath);
        expect(vault.content(restored.filepath!)).toContain('updated after restoration');
        expect(vault.content(first.filepath!)).toBe('personal content');
    });

    it('does not permanently ignore a temporary Vault read failure', async () => {
        const service = new SyncService(makeSettings({ preventReimportAfterLocalRemoval: true }));
        const vault = new FakeVault();
        const task = makeTask();
        await service.renderToVault(vault as never, task, 'Clippings', '{{content}}');
        vi.spyOn(vault, 'read').mockRejectedValueOnce(new Error('read failed'));
        await expect(service.renderToVault(vault as never, task, 'Clippings', '{{content}}')).rejects.toThrow('read failed');
        expect(service.getIgnoredTaskIds()).toEqual([]);
    });

    it('does not reinsert removed daily blocks even when a new task recreates the shared file first', async () => {
        const settings = makeSettings({ preventReimportAfterLocalRemoval: true, mergeMode: 'daily' });
        const service = new SyncService(settings);
        const vault = new FakeVault();
        const task = makeTask();
        const first = await service.renderToVault(vault as never, task, 'Clippings', '{{content}}');
        vault.remove(first.filepath!);
        await service.renderToVault(vault as never, { ...task, id: 102 }, 'Clippings', '{{content}}');
        expect((await service.renderToVault(vault as never, task, 'Clippings', '{{content}}')).ignoredLocally).toBe(true);
        expect(vault.content(first.filepath!)).not.toContain('clip2md-task-start:101');
        expect(vault.content(first.filepath!)).toContain('clip2md-task-start:102');
        settings.preventReimportAfterLocalRemoval = false;
        await service.renderToVault(vault as never, task, 'Clippings', '{{content}}');
        expect(vault.content(first.filepath!)).toContain('clip2md-task-start:101');
        expect(vault.content(first.filepath!)).toContain('clip2md-task-start:102');
    });

    it('detects deletion of one daily block while retaining other tasks', async () => {
        const service = new SyncService(makeSettings({ preventReimportAfterLocalRemoval: true, mergeMode: 'daily' }));
        const vault = new FakeVault();
        const task = makeTask();
        const first = await service.renderToVault(vault as never, task, 'Clippings', '{{content}}');
        await service.renderToVault(vault as never, { ...task, id: 102 }, 'Clippings', '{{content}}');
        await vault.modify(vault.getFileByPath(first.filepath!)!, String(vault.content(first.filepath!))
            .replace(/<!-- clip2md-task-start:101 -->[\s\S]*?<!-- clip2md-task-end:101 -->/, ''));
        expect((await service.renderToVault(vault as never, task, 'Clippings', '{{content}}')).ignoredLocally).toBe(true);
        expect((await service.renderToVault(vault as never, { ...task, id: 102 }, 'Clippings', '{{content}}')).skipped).toBe(false);
    });

    it('keeps legacy rebuilding when the switch is off', async () => {
        const service = new SyncService(makeSettings());
        const vault = new FakeVault();
        const task = makeTask();
        const first = await service.renderToVault(vault as never, task, 'Clippings', '{{content}}');
        vault.remove(first.filepath!);
        expect((await service.renderToVault(vault as never, task, 'Clippings', '{{content}}')).filepath).toBe(first.filepath);
    });

    it('keeps a same-title task separate instead of overwriting another task marker', async () => {
        const service = new SyncService(makeSettings());
        const vault = new FakeVault();
        const question = await service.renderToVault(vault as never, makeTask({ id: 15987 }), 'Clippings', '{{content}}');
        const answer = await service.renderToVault(vault as never, makeTask({ id: 15988 }), 'Clippings', '{{content}}');
        expect(answer.filepath).toBe('Clippings/2026-08-08-Test Title (任务 15988).md');
        expect(vault.content(question.filepath!)).toContain('task_id: 15987');
        expect(vault.content(answer.filepath!)).toContain('task_id: 15988');
        expect((await service.renderToVault(vault as never, makeTask({ id: 15988 }), 'Clippings', '{{content}}')).filepath).toBe(answer.filepath);
        expect(service.getTaskFileMap()[15988]).toBe(answer.filepath);
    });

    it('restores a daily task beside an unrelated file without overwriting it', async () => {
        const settings = makeSettings({ mergeMode: 'daily' });
        const service = new SyncService(settings);
        const vault = new FakeVault();
        service.markIgnored(101);
        await vault.create('Clippings/2026-08-08-微信公众号.md', 'personal daily journal');
        const result = await service.renderToVault(vault as never, makeTask(), 'Clippings', '{{content}}');
        expect(result.filepath).toBe('Clippings/2026-08-08-微信公众号 (任务 101).md');
        expect(vault.content('Clippings/2026-08-08-微信公众号.md')).toBe('personal daily journal');
    });

    it('limits targeted restoration requests to five in flight', async () => {
        const service = new SyncService(makeSettings());
        service.loadIgnoredTaskIds(Array.from({ length: 12 }, (_, index) => index + 1));
        let inflight = 0;
        let peak = 0;
        requestUrlMock.mockImplementation(async () => {
            inflight += 1;
            peak = Math.max(peak, inflight);
            await Promise.resolve();
            inflight -= 1;
            return { status: 404 };
        });
        expect(await service.fetchIgnoredTasks()).toHaveLength(12);
        expect(peak).toBe(5);
        expect(requestUrlMock).toHaveBeenCalledTimes(12);
    });

    it('identifies only an HTTP 401 response as an invalid API Key', async () => {
        const service = new SyncService(makeSettings());
        requestUrlMock.mockResolvedValue({
            status: 401,
            headers: {},
            json: {},
        });

        const error = await service.probeConnection().catch(caught => caught);
        expect(error).toBeInstanceOf(SyncRequestError);
        expect(isInvalidApiKeyError(error)).toBe(true);
        expect(isInvalidApiKeyError(new SyncRequestError('forbidden', 403))).toBe(false);
        expect(isInvalidApiKeyError(new Error('network'))).toBe(false);
    });

    it('rejects path traversal and keeps preview fallback paths safe', () => {
        const service = new SyncService(makeSettings({
            targetFolder: 'Clippings/{{source}}/../bad',
            filenameTemplate: '{{created_date}}/{{title}}',
        }));

        expect(service.validateTargetFolder('Clippings/../bad')).toBe(false);
        const preview = service.getTemplatePreviewData();
        expect(preview.folder).toBe('Clippings/微信公众号/bad');
        expect(preview.filename).toBe('Clip2MD 使用示例.md');
    });

    it('uses a distinct source title in the body, frontmatter, filename, and folder', async () => {
        const service = new SyncService(makeSettings({
            targetFolder: 'Clippings/{{source_title}}/{{created_date}}',
            filenameTemplate: '{{source_title}}-{{title}}',
            frontmatterTemplate: '---\ntitle: "{{title}}"\nsource_title: "{{source_title}}"\ntask_id: {{task_id}}\n---',
            imageMode: 'disabled',
        }));
        const vault = new FakeVault();
        const task = makeTask({ title: '智能笔记标题', source_title: '来源中文标题' });

        const result = await service.renderToVault(
            vault as never,
            task,
            'Clippings/{{source_title}}/{{created_date}}',
            '智能标题：{{title}}\n来源标题：{{source_title}}\n\n{{content}}',
        );

        expect(result.filepath).toBe('Clippings/来源中文标题/2026-08-08/来源中文标题-智能笔记标题.md');
        const content = String(vault.content(result.filepath!));
        expect(content).toContain('智能标题：智能笔记标题\n来源标题：来源中文标题');
        expect(content).toContain('title: "智能笔记标题"\nsource_title: "来源中文标题"');
        expect(content).not.toContain('{{source_title}}');
    });

    it.each([
        ['website', '网站标题'], ['source', '原始标题'], ['task', '智能标题'], ['custom', '原始标题 · 101'],
    ] as const)('uses %s titles consistently in files, properties, body and daily task lists', async (titleMode, expected) => {
        const settings = makeSettings({ titleMode, customTitleTemplate: '{{source_title}} · {{task_id}}',
            filenameTemplate: NEW_DEFAULT_FILENAME_TEMPLATE, frontmatterTemplate: NEW_DEFAULT_FRONTMATTER_TEMPLATE, imageMode: 'disabled' });
        const service = new SyncService(settings);
        const task = makeTask({ title: '智能标题', source_title: '原始标题', display_title: '网站标题' });
        const vault = new FakeVault();
        const single = await service.renderToVault(vault as never, task, 'Clippings', '# {{note_title}}\n{{title}}\n{{display_title}}\n{{content}}');
        expect(single.filepath).toContain(`${expected}.md`);
        const text = String(vault.content(single.filepath!));
        expect(text).toContain(`title: "${expected}"`);
        expect(text).toContain(`# ${expected}\n智能标题\n网站标题`);
        service.updateSettings({ ...settings, mergeMode: 'daily' });
        const dailyVault = new FakeVault();
        const daily = await service.renderToVault(dailyVault as never, task, 'Clippings', '{{note_title}}\n{{content}}');
        const merged = String(dailyVault.content(daily.filepath!));
        expect(merged).toContain(`## ${expected}`);
        expect(merged).toContain(`    title: "${expected}"`);
        expect(daily.filepath).not.toContain(expected);
    });
    it('renames an owned note on the next sync but preserves a conflicting manual file', async () => {
        const settings = makeSettings({ titleMode: 'website', filenameTemplate: '{{note_title}}', frontmatterTemplate: NEW_DEFAULT_FRONTMATTER_TEMPLATE, imageMode: 'disabled' });
        const service = new SyncService(settings);
        const vault = new FakeVault();
        const first = await service.renderToVault(vault as never, makeTask({ display_title: '旧标题' }), 'Clippings', '{{note_title}}');
        const next = await service.renderToVault(vault as never, makeTask({ display_title: '新标题' }), 'Clippings', '{{note_title}}');
        expect(first.filepath).toBe('Clippings/旧标题.md');
        expect(next.filepath).toBe('Clippings/新标题.md');
        expect(vault.content(first.filepath!)).toBeUndefined();
        await vault.create('Clippings/手写标题.md', '手写正文');
        const conflict = await service.renderToVault(vault as never, makeTask({ display_title: '手写标题' }), 'Clippings', '{{note_title}}');
        expect(conflict.skipped).toBe(true);
        expect(vault.content('Clippings/手写标题.md')).toBe('手写正文');
        expect(vault.content(next.filepath!)).toContain('title: "新标题"');
    });


    it.each([NEW_DEFAULT_FRONTMATTER_TEMPLATE, DEFAULT_FRONTMATTER_TEMPLATE, ''])('always renders the required default metadata fields (%s)', template => {
        const service = new SyncService(makeSettings({ frontmatterTemplate: template }));
        const emptyTask = makeTask({ source_date: null, tags: [], url: '' });
        const empty = parse(service['generateFrontmatter'](emptyTask, emptyTask.title!).split('---')[1]);
        expect(empty).toMatchObject({ title: emptyTask.title, date: '', tags: [], url: '' });
        expect(empty).not.toHaveProperty('source');
        const task = makeTask({ source_date: '2026-10-08', tags: [{ id: 1, name: '标签 "A"\\B' }], url: 'https://example.com/?q="A"' });
        const filled = parse(service['generateFrontmatter'](task, task.title!).split('---')[1]);
        expect(filled).toMatchObject({ title: task.title, date: '2026-10-08', tags: ['标签 "A"\\B'], url: task.url });
        expect(filled).not.toHaveProperty('source');
    });

    it('uses the website title and escaped URL in the new default template', async () => {
        const service = new SyncService(makeSettings({
            filenameTemplate: NEW_DEFAULT_FILENAME_TEMPLATE,
            frontmatterTemplate: NEW_DEFAULT_FRONTMATTER_TEMPLATE,
            imageMode: 'disabled',
        }));
        const vault = new FakeVault();
        const task = makeTask({ title: 'AI 标题', source_title: '原始标题', display_title: 'AI 标题', url: 'https://example.com/?q="quoted"' });
        const result = await service.renderToVault(vault as never, task, 'Clippings', '{{content}}');
        expect(result.filepath).toContain('AI 标题.md');
        const content = String(vault.content(result.filepath!));
        expect(content).toContain('title: "AI 标题"');
        expect(content).toContain('url: "https://example.com/?q=\\"quoted\\""');

        const noSource = makeTask({ id: 102, title: 'AI 标题', source_title: null, display_title: 'AI 标题' });
        const fallback = await service.renderToVault(new FakeVault() as never, noSource, 'Clippings', '{{content}}');
        expect(fallback.filepath).toContain('AI 标题.md');
    });

    it('keeps template variable meanings separate from the account display choice', () => {
        const service = new SyncService(makeSettings());
        const task = makeTask({ title: 'AI 标题', source_title: '原始标题', display_title: 'AI 标题' });
        const render = service['renderBodyTemplate'].bind(service);
        expect(render('{{title}}|{{source_title}}|{{source_title_or_title}}|{{display_title}}', task))
            .toContain('AI 标题|原始标题|原始标题|AI 标题');
    });

    it('previews source-title variables separately from the task title', () => {
        const service = new SyncService(makeSettings({
            targetFolder: 'Clippings/{{source_title}}',
            filenameTemplate: '{{source_title}}-{{title}}',
        }));

        expect(service.renderTemplatePreview('{{source_title}} | {{title}}'))
            .toContain('<!-- biji-task-id:9527 -->\n\n示例原文 | Clip2MD 使用示例');
        expect(service.getTemplatePreviewData()).toEqual({
            folder: 'Clippings/示例原文',
            filename: '示例原文-Clip2MD 使用示例.md',
        });
    });

    it.each([null, ''])('renders an empty source title (%j) without falling back to the task title', async sourceTitle => {
        const service = new SyncService(makeSettings({
            targetFolder: '{{source_title}}',
            filenameTemplate: '{{source_title}}',
            frontmatterTemplate: '---\nsource_title: "{{source_title}}"\ntask_id: {{task_id}}\n---',
            imageMode: 'disabled',
        }));
        const vault = new FakeVault();

        const result = await service.renderToVault(
            vault as never,
            makeTask({ source_title: sourceTitle }),
            '{{source_title}}',
            'title=[{{title}}]; source=[{{source_title}}]\n\n{{content}}',
        );

        expect(result.filepath).toBe('Clip2MD/untitled-101.md');
        const content = String(vault.content(result.filepath!));
        expect(content).toContain('title=[Test Title]; source=[]');
        expect(content).toContain('source_title: ""');
        expect(content).not.toContain('{{source_title}}');
    });

    it('preserves replacement syntax and token-like text and escapes source titles in frontmatter', async () => {
        const sourceTitle = '来源 $& $$ {{title}} {{source_title}} {{content}} "引号" \\路径\n第二行\t末尾';
        const title = '任务 $& $$ {{source_title}}';
        const noteContent = '## Note\n\n笔记 $& $$ {{source_title}} {{task_id}}';
        const sourceContent = '# Source\n\n原文 $& $$ {{title}}';
        const service = new SyncService(makeSettings({
            frontmatterTemplate: '---\ntitle: "{{title}}"\nsource_title: "{{source_title}}"\ntask_id: {{task_id}}\n---',
            imageMode: 'disabled',
        }));
        const vault = new FakeVault();

        const result = await service.renderToVault(
            vault as never,
            makeTask({ title, source_title: sourceTitle, note_markdown_content: noteContent, source_markdown_content: sourceContent }),
            'Clippings',
            'title=[{{title}}]\nsource=[{{source_title}}]\nunknown={{unknown}}\n\n{{content}}',
        );

        const content = String(vault.content(result.filepath!));
        expect(content).toContain(`title=[${title}]\nsource=[${sourceTitle}]\nunknown={{unknown}}`);
        expect(content).toContain(noteContent);
        expect(content).toContain(sourceContent);
        const sourceTitleValue = content.match(/^source_title: (.+)$/m)?.[1];
        expect(sourceTitleValue).toBeDefined();
        expect(JSON.parse(sourceTitleValue!)).toBe(sourceTitle);
        expect(content.match(/^source_title: /gm)).toHaveLength(1);
        expect(content).toContain('\\n第二行\\t末尾');
    });

    it('keeps forbidden source-title characters inside one safe path segment', async () => {
        const service = new SyncService(makeSettings({
            filenameTemplate: '{{source_title}}',
            imageMode: 'disabled',
        }));
        const vault = new FakeVault();
        const sourceTitle = '原/文\\标题:<>"|?*\n尾';
        const safeTitle = '原_文_标题________尾';

        const result = await service.renderToVault(
            vault as never,
            makeTask({ source_title: sourceTitle }),
            'Clippings/{{source_title}}/Notes',
            '{{source_title}}\n\n{{content}}',
        );

        expect(result.filepath).toBe(`Clippings/${safeTitle}/Notes/${safeTitle}.md`);
        expect(vault.paths()).toEqual([
            'Clippings',
            `Clippings/${safeTitle}`,
            `Clippings/${safeTitle}/Notes`,
            `Clippings/${safeTitle}/Notes/${safeTitle}.md`,
        ]);
        expect(String(vault.content(result.filepath!))).toContain(sourceTitle);
    });

    it('sanitizes Obsidian link-breaking characters (# ^ [ ] |) in filenames and folders while preserving frontmatter titles', async () => {
        const service = new SyncService(makeSettings({
            titleMode: 'website',
            filenameTemplate: NEW_DEFAULT_FILENAME_TEMPLATE,
            frontmatterTemplate: NEW_DEFAULT_FRONTMATTER_TEMPLATE,
            imageMode: 'disabled',
        }));
        const vault = new FakeVault();

        const cases: Array<{ id: number; raw: string; expectedFile: string }> = [
            { id: 42001, raw: '#教育反思 #励志演讲 #正能量', expectedFile: '2026-08-08-教育反思 励志演讲 正能量.md' },
            { id: 42002, raw: '# 教育反思 # 励志演讲 # 正能量', expectedFile: '2026-08-08-教育反思 励志演讲 正能量.md' },
            { id: 42003, raw: '#教育反思#励志演讲#正能量', expectedFile: '2026-08-08-教育反思 励志演讲 正能量.md' },
            { id: 42004, raw: '[精选] C# 教程 ^2 | 入门', expectedFile: '2026-08-08-【精选】 C 教程 _2 _ 入门.md' },
            { id: 42005, raw: 'C#入门', expectedFile: '2026-08-08-C 入门.md' },
        ];

        for (const item of cases) {
            const caseVault = new FakeVault();
            const result = await service.renderToVault(
                caseVault as never,
                makeTask({ id: item.id, display_title: item.raw, source_title: item.raw, title: item.raw }),
                'Clip2MD/{{source_title}}',
                '{{content}}',
            );
            expect(result.filepath).not.toBeNull();
            expect(result.filepath).not.toMatch(/[#^\[\]|]/);
            expect(result.filepath!.split('/').pop()).toBe(item.expectedFile);
            const content = String(caseVault.content(result.filepath!));
            expect(content).toContain(`title: ${JSON.stringify(item.raw)}`);
        }

        // Pure hash-only title with {{source_title}} template falls back cleanly to untitled-{id}
        const hashOnlyService = new SyncService(makeSettings({
            filenameTemplate: '{{source_title}}',
            imageMode: 'disabled',
        }));
        const hashOnly = await hashOnlyService.renderToVault(
            vault as never,
            makeTask({ id: 42006, source_title: '###', display_title: '###', title: '###' }),
            'Clip2MD',
            '{{content}}',
        );
        expect(hashOnly.filepath).toBe('Clip2MD/untitled-42006.md');
    });

    it('keeps long source titles within the UTF-8 byte segment limit across Android/macOS/Linux filesystems', async () => {
        const service = new SyncService(makeSettings({
            filenameTemplate: '{{source_title}}',
            imageMode: 'disabled',
        }));
        const vault = new FakeVault();
        const sourceTitle = '长'.repeat(130);
        // 66 CJK chars = 198 UTF-8 bytes <= 200-byte segment cap (with `.md` => 201 <= 255).
        const safeTitle = '长'.repeat(66);

        const result = await service.renderToVault(
            vault as never,
            makeTask({ source_title: sourceTitle }),
            'Clippings/{{source_title}}',
            '{{source_title}}\n\n{{content}}',
        );

        expect(result.filepath).toBe(`Clippings/${safeTitle}/${safeTitle}.md`);
        const segments = result.filepath!.split('/');
        for (const segment of segments) {
            expect(Buffer.byteLength(segment, 'utf8')).toBeLessThanOrEqual(255);
        }
        expect(String(vault.content(result.filepath!))).toContain(sourceTitle);
    });

    it('truncates long Douyin-style default filenames to <= 255 UTF-8 bytes without splitting emoji or leaving invalid characters', async () => {
        const service = new SyncService(makeSettings({
            titleMode: 'website',
            filenameTemplate: NEW_DEFAULT_FILENAME_TEMPLATE,
            frontmatterTemplate: NEW_DEFAULT_FRONTMATTER_TEMPLATE,
            imageMode: 'disabled',
        }));
        const vault = new FakeVault();
        const longDouyinTitle =
            '不卑不亢的说话技巧，到底怎么练？ 你是不是也这样？跟领导说话像汇报，跟客户说话像求人，跟同事说话怕得罪。你以为自己天生嘴笨，其实你是把说话的“底气”弄丢了。今天不聊套路，就聊聊怎么把话说到“不卑不亢”的分寸上。\n#说话技巧 #不卑不亢 #职场沟通 #认知升级';
        const result = await service.renderToVault(
            vault as never,
            makeTask({ id: 41090, display_title: longDouyinTitle, source_title: longDouyinTitle }),
            'Clip2MD',
            '{{content}}',
        );
        const filename = result.filepath!.split('/').pop()!;
        expect(filename.startsWith('2026-08-08-')).toBe(true);
        expect(filename.endsWith('.md')).toBe(true);
        expect(Buffer.byteLength(filename, 'utf8')).toBeLessThanOrEqual(203);

        // Emoji sitting right on the byte boundary must never be split into a lone surrogate.
        const emojiTitle = `${'中'.repeat(62)}🔥尾`;
        const emojiResult = await service.renderToVault(
            vault as never,
            makeTask({ id: 41091, display_title: emojiTitle, source_title: emojiTitle }),
            'Clip2MD',
            '{{content}}',
        );
        const emojiFilename = emojiResult.filepath!.split('/').pop()!;
        expect(Buffer.byteLength(emojiFilename, 'utf8')).toBeLessThanOrEqual(203);
        expect(Buffer.from(emojiFilename, 'utf8').toString('utf8')).toBe(emojiFilename);
        expect(/[\uD800-\uDFFF]/.test(emojiFilename.replace(/🔥/g, ''))).toBe(false);

        // DEL (0x7F), trailing dots/spaces, and `.md` suffix boundary remain clean.
        const dirtyTitle = `测试\x7f标题...   `;
        const dirtyResult = await service.renderToVault(
            vault as never,
            makeTask({ id: 41092, display_title: dirtyTitle, source_title: dirtyTitle }),
            'Clip2MD',
            '{{content}}',
        );
        expect(dirtyResult.filepath).toBe('Clip2MD/2026-08-08-测试_标题.md');

        // Existing valid <= 200-byte base names stay untouched.
        const mediumTitle = '中'.repeat(60); // 11 + 180 = 191 bytes <= 200
        const mediumResult = await service.renderToVault(
            vault as never,
            makeTask({ id: 41093, display_title: mediumTitle, source_title: mediumTitle }),
            'Clip2MD',
            '{{content}}',
        );
        expect(mediumResult.filepath).toBe(`Clip2MD/2026-08-08-${mediumTitle}.md`);

        // Collision suffixes on long filenames also stay <= 255 UTF-8 bytes and keep the task collision identity.
        await vault.create(result.filepath!, 'unmanaged user note without task marker');
        const collisionResult = await service.renderToVault(
            vault as never,
            makeTask({ id: 41094, display_title: longDouyinTitle, source_title: longDouyinTitle }),
            'Clip2MD',
            '{{content}}',
        );
        const collisionName = collisionResult.filepath!.split('/').pop()!;
        expect(collisionName.endsWith(' (任务 41094).md')).toBe(true);
        expect(Buffer.byteLength(collisionName, 'utf8')).toBeLessThanOrEqual(255);
    });

    it('avoids doubling .md when a custom filename template ends with .md near the byte cap', async () => {
        const service = new SyncService(makeSettings({
            filenameTemplate: '{{source_title}}.md',
            imageMode: 'disabled',
        }));
        const vault = new FakeVault();
        const result = await service.renderToVault(
            vault as never,
            makeTask({ id: 41095, source_title: '长'.repeat(66) }),
            'Clip2MD',
            '{{content}}',
        );
        expect(result.filepath).toBe(`Clip2MD/${'长'.repeat(66)}.md`);
        expect(result.filepath!.endsWith('.m.md')).toBe(false);
    });

    it('keeps default file naming and content unchanged when the source title changes', async () => {
        const service = new SyncService(makeSettings({ imageMode: 'disabled' }));
        const vault = new FakeVault();
        const task = makeTask({ source_title: null });
        const expectedContent = '---\ntitle: "Test Title"\ndate: "2026-08-07T10:00:00Z"\ntags: []\nurl: "https://example.com/post"\ntask_id: 101\n---\n\n<!-- biji-task-id:101 -->\n\n## Note\n\nhello\n\n# 原文\n\n# Source\n\nworld';

        const first = await service.renderToVault(vault as never, task, 'Clippings', '{{content}}');
        expect(first.filepath).toBe('Clippings/2026-08-08-Test Title.md');
        expect(vault.content(first.filepath!)).toBe(expectedContent);

        const second = await service.renderToVault(
            vault as never,
            { ...task, source_title: '新的来源标题' },
            'Clippings',
            '{{content}}',
        );
        expect(second.filepath).toBe(first.filepath);
        expect(vault.content(second.filepath!)).toBe(expectedContent);
    });

    it('marks missing pending tasks so caller can remove them', async () => {
        const service = new SyncService(makeSettings());
        service.loadPendingTaskIds([7]);

        requestUrlMock.mockResolvedValue({
            status: 404,
            headers: {},
            arrayBuffer: new ArrayBuffer(0),
        });

        await expect(service.fetchPendingTasks()).resolves.toEqual([
            { taskId: 7, task: null, missing: true },
        ]);
    });

    it('fetches paged tasks without mixing in pending items', async () => {
        const service = new SyncService(makeSettings());

        requestUrlMock.mockResolvedValue({
            status: 200,
            headers: {},
            arrayBuffer: new ArrayBuffer(0),
            json: {
                items: [
                    makeTask({ id: 1 }),
                    makeTask({ id: 2, note_markdown_content: null, source_markdown_content: null }),
                ],
                total: 2,
                next_cursor: 'cursor-2',
                has_more: true,
            },
        });

        await expect(service.fetchNextPage('cursor-1')).resolves.toEqual({
            tasks: [expect.objectContaining({ id: 1 })],
            total: 2,
            nextCursor: 'cursor-2',
            hasMore: true,
        });
        expect(requestUrlMock).toHaveBeenCalledWith(expect.objectContaining({
            url: 'https://api.clip2md.cn/api/v1/sync/tasks?limit=100&sync_content_mode=full&sync_image_mode=local&cursor=cursor-1',
            headers: { 'X-API-Key': 'clip2md_test', Accept: 'application/json' },
            throw: false,
        }));
    });

    it('keeps daily merge idempotent and preserves surrounding content', async () => {
        const service = new SyncService(makeSettings({
            mergeMode: 'daily',
            targetFolder: 'Clippings',
            imageMode: 'disabled',
        }));
        const vault = new FakeVault();
        const task = makeTask({
            id: 88,
            title: 'Morning Note',
            source_title: '原文 $& $$ {{title}} {{task_id}}',
            note_markdown_content: '## Note\n\n笔记 $& $$ {{source_title}}',
        });
        const template = '{{source_title}}\n\n{{content}}';

        await service.renderToVault(vault as never, task, 'Clippings', template);
        const mergedPath = 'Clippings/2026-08-08-微信公众号.md';
        const contentWithManualText = `${String(vault.content(mergedPath))}\n\n用户手写内容\n`;
        await vault.modify(Object.assign(new TFile(), { path: mergedPath }), contentWithManualText);
        await service.renderToVault(vault as never, task, 'Clippings', template);
        await service.renderToVault(vault as never, task, 'Clippings', template);

        const content = String(vault.content(mergedPath));
        expect(content).toBe(contentWithManualText);
        expect(content.match(/clip2md-task-start:88/g)?.length).toBe(1);
        expect(content).toContain('用户手写内容');
        expect(content).toContain(task.source_title);
        expect(content).toContain(task.note_markdown_content);
    });

    it('summarizes daily tasks once and updates tags, links, and task order', async () => {
        const service = new SyncService(makeSettings({ mergeMode: 'daily', imageMode: 'disabled' }));
        const vault = new FakeVault();
        const first = makeTask({ id: 101, title: '第一篇', tags: [{ id: 1, name: '知识', source: 'USER', upstream_type: 'manual' }] });
        const second = makeTask({ id: 102, title: '第二篇', url: 'https://example.com/two', tags: [{ id: 2, name: '工作', source: 'USER', upstream_type: 'manual' }] });
        const firstResult = await service.renderToVault(vault as never, first, 'Clippings', '{{content}}');
        const filepath = firstResult.filepath!;
        const firstContent = String(vault.content(filepath));
        expect(firstContent).toMatch(/^---\n/);
        expect(firstContent).toContain('task_count: 1');
        expect(firstContent).toContain('task_ids: [101]');
        expect(firstContent).toContain('<!-- clip2md-daily-frontmatter:v1 -->');

        await service.renderToVault(vault as never, second, 'Clippings', '{{content}}');
        let content = String(vault.content(filepath));
        expect(content.match(/^---$/gm)).toHaveLength(2);
        expect(content).toContain('tags: ["知识","工作"]');
        expect(content).toContain('task_count: 2');
        expect(content).toContain('task_ids: [101,102]');
        expect(content).toContain('title: "第一篇"');
        expect(content).toContain('title: "第二篇"');
        expect(content).toContain('url: "https://example.com/two"');

        await vault.modify(vault.getFileByPath(filepath)!, `${content}\n用户手写内容\n`);
        await service.renderToVault(vault as never, first, 'Clippings', '{{content}}');
        content = String(vault.content(filepath));
        expect(content).toContain('用户手写内容');
        expect(content).toContain('task_ids: [101,102]');
        expect(content.match(/clip2md-daily-frontmatter:v1/g)).toHaveLength(1);
        expect(content.match(/clip2md-task-start:101/g)).toHaveLength(1);
    });

    it('shows the same merged frontmatter and body in preview as a new daily file', async () => {
        const settings = makeSettings({ mergeMode: 'daily', imageMode: 'disabled' });
        const service = new SyncService(settings);
        const vault = new FakeVault();
        const result = await service.renderToVault(vault as never,
            service.createPreviewTask(), 'Clippings', settings.template);
        expect(vault.content(result.filepath!)).toBe(service.renderTemplatePreview(settings.template));
    });

    it('updates a custom daily frontmatter template with a trailing newline', async () => {
        const service = new SyncService(makeSettings({
            mergeMode: 'daily', imageMode: 'disabled',
            dailyMergeFrontmatterTemplate: '---\ntask_count: {{task_count}}\ntask_ids: {{task_ids}}\n---\n',
        }));
        const vault = new FakeVault();
        const first = await service.renderToVault(vault as never, makeTask(), 'Clippings', '{{content}}');
        await service.renderToVault(vault as never, makeTask({ id: 102 }), 'Clippings', '{{content}}');
        const content = String(vault.content(first.filepath!));
        expect(content).toContain('task_count: 2');
        expect(content.match(/clip2md-daily-frontmatter:v1/g)).toHaveLength(1);
    });

    it('silently builds metadata for a legacy daily file and preserves old blocks', async () => {
        const service = new SyncService(makeSettings({ mergeMode: 'daily', imageMode: 'disabled' }));
        const vault = new FakeVault();
        const filepath = 'Clippings/2026-08-08-微信公众号.md';
        const oldBlock = '<!-- clip2md-task-start:77 -->\n## 旧文章\n\n旧正文\n<!-- clip2md-task-end:77 -->';
        await vault.create(filepath, `# 微信公众号 · 2026-08-08\n\n${oldBlock}\n\n手写结尾`);
        const result = await service.renderToVault(vault as never, makeTask(), 'Clippings', '{{content}}');
        const content = String(vault.content(filepath));
        expect(result.warning).toBeUndefined();
        expect(content).toContain('task_count: 2');
        expect(content).toContain('task_ids: [77,101]');
        expect(content).toContain('title: "旧文章"');
        expect(content).not.toContain('url: ""');
        expect(content).toContain(oldBlock);
        expect(content).toContain('手写结尾');
    });

    it('preserves an existing handwritten daily frontmatter and reports migration once', async () => {
        const service = new SyncService(makeSettings({ mergeMode: 'daily', imageMode: 'disabled' }));
        const vault = new FakeVault();
        const filepath = 'Clippings/2026-08-08-微信公众号.md';
        await vault.create(filepath, '---\ncustom: keep\n---\n\n# 日记\n\n手写内容');
        const first = await service.renderToVault(vault as never, makeTask(), 'Clippings', '{{content}}');
        expect(first.warning).toContain('请手动迁移');
        const second = await service.renderToVault(vault as never, makeTask(), 'Clippings', '{{content}}');
        expect(second.warning).toBeUndefined();
        const content = String(vault.content(filepath));
        expect(content).toMatch(/^---\ncustom: keep\n---/);
        expect(content).not.toContain('clip2md-daily-frontmatter:v1');
        expect(content).toContain('手写内容');
    });

    it('includes tags in the default frontmatter template as a YAML list', async () => {
        const service = new SyncService(makeSettings({
            frontmatterTemplate: DEFAULT_FRONTMATTER_TEMPLATE,
            imageMode: 'disabled',
        }));
        const vault = new FakeVault();
        const task = makeTask({
            id: 109,
            tags: [
                { id: 1, name: '示例', source: 'USER', upstream_type: 'manual' },
                { id: 2, name: '含"引号', source: 'AI', upstream_type: 'topic' },
            ],
        });

        await service.renderToVault(vault as never, task, 'Clippings', '{{content}}');

        const filepath = service.getTaskFileMap()[task.id];
        expect(filepath).toBeTruthy();
        const content = String(vault.content(filepath));
        expect(content).toContain('tags: ["示例", "含\\"引号"]');
    });

    it('downloads production CDN image URLs in local image mode', async () => {
        const service = new SyncService(makeSettings({ imageMode: 'local' }));
        const vault = new FakeVault();
        const cdnUrl = 'https://media.clip2md.cn/assets/task-101/cover.png?sign=old';
        requestUrlMock.mockResolvedValue({
            status: 200,
            headers: { 'content-type': 'image/png' },
            arrayBuffer: pngBytes(),
        });

        const result = await service.renderToVault(
            vault as never,
            makeTask({
                note_markdown_content: `before\n\n![cover](${cdnUrl})\n\nafter`,
                source_markdown_content: null,
                asset_count: 1,
                asset_ready_count: 1,
            }),
            'Clippings',
            '{{content}}',
        );

        expect(result).toMatchObject({
            skipped: false, pendingAssets: false, failedAssets: false,
            localizedAssetCount: 1, unlocalizedImages: false,
        });
        const content = String(vault.content(service.getTaskFileMap()[101]));
        expect(content).toContain('![cover](./_assets/task-101/');
        expect(content).not.toContain('media.clip2md.cn');
        expect(requestUrlMock).toHaveBeenCalledWith({
            url: cdnUrl,
            method: 'GET',
            headers: {},
            throw: false,
        });
        expect(vault.content('Clippings/_assets/task-101')).toBe('');
    });

    it.each(['weibo', 'csdn', 'zhihu', 'douban', 'douyin-article', 'future-platform'])('localizes signed %s CDN images in both bodies without sending API credentials', async platform => {
        const service = new SyncService(makeSettings());
        const vault = new FakeVault();
        const url = `https://media.clip2md.cn/${platform}/14947/images/01.jpg?sign=valid-signature`;
        requestUrlMock.mockResolvedValue({ status: 200, headers: { 'content-type': 'application/octet-stream' }, arrayBuffer: pngBytes() });
        const task = scopedTask('full', { note_markdown_content: `![笔记图](${url})`, source_markdown_content: `![原图](${url} "图片标题")` });
        const result = await service.renderToVault(vault as never, task, 'Clippings', '{{content}}');
        expect(result).toMatchObject({ pendingAssets: false, localizedAssetCount: 1, unlocalizedImages: false, selectedContentWritten: true });
        expect(requestUrlMock).toHaveBeenCalledTimes(1);
        expect(requestUrlMock).toHaveBeenCalledWith({ url, method: 'GET', headers: {}, throw: false });
        expect(buildSyncAck(task, result, makeSettings(), true)).not.toBeNull();
        expect(await verifySavedSyncProof(vault as never, task.id, result.savedProof!)).toBe(true);
        const content = String(vault.content(result.filepath!));
        expect(content).not.toContain('media.clip2md.cn');
        expect(content).toContain('![笔记图](./_assets/task-101/');
        expect(content).toContain(' "图片标题")');
        expect(vault.paths().filter(path => path.endsWith('.png'))).toHaveLength(1);
    });

    it('reuses the same local CDN file after its signature rotates', async () => {
        const service = new SyncService(makeSettings());
        const vault = new FakeVault();
        requestUrlMock.mockResolvedValue({ status: 200, headers: {}, arrayBuffer: pngBytes() });
        for (const signature of ['first', 'renewed']) {
            const result = await service.renderToVault(vault as never, makeTask({
                note_markdown_content: `![图](https://media.clip2md.cn/weibo/14947/images/01.jpg?sign=${signature})`, source_markdown_content: null,
            }), 'Clippings', '{{content}}');
            expect(result.pendingAssets).toBe(false);
        }
        expect(vault.paths().filter(path => path.endsWith('.png'))).toHaveLength(1);
    });

    it('withholds cloud cleanup when a platform CDN attachment remains as a text link', async () => {
        const task = scopedTask('full', { note_markdown_content: '[下载图片](https://media.clip2md.cn/weibo/14947/images/01.jpg?sign=valid)', source_markdown_content: null });
        const result = await new SyncService(makeSettings()).renderToVault(new FakeVault() as never, task, 'Clippings', '{{content}}');
        expect(result.unlocalizedImages).toBe(true);
        expect(result.imageErrors).toContain('正文仍包含未保存到本地的托管素材引用');
        expect(buildSyncAck(task, result, makeSettings(), true)).toBeNull();
    });

    it('retains a failed CDN download for retry and repairs the same note on retry', async () => {
        const service = new SyncService(makeSettings());
        const vault = new FakeVault();
        const task = scopedTask('full', { note_markdown_content: '![图](https://media.clip2md.cn/weibo/14947/images/01.jpg?sign=expired)', source_markdown_content: null });
        requestUrlMock.mockResolvedValueOnce({ status: 403, headers: {}, arrayBuffer: new ArrayBuffer(0) });
        const failed = await service.renderToVault(vault as never, task, 'Clippings', '{{content}}');
        expect(failed).toMatchObject({ pendingAssets: true, localizedAssetCount: 0 });
        expect(buildSyncAck(task, failed, makeSettings(), true)).toBeNull();
        requestUrlMock.mockResolvedValueOnce({ status: 200, headers: {}, arrayBuffer: pngBytes() });
        const retried = await service.renderToVault(vault as never, task, 'Clippings', '{{content}}');
        expect(retried).toMatchObject({ filepath: failed.filepath, pendingAssets: false, localizedAssetCount: 1, selectedContentWritten: true });
        expect(String(vault.content(retried.filepath!))).not.toContain('稍后会自动重试');
        expect(buildSyncAck(task, retried, makeSettings(), true)).not.toBeNull();
    });

    it.each(['https://media.clip2md.cn.evil.example/weibo/1.jpg', 'https://user:password@media.clip2md.cn/weibo/1.jpg', 'http://media.clip2md.cn/weibo/1.jpg', 'https://media.clip2md.cn:444/weibo/1.jpg'])('does not trust a different CDN origin or credentials: %s', async url => {
        const result = await new SyncService(makeSettings()).renderToVault(new FakeVault() as never, makeTask({
            note_markdown_content: `![图](${url})`, source_markdown_content: null,
        }), 'Clippings', '{{content}}');
        expect(requestUrlMock).not.toHaveBeenCalled();
        expect(result.unlocalizedImages).toBe(true);
    });

    it('downloads protocol-relative CDN image URLs over HTTPS', async () => {
        requestUrlMock.mockResolvedValue({ status: 200, headers: {}, arrayBuffer: pngBytes() });
        const result = await new SyncService(makeSettings()).renderToVault(new FakeVault() as never, makeTask({
            note_markdown_content: '![图](//media.clip2md.cn/weibo/14947/images/01.jpg?sign=valid)', source_markdown_content: null,
        }), 'Clippings', '{{content}}');
        expect(result).toMatchObject({ localizedAssetCount: 1, unlocalizedImages: false });
        expect(requestUrlMock).toHaveBeenCalledWith({ url: 'https://media.clip2md.cn/weibo/14947/images/01.jpg?sign=valid', method: 'GET', headers: {}, throw: false });
    });

    it.each(['https://wx1.sinaimg.cn/large/a.jpg', '//mmbiz.qpic.cn/mmbiz_png/a/0', 'https://pic1.zhimg.com/a.jpg', 'https://i0.hdslb.com/bfs/a.jpg', 'https://sns-img.xhscdn.com/a.jpg', 'https://p3.douyinpic.com/a.jpg', 'https://img1.doubanio.com/a.jpg', 'https://i-blog.csdnimg.cn/a.jpg'])('localizes known source CDN fallback images: %s', async url => {
        requestUrlMock.mockResolvedValue({ status: 200, headers: {}, arrayBuffer: pngBytes() });
        const result = await new SyncService(makeSettings()).renderToVault(new FakeVault() as never, makeTask({
            note_markdown_content: `![图](${url})`, source_markdown_content: null,
        }), 'Clippings', '{{content}}');
        expect(result).toMatchObject({ pendingAssets: false, localizedAssetCount: 1, unlocalizedImages: false });
        const request = requestUrlMock.mock.calls[0][0];
        expect(request.headers.Referer).toMatch(/^https:\/\//);
        expect(request.headers).not.toHaveProperty('X-API-Key');
        expect(request.url).toMatch(/^https:\/\//);
    });

    it('does not classify unresolved hosted HTML images as localized assets', async () => {
        const service = new SyncService(makeSettings({ imageMode: 'local' }));
        const vault = new FakeVault();
        const result = await service.renderToVault(vault as never, makeTask({
            note_markdown_content: '<img src="https://media.clip2md.cn/assets/task-101/cover.png">',
            source_markdown_content: null,
            asset_count: 1,
            asset_ready_count: 1,
        }), 'Clippings', '{{content}}');

        expect(result.localizedAssetCount).toBe(0);
        expect(result.unlocalizedImages).toBe(true);
        expect(requestUrlMock).not.toHaveBeenCalled();
    });

    it('keeps the source task when reference or external images remain remote', async () => {
        const service = new SyncService(makeSettings({ imageMode: 'local' }));
        const vault = new FakeVault();
        const result = await service.renderToVault(vault as never, makeTask({
            note_markdown_content: '![cover][ref]\n\n[ref]: https://elsewhere.example/cover.png',
            source_markdown_content: null,
        }), 'Clippings', '{{content}}');

        expect(result.unlocalizedImages).toBe(true);
        expect(result.pendingAssets).toBe(false);
    });

    it('does not count a non-image response as a completed local image', async () => {
        const service = new SyncService(makeSettings({ imageMode: 'local' }));
        const vault = new FakeVault();
        requestUrlMock.mockResolvedValue({
            status: 200,
            headers: { 'content-type': 'image/png', 'x-asset-status': 'READY' },
            arrayBuffer: new TextEncoder().encode('<html>not an image</html>').buffer,
        });

        const result = await service.renderToVault(vault as never, makeTask({
            note_markdown_content: '![cover](https://media.clip2md.cn/assets/task-101/cover.png)',
            source_markdown_content: null,
            asset_count: 1,
            asset_ready_count: 1,
        }), 'Clippings', '{{content}}');

        expect(result).toMatchObject({ pendingAssets: true, localizedAssetCount: 0 });
        expect(vault.paths()).not.toContainEqual(expect.stringMatching(/\/task-101\/.*\.png$/));
    });

    it('stores images in a selected Vault folder and links them from the note', async () => {
        const service = new SyncService(makeSettings({ imageFolder: 'Attachments/My Images' }));
        const vault = new FakeVault();
        requestUrlMock.mockResolvedValue({
            status: 200,
            headers: { 'content-type': 'image/png' },
            arrayBuffer: pngBytes(),
        });

        await service.renderToVault(vault as never, makeTask({
            note_markdown_content: '![cover](https://media.clip2md.cn/assets/task-101/cover.png)',
            source_markdown_content: null,
        }), 'Clippings/2026', '{{content}}');

        expect(vault.content('Attachments/My Images/task-101')).toBe('');
        expect(vault.paths()).toContainEqual(expect.stringMatching(/^Attachments\/My Images\/task-101\/.+\.png$/));
        expect(String(vault.content(service.getTaskFileMap()[101])))
            .toMatch(/!\[cover\]\(\.\.\/\.\.\/Attachments\/My%20Images\/task-101\/.+\.png\)/);
    });

    it('allows the Vault root as a selected image directory', async () => {
        const service = new SyncService(makeSettings({ imageFolder: '/' }));
        const vault = new FakeVault();
        requestUrlMock.mockResolvedValue({
            status: 200,
            headers: { 'content-type': 'image/png' },
            arrayBuffer: pngBytes(),
        });

        await service.renderToVault(vault as never, makeTask({
            note_markdown_content: '![cover](https://media.clip2md.cn/assets/task-101/cover.png)',
            source_markdown_content: null,
        }), 'Clippings', '{{content}}');

        expect(vault.content('task-101')).toBe('');
        expect(String(vault.content(service.getTaskFileMap()[101])))
            .toMatch(/!\[cover\]\(\.\.\/task-101\/.+\.png\)/);
    });

    it('uses a stable local filename when a CDN signature changes', async () => {
        const service = new SyncService(makeSettings({ imageMode: 'local' }));
        const vault = new FakeVault();
        requestUrlMock.mockResolvedValue({
            status: 200,
            headers: { 'content-type': 'image/png' },
            arrayBuffer: pngBytes(),
        });

        const firstTask = makeTask({
            note_markdown_content: '![cover](https://media.clip2md.cn/assets/task-101/cover.png?sign=old)',
            source_markdown_content: null,
        });
        const secondTask = {
            ...firstTask,
            note_markdown_content: '![cover](https://media.clip2md.cn/assets/task-101/cover.png?sign=new)',
        };

        await service.renderToVault(vault as never, firstTask, 'Clippings', '{{content}}');
        const firstAssetPath = vault.paths()
            .find(path => path.startsWith('Clippings/_assets/task-101/'));
        await service.renderToVault(vault as never, secondTask, 'Clippings', '{{content}}');
        const assetPaths = vault.paths()
            .filter(path => path.startsWith('Clippings/_assets/task-101/'));

        expect(firstAssetPath).toBeTruthy();
        expect(assetPaths).toEqual([firstAssetPath]);
    });

    it('removes Markdown and HTML images without downloading in disabled image mode', async () => {
        const service = new SyncService(makeSettings({ imageMode: 'disabled' }));
        const vault = new FakeVault();
        const task = makeTask({
            note_markdown_content: 'before\n\n![cover](https://media.clip2md.cn/assets/task-101/cover.png?sign=fresh)\n\n<img src="https://media.clip2md.cn/assets/task-101/inline.png">\n\nafter',
            source_markdown_content: 'source',
        });

        const result = await service.renderToVault(vault as never, task, 'Clippings', '{{content}}');

        const content = String(vault.content(service.getTaskFileMap()[101]));
        expect(content).toContain('before');
        expect(content).toContain('after');
        expect(content).toContain('source');
        expect(content).not.toContain('media.clip2md.cn');
        expect(content).not.toContain('![cover]');
        expect(content).not.toContain('<img');
        expect(result.unlocalizedImages).toBe(true);
        expect(requestUrlMock).not.toHaveBeenCalled();
    });

    it('escapes backslashes, quotes, and newlines in {{title}} and {{source}} frontmatter variables', async () => {
        const service = new SyncService(makeSettings({
            imageMode: 'disabled',
            frontmatterTemplate: '---\ntitle: "{{title}}"\nsource: "{{source}}"\ntags: {{tags}}\ntask_id: {{task_id}}\n---',
        }));
        const vault = new FakeVault();
        const task = makeTask({
            title: 'C:\\Users\\demo "quoted" \\"edge\\"\nsecond line',
            content_source: 'custom\\source "v1"\nline2',
            tags: [{ id: 1, name: 'Obsidian', source: 'USER', upstream_type: 'manual' }],
        });

        const result = await service.renderToVault(vault as never, task, 'Clippings', '{{content}}');
        const written = String(vault.content(result.filepath!));
        const frontmatterMatch = /^---\r?\n([\s\S]*?)\r?\n---/.exec(written);
        expect(frontmatterMatch).not.toBeNull();
        expect(parse(frontmatterMatch![1])).toMatchObject({
            title: 'C:\\Users\\demo "quoted" \\"edge\\"\nsecond line',
            source: 'custom\\source "v1"\nline2',
            tags: ['Obsidian'],
            task_id: task.id,
        });
    });

    it('validates single and daily frontmatter templates strictly and warns on unquoted free-text fields', () => {
        expect(validateFrontmatterTemplate('', 'single')).toEqual({ valid: true, message: '' });
        expect(validateFrontmatterTemplate(NEW_DEFAULT_FRONTMATTER_TEMPLATE, 'single')).toEqual({ valid: true, message: '' });
        expect(validateFrontmatterTemplate(DEFAULT_FRONTMATTER_TEMPLATE, 'single')).toEqual({ valid: true, message: '' });
        expect(validateFrontmatterTemplate(DEFAULT_DAILY_MERGE_FRONTMATTER_TEMPLATE, 'daily')).toEqual({ valid: true, message: '' });
        expect(validateFrontmatterTemplate('---\ntitle: "{{note_title}}"\ndate: {{source_date}}\nurl: {{url}}\ntags: {{tags}}\n---', 'single')).toEqual({ valid: true, message: '' });
        expect(validateFrontmatterTemplate('---\ntitle: "{{note_title}}"\n作者: {{local_author}}\n本地素材: {{local_assets}}\n---', 'single')).toEqual({ valid: true, message: '' });

        // Regression for real user issue: variable accidentally appended right after closing `---`.
        const trailingTags = `${NEW_DEFAULT_FRONTMATTER_TEMPLATE}{{tags}}`;
        expect(validateFrontmatterTemplate(trailingTags, 'single')).toMatchObject({
            valid: false,
            message: expect.stringContaining('单独一行的 ---'),
        });
        expect(validateFrontmatterTemplate('---\ntitle: "{{note_title}}"\n---\nextra\n---', 'single')).toMatchObject({
            valid: false,
            message: expect.stringContaining('不能包含单独一行的 ---'),
        });
        expect(validateFrontmatterTemplate('---\ntitle: "{{note_title}}"\ntags: "{{tags}}"\n---', 'single')).toMatchObject({
            valid: false,
            message: expect.stringContaining('数组变量'),
        });
        expect(validateFrontmatterTemplate('---\ntitle: "a"\ntitle: "b"\n---', 'single')).toMatchObject({
            valid: false,
            message: expect.stringContaining('重复的字段名'),
        });
        expect(validateFrontmatterTemplate('---\n标题："a"\n---', 'single')).toMatchObject({
            valid: false,
            message: expect.stringContaining('YAML 键值对'),
        });
        expect(validateFrontmatterTemplate('---\ntitle: "a"\nclip2md_local_author: "x"\n---', 'single')).toMatchObject({
            valid: false,
            message: expect.stringContaining('clip2md_local_author'),
        });
        expect(validateFrontmatterTemplate(`${DEFAULT_DAILY_MERGE_FRONTMATTER_TEMPLATE}{{tags}}`, 'daily')).toMatchObject({
            valid: false,
            message: expect.stringContaining('单独一行的 ---'),
        });

        // Non-blocking warning for unquoted free-text title or single-quoted array tags.
        expect(validateFrontmatterTemplate('---\ntitle: {{note_title}}\ntags: {{tags}}\n---', 'single')).toMatchObject({
            valid: true,
            warning: expect.stringContaining('双引号'),
        });
        expect(validateFrontmatterTemplate('---\ntitle: "{{note_title}}"\ntags: \'{{tags}}\'\n---', 'single')).toMatchObject({
            valid: true,
            warning: expect.stringContaining('单引号'),
        });
        expect(validateRenderedFrontmatter('---\ntitle: "ok"\n---["Obsidian"]', 'single')).toMatchObject({ valid: false });
    });

    it('refuses to create a new single or daily note when rendered frontmatter YAML is invalid', async () => {
        const brokenSingle = new SyncService(makeSettings({
            imageMode: 'disabled',
            frontmatterTemplate: `${NEW_DEFAULT_FRONTMATTER_TEMPLATE}{{tags}}`,
        }));
        const vault = new FakeVault();
        await expect(
            brokenSingle.renderToVault(vault as never, makeTask({ id: 43122, tags: [{ id: 1, name: 'Obsidian', source: 'USER', upstream_type: 'manual' }] }), 'Clippings', '{{content}}'),
        ).rejects.toThrow('单独一行的 ---');
        expect(vault.paths()).toEqual([]);

        const fragileUnquoted = new SyncService(makeSettings({
            imageMode: 'disabled',
            frontmatterTemplate: '---\ntitle: {{note_title}}\n---',
        }));
        const vault2 = new FakeVault();
        await expect(
            fragileUnquoted.renderToVault(vault2 as never, makeTask({ id: 43123, display_title: 'Obsidian: 完整流程' }), 'Clippings', '{{content}}'),
        ).rejects.toThrow('YAML 语法无效');
        expect(vault2.paths()).toEqual([]);

        const brokenDaily = new SyncService(makeSettings({
            imageMode: 'disabled',
            mergeMode: 'daily',
            dailyMergeFrontmatterTemplate: `${DEFAULT_DAILY_MERGE_FRONTMATTER_TEMPLATE}{{tags}}`,
        }));
        const vault3 = new FakeVault();
        await expect(
            brokenDaily.renderToVault(vault3 as never, makeTask({ id: 43124, content_source: 'wechat' }), 'Clippings', '{{content}}'),
        ).rejects.toThrow('单独一行的 ---');
        expect(vault3.paths()).toEqual([]);
    });

    it('preserves local single-note edits on cloud title update and backs up before authorized replacement', async () => {
        const settings = makeSettings({
            imageMode: 'disabled',
            filenameTemplate: '{{title}}',
            frontmatterTemplate: DEFAULT_FRONTMATTER_TEMPLATE,
        });
        const service = new SyncService(settings);
        const vault = new FakeVault();
        const task = makeTask({
            id: 5101,
            title: '原始标题',
            note_markdown_content: '## 智能笔记\n\n初始内容',
            source_markdown_content: '# 原文\n\n原始正文',
        });

        const first = await service.renderToVault(vault as never, task, 'Clippings', '{{content}}');
        expect(first.filepath).toBe('Clippings/原始标题.md');
        const originalText = String(vault.content(first.filepath!));
        const editedText = `${originalText.replace('初始内容', '初始内容\n\n手写摘要：重点结论')}\n\n## 我的批注\n\n手写批注内容`;
        await vault.modify(vault.getFileByPath(first.filepath!)!, editedText);

        // Cloud only updates the title; local summary & annotations must NOT be silently overwritten or renamed.
        const cloudUpdated = { ...task, title: '云端修改后的标题' };
        const blocked = await service.renderToVault(vault as never, cloudUpdated, 'Clippings', '{{content}}');
        expect(blocked.skipped).toBe(true);
        expect(blocked.localEditConflict).toBe(true);
        expect(blocked.filepath).toBe('Clippings/原始标题.md');
        expect(vault.content('Clippings/原始标题.md')).toBe(editedText);
        expect(vault.content('Clippings/云端修改后的标题.md')).toBeUndefined();
        expect(service.localEditConflict(5101)).toMatchObject({
            taskId: 5101,
            filepath: 'Clippings/原始标题.md',
            before: editedText,
            mode: 'single',
        });

        // After explicit confirmation, the original edited file is backed up and the cloud update is applied.
        service.authorizeNoteReplacement(5101, editedText);
        const applied = await service.renderToVault(vault as never, cloudUpdated, 'Clippings', '{{content}}');
        expect(applied.skipped).toBe(false);
        expect(applied.filepath).toBe('Clippings/云端修改后的标题.md');
        expect(String(vault.content(applied.filepath!))).toContain('title: "云端修改后的标题"');
        const backupPaths = vault.paths().filter(p => p.startsWith('.clip2md-note-backups/5101-'));
        expect(backupPaths).toHaveLength(1);
        expect(vault.content(backupPaths[0])).toBe(editedText);
    });

    it('preserves local daily-merge block edits on cloud title update and backs up before authorized replacement', async () => {
        const settings = makeSettings({
            mergeMode: 'daily',
            imageMode: 'disabled',
        });
        const service = new SyncService(settings);
        const vault = new FakeVault();
        const task = makeTask({
            id: 5102,
            title: '按日原标题',
            note_markdown_content: '初始按日内容',
            source_markdown_content: null,
        });

        const first = await service.renderToVault(vault as never, task, 'Clippings', '{{content}}');
        const filepath = first.filepath!;
        const initialDaily = String(vault.content(filepath));
        const editedDaily = initialDaily.replace('初始按日内容', '初始按日内容\n\n用户在按日块内的批注');
        await vault.modify(vault.getFileByPath(filepath)!, editedDaily);

        const cloudUpdated = { ...task, title: '按日新标题' };
        const blocked = await service.renderToVault(vault as never, cloudUpdated, 'Clippings', '{{content}}');
        expect(blocked.skipped).toBe(true);
        expect(blocked.localEditConflict).toBe(true);
        expect(vault.content(filepath)).toBe(editedDaily);
        const conflict = service.localEditConflict(5102);
        expect(conflict).toBeDefined();
        expect(conflict!.mode).toBe('daily');
        expect(conflict!.before).toContain('用户在按日块内的批注');

        service.authorizeNoteReplacement(5102, conflict!.before);
        const applied = await service.renderToVault(vault as never, cloudUpdated, 'Clippings', '{{content}}');
        expect(applied.skipped).toBe(false);
        expect(String(vault.content(filepath))).toContain('## 按日新标题');
        const backupPaths = vault.paths().filter(p => p.startsWith('.clip2md-note-backups/5102-'));
        expect(backupPaths).toHaveLength(1);
        expect(vault.content(backupPaths[0])).toBe(editedDaily);
    });

    it('allows cloud updates after local clip2md_local_* property edits without false conflicts', async () => {
        const settings = makeSettings({
            imageMode: 'disabled',
            frontmatterTemplate: DEFAULT_FRONTMATTER_TEMPLATE,
        });
        const service = new SyncService(settings);
        const vault = new FakeVault();
        const task = makeTask({ id: 5103, title: '属性测试', note_markdown_content: '正文一' });

        const first = await service.renderToVault(vault as never, task, 'Clippings', '{{content}}');
        const withLocalProp = String(vault.content(first.filepath!)).replace('---\n\n', 'clip2md_local_author: 本地作者\n---\n\n');
        await vault.modify(vault.getFileByPath(first.filepath!)!, withLocalProp);

        const updated = await service.renderToVault(vault as never, { ...task, note_markdown_content: '正文二' }, 'Clippings', '{{content}}');
        expect(updated.skipped).toBe(false);
        expect(updated.localEditConflict).toBeUndefined();
        const finalContent = String(vault.content(updated.filepath!));
        expect(finalContent).toContain('正文二');
        expect(finalContent).toContain('clip2md_local_author: 本地作者');
    });

    it('preserves both files and enters conflict handling when rename encounters a same-task duplicate with different body', async () => {
        const trashed: string[] = [];
        const fileManager = {
            trashFile: async (file: { path: string }) => {
                trashed.push(file.path);
                vault.remove(file.path);
            },
        };
        const settings = makeSettings({
            imageMode: 'disabled',
            filenameTemplate: '{{title}}',
            frontmatterTemplate: DEFAULT_FRONTMATTER_TEMPLATE,
        });
        const service = new SyncService(settings, fileManager as never);
        const vault = new FakeVault();
        const task = makeTask({
            id: 5104,
            title: '原稿标题',
            note_markdown_content: '## 智能笔记\n\n初始正文',
            source_markdown_content: null,
        });

        const first = await service.renderToVault(vault as never, task, 'Clippings', '{{content}}');
        expect(first.filepath).toBe('Clippings/原稿标题.md');
        const originalText = String(vault.content(first.filepath!));

        // Target path already holds an older unedited copy for the same task, while the original mapped file has handwritten notes.
        await vault.create('Clippings/云端新标题.md', originalText);
        const editedOriginal = `${originalText}\n\n## 我的批注\n\n绝对不能被移入回收站的手写笔记`;
        await vault.modify(vault.getFileByPath('Clippings/原稿标题.md')!, editedOriginal);

        const cloudRenamed = { ...task, title: '云端新标题' };
        const blocked = await service.renderToVault(vault as never, cloudRenamed, 'Clippings', '{{content}}');
        expect(blocked.skipped).toBe(true);
        expect(blocked.localEditConflict).toBe(true);
        expect(trashed).toEqual([]);
        expect(vault.content('Clippings/原稿标题.md')).toBe(editedOriginal);
        expect(vault.content('Clippings/云端新标题.md')).toBe(originalText);
        const conflict = service.localEditConflict(5104);
        expect(conflict).toBeDefined();
        expect(conflict!.before).toContain('绝对不能被移入回收站的手写笔记');

        // Explicit user confirmation backs up BOTH files, applies the cloud update to target,
        // and preserves the old copy on disk (never trashing it during merge).
        service.authorizeNoteReplacement(5104, conflict!.before, conflict!.proposed);
        const applied = await service.renderToVault(vault as never, cloudRenamed, 'Clippings', '{{content}}');
        expect(applied.skipped).toBe(false);
        expect(applied.filepath).toBe('Clippings/云端新标题.md');
        expect(trashed).toEqual([]);
        expect(vault.content('Clippings/原稿标题.md')).toBe(editedOriginal);
        expect(String(vault.content('Clippings/云端新标题.md'))).toContain('title: "云端新标题"');
        const backupPaths = vault.paths().filter(p => p.startsWith('.clip2md-note-backups/5104-'));
        expect(backupPaths).toHaveLength(2);
        const backupContents = backupPaths.map(p => vault.content(p));
        expect(backupContents).toContain(editedOriginal);
        expect(backupContents).toContain(originalText);
    });

    it('keeps original file, task mapping, and re-confirmable conflict when original is edited mid-merge', async () => {
        const trashed: string[] = [];
        const fileManager = {
            trashFile: async (file: { path: string }) => {
                trashed.push(file.path);
                vault.remove(file.path);
            },
        };
        const settings = makeSettings({
            imageMode: 'disabled',
            filenameTemplate: '{{title}}',
            frontmatterTemplate: DEFAULT_FRONTMATTER_TEMPLATE,
        });
        const service = new SyncService(settings, fileManager as never);
        const vault = new FakeVault();
        const task = makeTask({
            id: 5106,
            title: '合并原稿',
            note_markdown_content: '## 智能笔记\n\n初始正文',
            source_markdown_content: null,
        });

        const first = await service.renderToVault(vault as never, task, 'Clippings', '{{content}}');
        const originalText = String(vault.content(first.filepath!));
        await vault.create('Clippings/合并新标题.md', originalText);
        const editedOnce = `${originalText}\n\n## 第一轮批注`;
        await vault.modify(vault.getFileByPath('Clippings/合并原稿.md')!, editedOnce);

        const cloudRenamed = { ...task, title: '合并新标题' };
        const firstConflict = await service.renderToVault(vault as never, cloudRenamed, 'Clippings', '{{content}}');
        expect(firstConflict.localEditConflict).toBe(true);
        const conflict = service.localEditConflict(5106)!;

        // While target file is being updated during explicit merge, user writes a brand-new annotation in original.
        const origProcess = vault.process.bind(vault);
        const editedMidMerge = `${editedOnce}\n\n## 合并中途新增的关键批注`;
        vault.process = async (file, fn) => {
            const res = await origProcess(file, fn);
            if (file.path === 'Clippings/合并新标题.md') {
                await vault.modify(vault.getFileByPath('Clippings/合并原稿.md')!, editedMidMerge);
            }
            return res;
        };

        service.authorizeNoteReplacement(5106, conflict.before, conflict.proposed);
        const mergeResult = await service.renderToVault(vault as never, cloudRenamed, 'Clippings', '{{content}}');
        expect(mergeResult.skipped).toBe(true);
        expect(mergeResult.localEditConflict).toBe(true);
        expect(trashed).toEqual([]);
        expect(vault.content('Clippings/合并原稿.md')).toBe(editedMidMerge);
        // Task mapping must remain on the original path and conflict must remain populated for re-confirmation.
        expect(service.getTaskFileMap()[5106]).toBe('Clippings/合并原稿.md');
        const refreshedConflict = service.localEditConflict(5106);
        expect(refreshedConflict).toBeDefined();
        expect(refreshedConflict!.before).toContain('合并中途新增的关键批注');
        const backupContents = vault.paths()
            .filter(p => p.startsWith('.clip2md-note-backups/5106-'))
            .map(p => vault.content(p));
        expect(backupContents).toContain(editedMidMerge);
    });

    it('updates taskFileMap immediately after rename so a mid-write conflict keeps syncing under preventReimportAfterLocalRemoval', async () => {
        const settings = makeSettings({
            imageMode: 'disabled',
            filenameTemplate: '{{title}}',
            frontmatterTemplate: DEFAULT_FRONTMATTER_TEMPLATE,
            preventReimportAfterLocalRemoval: true,
        });
        const service = new SyncService(settings);
        const vault = new FakeVault();
        const task = makeTask({
            id: 5107,
            title: '旧标题',
            note_markdown_content: '## 智能笔记\n\n初始正文',
            source_markdown_content: null,
        });

        const first = await service.renderToVault(vault as never, task, 'Clippings', '{{content}}');
        expect(first.filepath).toBe('Clippings/旧标题.md');

        // Simulate user editing the note right AFTER rename succeeds, right BEFORE vault.process writes the updated body.
        const origRename = vault.rename.bind(vault);
        let injectedConcurrentEdit = false;
        vault.rename = async (file, newPath) => {
            await origRename(file, newPath);
            if (!injectedConcurrentEdit && newPath === 'Clippings/新标题.md') {
                injectedConcurrentEdit = true;
                const renamedText = String(vault.content(newPath));
                await vault.modify(
                    vault.getFileByPath(newPath)!,
                    `${renamedText}\n\n## 改名后并发写入的批注`,
                );
            }
        };

        const renamedTask = { ...task, title: '新标题', note_markdown_content: '## 智能笔记\n\n云端新正文' };
        const conflictRun = await service.renderToVault(vault as never, renamedTask, 'Clippings', '{{content}}');
        expect(conflictRun.skipped).toBe(true);
        expect(conflictRun.localEditConflict).toBe(true);
        expect(conflictRun.filepath).toBe('Clippings/新标题.md');
        expect(service.getTaskFileMap()[5107]).toBe('Clippings/新标题.md');
        expect(service.getPendingTaskIds()).toContain(5107);
        const conflict = service.localEditConflict(5107);
        expect(conflict).toBeDefined();
        expect(conflict!.filepath).toBe('Clippings/新标题.md');
        expect(conflict!.before).toContain('改名后并发写入的批注');

        // Next sync under preventReimportAfterLocalRemoval must NOT mistake the plugin's own rename for local deletion.
        const secondRun = await service.renderToVault(vault as never, renamedTask, 'Clippings', '{{content}}');
        expect(secondRun.ignoredLocally).toBeUndefined();
        expect(secondRun.localEditConflict).toBe(true);
        expect(service.getIgnoredTaskIds()).not.toContain(5107);

        // User approves replacing with cloud update after inspecting the conflict -> succeeds cleanly at the renamed path.
        service.authorizeNoteReplacement(5107, conflict!.before, conflict!.proposed);
        const resolved = await service.renderToVault(vault as never, renamedTask, 'Clippings', '{{content}}');
        expect(resolved.skipped).toBe(false);
        expect(resolved.filepath).toBe('Clippings/新标题.md');
        expect(String(vault.content('Clippings/新标题.md'))).toContain('云端新正文');
    });

    it('backs up and replaces a note with broken YAML frontmatter after user authorizes the previewed cloud update', async () => {
        const settings = makeSettings({
            imageMode: 'disabled',
            filenameTemplate: '{{title}}',
            frontmatterTemplate: DEFAULT_FRONTMATTER_TEMPLATE,
        });
        const service = new SyncService(settings);
        const vault = new FakeVault();
        const task = makeTask({
            id: 5108,
            title: 'YAML损坏测试',
            note_markdown_content: '## 智能笔记\n\n初始正文',
            source_markdown_content: null,
        });

        const first = await service.renderToVault(vault as never, task, 'Clippings', '{{content}}');
        const brokenNote = '---\ntitle: [unclosed\n---\n\n本地损坏 YAML 笔记正文\n<!-- biji-task-id:5108 -->';
        await vault.modify(vault.getFileByPath(first.filepath!)!, brokenNote);

        const cloudUpdated = { ...task, note_markdown_content: '## 智能笔记\n\n云端修复正文' };
        const blocked = await service.renderToVault(vault as never, cloudUpdated, 'Clippings', '{{content}}');
        expect(blocked.skipped).toBe(true);
        expect(blocked.localEditConflict).toBe(true);
        expect(blocked.reason).toContain('YAML');
        expect(vault.content(first.filepath!)).toBe(brokenNote);

        const conflict = service.localEditConflict(5108)!;
        expect(conflict.before).toBe(brokenNote);
        expect(conflict.proposed).toContain('云端修复正文');

        // Approving backup-and-replace must NOT loop on YAML parse failure; it backs up the broken file and applies cloud update.
        service.authorizeNoteReplacement(5108, conflict.before, conflict.proposed);
        const applied = await service.renderToVault(vault as never, cloudUpdated, 'Clippings', '{{content}}');
        expect(applied.skipped).toBe(false);
        expect(applied.localEditConflict).toBeUndefined();
        expect(String(vault.content(first.filepath!))).toContain('云端修复正文');
        const backups = vault.paths()
            .filter(p => p.startsWith('.clip2md-note-backups/5108-'))
            .map(p => vault.content(p));
        expect(backups).toContain(brokenNote);
    });

    it('never overwrites locally modified image attachments when note body hits a local-edit conflict', async () => {
        const remotePng = pngBytes();
        const editedPng = new Uint8Array([...new Uint8Array(pngBytes()), 0x41, 0x42, 0x43]).buffer;
        const assetUrl = '/api/v1/assets/5109?signature=sig1';
        requestUrlMock.mockResolvedValue({
            status: 200,
            headers: { 'content-type': 'image/png' },
            arrayBuffer: remotePng,
        });

        const settings = makeSettings({
            imageMode: 'local',
            filenameTemplate: '{{title}}',
            frontmatterTemplate: DEFAULT_FRONTMATTER_TEMPLATE,
        });
        const service = new SyncService(settings);
        const vault = new FakeVault();
        const task = makeTask({
            id: 5109,
            title: '图片冲突保护',
            note_markdown_content: `## 智能笔记\n\n![插图](${assetUrl})`,
            source_markdown_content: null,
            assets: [{ id: 5109, url: assetUrl, status: 'READY' }],
        });

        const first = await service.renderToVault(vault as never, task, 'Clippings', '{{content}}');
        expect(first.skipped).toBe(false);
        const firstNote = String(vault.content(first.filepath!));
        const originalImagePath = vault.paths().find(p => p.endsWith('.png'))!;
        expect(originalImagePath).toBeDefined();

        // User edits BOTH the note body AND annotates/replaces the local image attachment.
        const editedNote = `${firstNote}\n\n## 我的批注\n\n保留我的图片和批注`;
        await vault.modify(vault.getFileByPath(first.filepath!)!, editedNote);
        await vault.modifyBinary(vault.getFileByPath(originalImagePath)!, editedPng);

        const cloudUpdated = {
            ...task,
            title: '图片冲突保护',
            note_markdown_content: `## 智能笔记\n\n云端新正文\n\n![插图](${assetUrl})`,
        };
        const conflictResult = await service.renderToVault(vault as never, cloudUpdated, 'Clippings', '{{content}}');
        expect(conflictResult.skipped).toBe(true);
        expect(conflictResult.localEditConflict).toBe(true);
        // Both local note AND locally edited image at originalImagePath MUST remain completely intact!
        expect(vault.content(first.filepath!)).toBe(editedNote);
        expect(new Uint8Array(vault.content(originalImagePath) as ArrayBuffer)).toEqual(new Uint8Array(editedPng));

        const pngPaths = vault.paths().filter(p => p.endsWith('.png'));
        expect(pngPaths.length).toBe(2);
        const siblingPath = pngPaths.find(p => p !== originalImagePath)!;
        expect(new Uint8Array(vault.content(siblingPath) as ArrayBuffer)).toEqual(new Uint8Array(remotePng));

        // When user authorizes cloud update, note switches reference to the sibling path while edited original stays untouched.
        const conflict = service.localEditConflict(5109)!;
        service.authorizeNoteReplacement(5109, conflict.before, conflict.proposed);
        const applied = await service.renderToVault(vault as never, cloudUpdated, 'Clippings', '{{content}}');
        expect(applied.skipped).toBe(false);
        expect(String(vault.content(first.filepath!))).toContain(siblingPath.split('/').pop()!);
        expect(new Uint8Array(vault.content(originalImagePath) as ArrayBuffer)).toEqual(new Uint8Array(editedPng));
    });

    it('preserves old duplicate copy during automatic sync even if edited mid-write, and binds authorization to previewed cloud version', async () => {
        const trashed: string[] = [];
        const fileManager = {
            trashFile: async (file: { path: string }) => {
                trashed.push(file.path);
                vault.remove(file.path);
            },
        };
        const settings = makeSettings({
            imageMode: 'disabled',
            filenameTemplate: '{{title}}',
            frontmatterTemplate: DEFAULT_FRONTMATTER_TEMPLATE,
        });
        const service = new SyncService(settings, fileManager as never);
        const vault = new FakeVault();
        const task = makeTask({
            id: 5105,
            title: '并发原稿',
            note_markdown_content: '## 智能笔记\n\n初始正文',
            source_markdown_content: null,
        });

        const first = await service.renderToVault(vault as never, task, 'Clippings', '{{content}}');
        const originalText = String(vault.content(first.filepath!));
        // Create an identical target copy for the same task.
        await vault.create('Clippings/并发新标题.md', originalText);

        // Simulate user editing the old mapped file WHILE target file is being processed.
        const origProcess = vault.process.bind(vault);
        const freshAnnotation = `${originalText}\n\n## 刚写入的新批注`;
        vault.process = async (file, fn) => {
            const res = await origProcess(file, fn);
            if (file.path === 'Clippings/并发新标题.md') {
                await vault.modify(vault.getFileByPath('Clippings/并发原稿.md')!, freshAnnotation);
            }
            return res;
        };

        const renamed = await service.renderToVault(vault as never, { ...task, title: '并发新标题' }, 'Clippings', '{{content}}');
        expect(renamed.skipped).toBe(false);
        expect(trashed).toEqual([]);
        expect(vault.content('Clippings/并发原稿.md')).toBe(freshAnnotation);

        // Now verify preview-bound cloud authorization: editing local note triggers conflict, and if cloud changes again
        // after preview, the stale authorization MUST be rejected instead of silently applying an unpreviewed version.
        const targetEdited = `${String(vault.content('Clippings/并发新标题.md'))}\n\n本地手写`;
        await vault.modify(vault.getFileByPath('Clippings/并发新标题.md')!, targetEdited);
        const conflictResult = await service.renderToVault(
            vault as never,
            { ...task, title: '并发新标题', note_markdown_content: '## 智能笔记\n\n云端版本 V2' },
            'Clippings',
            '{{content}}',
        );
        expect(conflictResult.localEditConflict).toBe(true);
        const conflict = service.localEditConflict(5105)!;
        service.authorizeNoteReplacement(5105, conflict.before, conflict.proposed);

        const staleCloudAttempt = await service.renderToVault(
            vault as never,
            { ...task, title: '并发新标题', note_markdown_content: '## 智能笔记\n\n云端版本 V3（未预览）' },
            'Clippings',
            '{{content}}',
        );
        expect(staleCloudAttempt.skipped).toBe(true);
        expect(staleCloudAttempt.localEditConflict).toBe(true);
        expect(vault.content('Clippings/并发新标题.md')).toBe(targetEdited);
        expect(service.localEditConflict(5105)?.proposed).toContain('云端版本 V3（未预览）');
    });

    it('merges only writer-produced pendingTaskIds, collisionTaskIds, and ignoredTaskIds deltas on renderToVault completion', async () => {
        const settings = makeSettings({
            imageMode: 'disabled',
            filenameTemplate: '{{title}}',
            frontmatterTemplate: DEFAULT_FRONTMATTER_TEMPLATE,
            preventReimportAfterLocalRemoval: true,
        });
        const service = new SyncService(settings);
        const vault = new FakeVault();

        // Seed unmanaged file so Task 5202 triggers collisionTaskIds.add(5202) during renderToVault.
        await vault.create('Clippings/碰撞笔记.md', '# 用户文件');
        service.markPending(5201);

        let createStartedResolve!: () => void;
        const createStarted = new Promise<void>(resolve => {
            createStartedResolve = resolve;
        });
        let releaseCreate!: () => void;
        const origCreate = vault.create.bind(vault);
        vault.create = async (path, data) => {
            if (path.includes('碰撞笔记')) {
                createStartedResolve();
                await new Promise<void>(resolve => {
                    releaseCreate = resolve;
                });
            }
            return origCreate(path, data);
        };

        const task5202 = makeTask({
            id: 5202,
            title: '碰撞笔记',
            note_markdown_content: '## 智能笔记\n\n正文',
            source_markdown_content: null,
        });
        const writePromise = service.renderToVault(vault as never, task5202, 'Clippings', '{{content}}');
        await createStarted;

        // While Task 5202 is mid-write, concurrently remove 5201 (e.g. "保留本地修改"), add 5209, and mark 5210 ignored.
        service.removePending(5201);
        service.markPending(5209);
        service.markIgnored(5210);

        releaseCreate();
        const res = await writePromise;
        expect(res.skipped).toBe(false);

        // Concurrent mutations to live queues must survive, AND Task 5202's collision delta must be preserved.
        expect(service.getPendingTaskIds()).toEqual([5209]);
        expect(service.getIgnoredTaskIds()).toEqual([5210]);
        expect(service['collisionTaskIds'].has(5202)).toBe(true);

        // Also verify writer.markIgnored(taskId) delta removes only that task without restoring concurrently removed IDs.
        service.markPending(5202);
        service.markPending(5211);
        vault.remove(res.filepath!);
        let readStartedResolve!: () => void;
        const readStarted = new Promise<void>(resolve => {
            readStartedResolve = resolve;
        });
        let releaseRead!: () => void;
        const origVerify = service.verifyTaskFile.bind(service);
        const verifySpy = vi.spyOn(SyncService.prototype, 'verifyTaskFile').mockImplementationOnce(async function (this: SyncService, v, id) {
            readStartedResolve();
            await new Promise<void>(resolve => {
                releaseRead = resolve;
            });
            return origVerify.call(this, v, id);
        });
        const ignorePromise = service.renderToVault(vault as never, task5202, 'Clippings', '{{content}}');
        await readStarted;

        service.removePending(5211);
        releaseRead();
        const ignoredRes = await ignorePromise;
        verifySpy.mockRestore();

        expect(ignoredRes.ignoredLocally).toBe(true);
        expect(service.getPendingTaskIds()).toEqual([5209]);
        expect(service.getIgnoredTaskIds()).toEqual([5210, 5202]);
    });

    it('records version-keyed keepLocalEditConflict for single and daily notes, preserves local edits for same cloud version, and alerts on newer cloud version', async () => {
        // --- Single note ---
        const singleSettings = makeSettings({
            imageMode: 'disabled',
            filenameTemplate: '{{title}}',
            frontmatterTemplate: DEFAULT_FRONTMATTER_TEMPLATE,
        });
        const singleService = new SyncService(singleSettings);
        const vault = new FakeVault();
        const singleV1 = makeTask({
            id: 5301,
            title: '版本保留单篇测试',
            note_markdown_content: '## 智能笔记\n\n云端初版',
            source_markdown_content: null,
        });
        const first = await singleService.renderToVault(vault as never, singleV1, 'Clippings', '{{content}}');
        const singlePath = first.filepath!;
        const locallyEdited = `${String(vault.content(singlePath))}\n\n## 我的本地批注`;
        await vault.modify(vault.getFileByPath(singlePath)!, locallyEdited);

        const singleV2 = { ...singleV1, note_markdown_content: '## 智能笔记\n\n云端第二版' };
        const conflictV2 = await singleService.renderToVault(vault as never, singleV2, 'Clippings', '{{content}}');
        expect(conflictV2.localEditConflict).toBe(true);
        const v2Conflict = singleService.localEditConflict(5301)!;
        expect(v2Conflict.proposedHash).toMatch(/^[a-f0-9]{64}$/);

        // Choose keep-local for V2.
        singleService.markPending(5301);
        expect(singleService.keepLocalEditConflict(5301, v2Conflict.proposedHash)).toBe(true);
        expect(singleService.localEditConflict(5301)).toBeUndefined();
        expect(singleService.getPendingTaskIds()).not.toContain(5301);
        expect(singleService.getKeptLocalConflictVersions()[5301]).toBe(v2Conflict.proposedHash);

        // Even if the user also adds a local YAML property and V2 is re-delivered (e.g. via pending queue or incremental sync),
        // it must stay silently kept without re-raising localEditConflict.
        const withLocalProp = locallyEdited.replace(/^---\n/, '---\nmy_local_note: "keep"\n');
        await vault.modify(vault.getFileByPath(singlePath)!, withLocalProp);
        singleService.markPending(5301);
        const sameVersionRetry = await singleService.renderToVault(vault as never, singleV2, 'Clippings', '{{content}}');
        expect(sameVersionRetry.skipped).toBe(true);
        expect(sameVersionRetry.keptLocalModification).toBe(true);
        expect(sameVersionRetry.localEditConflict).toBeUndefined();
        expect(singleService.localEditConflict(5301)).toBeUndefined();
        expect(singleService.getPendingTaskIds()).not.toContain(5301);
        expect(vault.content(singlePath)).toBe(withLocalProp);

        // When cloud produces V3 (new content hash), conflict MUST re-open and clear stale kept version.
        const singleV3 = { ...singleV1, note_markdown_content: '## 智能笔记\n\n云端第三版' };
        const conflictV3 = await singleService.renderToVault(vault as never, singleV3, 'Clippings', '{{content}}');
        expect(conflictV3.skipped).toBe(true);
        expect(conflictV3.localEditConflict).toBe(true);
        expect(conflictV3.keptLocalModification).toBeUndefined();
        expect(singleService.getKeptLocalConflictVersions()[5301]).toBeUndefined();
        const v3Conflict = singleService.localEditConflict(5301)!;
        expect(v3Conflict.proposedHash).not.toBe(v2Conflict.proposedHash);

        // Stale V2 modal click must NOT dismiss or overwrite the newer V3 conflict.
        singleService.markPending(5301);
        expect(singleService.keepLocalEditConflict(5301, v2Conflict.proposedHash)).toBe(false);
        expect(singleService.localEditConflict(5301)?.proposedHash).toBe(v3Conflict.proposedHash);
        expect(singleService.getPendingTaskIds()).toContain(5301);

        // Authorizing V3 clears keptLocalConflictVersions and applies update cleanly.
        singleService.authorizeNoteReplacement(5301, v3Conflict.before, v3Conflict.proposed);
        const applied = await singleService.renderToVault(vault as never, singleV3, 'Clippings', '{{content}}');
        expect(applied.skipped).toBe(false);
        expect(String(vault.content(singlePath))).toContain('云端第三版');
        expect(singleService.getKeptLocalConflictVersions()).toEqual({});

        // --- Daily merge note ---
        const dailySettings = makeSettings({
            imageMode: 'disabled',
            mergeMode: 'daily',
        });
        const dailyService = new SyncService(dailySettings);
        const dailyV1 = makeTask({
            id: 5302,
            content_source: 'wechat',
            title: '按日合并保留测试',
            note_markdown_content: '## 智能笔记\n\n按日初版',
            source_markdown_content: null,
        });
        const dailyFirst = await dailyService.renderToVault(vault as never, dailyV1, 'Clippings', '{{content}}');
        const dailyPath = dailyFirst.filepath!;
        const editedDaily = String(vault.content(dailyPath)).replace('按日初版', '按日初版（本地已改）');
        await vault.modify(vault.getFileByPath(dailyPath)!, editedDaily);

        const dailyV2 = { ...dailyV1, note_markdown_content: '## 智能笔记\n\n按日云端第二版' };
        const dailyConflictV2 = await dailyService.renderToVault(vault as never, dailyV2, 'Clippings', '{{content}}');
        expect(dailyConflictV2.localEditConflict).toBe(true);
        const dailyV2Hash = dailyService.localEditConflict(5302)!.proposedHash;
        expect(dailyService.keepLocalEditConflict(5302, dailyV2Hash)).toBe(true);

        const dailySameRetry = await dailyService.renderToVault(vault as never, dailyV2, 'Clippings', '{{content}}');
        expect(dailySameRetry.skipped).toBe(true);
        expect(dailySameRetry.keptLocalModification).toBe(true);
        expect(dailySameRetry.localEditConflict).toBeUndefined();
        expect(vault.content(dailyPath)).toBe(editedDaily);

        const dailyV3 = { ...dailyV1, note_markdown_content: '## 智能笔记\n\n按日云端第三版' };
        const dailyConflictV3 = await dailyService.renderToVault(vault as never, dailyV3, 'Clippings', '{{content}}');
        expect(dailyConflictV3.localEditConflict).toBe(true);
        expect(dailyService.getKeptLocalConflictVersions()[5302]).toBeUndefined();
        const dailyV3Info = dailyService.localEditConflict(5302)!;
        dailyService.authorizeNoteReplacement(5302, dailyV3Info.before, dailyV3Info.proposed);
        const dailyApplied = await dailyService.renderToVault(vault as never, dailyV3, 'Clippings', '{{content}}');
        expect(dailyApplied.skipped).toBe(false);
        expect(String(vault.content(dailyPath))).toContain('按日云端第三版');
    });

    it('delta-merges keptLocalConflictVersions during concurrent renderToVault and clears it on API key switch', async () => {
        const settings = makeSettings({
            apiKey: 'key-account-1',
            imageMode: 'disabled',
            filenameTemplate: '{{title}}',
            frontmatterTemplate: DEFAULT_FRONTMATTER_TEMPLATE,
        });
        const service = new SyncService(settings);
        const vault = new FakeVault();
        service.setKeptLocalConflictVersions({ 5403: 'existing-kept-hash' });

        let createStartedResolve!: () => void;
        const createStarted = new Promise<void>(resolve => {
            createStartedResolve = resolve;
        });
        let releaseCreate!: () => void;
        const origCreate = vault.create.bind(vault);
        vault.create = async (path, data) => {
            if (path.includes('并发写入任务')) {
                createStartedResolve();
                await new Promise<void>(resolve => {
                    releaseCreate = resolve;
                });
            }
            return origCreate(path, data);
        };

        const taskWriting = makeTask({
            id: 5402,
            title: '并发写入任务',
            note_markdown_content: '正文',
            source_markdown_content: null,
        });
        const writePromise = service.renderToVault(vault as never, taskWriting, 'Clippings', '{{content}}');
        await createStarted;

        // While Task 5402 is mid-write:
        // 1) User chooses keep-local for Task 5401.
        // 2) User authorizes replacement for Task 5403 (clearing its kept-local entry).
        service.keepLocalEditConflict(5401, 'hash-5401-v2');
        service.authorizeNoteReplacement(5403, 'before', 'proposed');

        releaseCreate();
        await writePromise;

        // Both concurrent mutations MUST survive renderToVault's finally delta-merge!
        expect(service.getKeptLocalConflictVersions()).toEqual({ 5401: 'hash-5401-v2' });

        // Mutating apiKey in place and calling updateSettings MUST clear keptLocalConflictVersions.
        settings.apiKey = 'key-account-2';
        service.updateSettings(settings);
        expect(service.getKeptLocalConflictVersions()).toEqual({});
    });

    it('computes a stable cloud version key invariant to rotating signed URLs and volatile metadata, while sensitive to real cloud updates', async () => {
        const service = new SyncService(makeSettings({
            imageMode: 'local',
            filenameTemplate: '{{title}}',
            frontmatterTemplate: DEFAULT_FRONTMATTER_TEMPLATE,
        }));
        const baseTask = makeTask({
            id: 5500,
            title: '云端版本稳定性测试',
            ack_token: 'ack-token-1',
            updated_at: '2026-12-13T05:00:00Z',
            note_markdown_content: [
                '## 智能笔记',
                '',
                '![CDN图](https://media.clip2md.cn/assets/u1/pic1.png?sign=1700000000-r1-0-aaa)',
                '![API图](/api/v1/assets/42?signature=sig-aaa)',
                '![TOS图](https://bucket.tos-cn-beijing.volces.com/u1/pic2.png?X-Tos-Algorithm=TOS4-HMAC-SHA256&X-Tos-Date=20261213T010000Z&X-Tos-Expires=3600&X-Tos-Signature=tos-111)',
                '![外链图](https://cdn.example.com/pic3.jpg?w=640&sig=ext-1&expires=1000&token=tok-1)',
                '<img src="https://bucket.tos-cn-beijing.volces.com/u1/pic4.png?X-Tos-Date=20261213T010000Z&amp;X-Tos-Signature=tos-html-1" alt="html" />',
                '',
                '![引用图][img-ref]',
                '',
                '[img-ref]: https://media.clip2md.cn/assets/u1/pic5.png?sign=1700000000-r5-0-eee',
            ].join('\n'),
            source_markdown_content: '原文 ![原图](https://media.clip2md.cn/assets/u1/src1.png?sign=1700000000-s1-0-111)',
            local_values: { local_author: 'Alice', local_cover: 'cover.png' },
            ack_scope: {
                version: 2,
                content_mode: 'full',
                image_mode: 'local',
                required_assets: [
                    {
                        id: 42,
                        url: 'https://media.clip2md.cn/assets/u1/pic1.png?sign=1700000000-r1-0-aaa',
                        original_url: 'https://cdn.example.com/orig.png?token=t1&w=640',
                        status: 'READY',
                    },
                ],
            },
        });

        const rotatedTask: SyncTask = {
            ...baseTask,
            ack_token: 'ack-token-2',
            updated_at: '2026-12-13T06:00:00Z',
            note_markdown_content: [
                '## 智能笔记',
                '',
                '![CDN图](https://media.clip2md.cn/assets/u1/pic1.png?sign=1700000600-r2-0-bbb)',
                '![API图](https://api.clip2md.cn/api/v1/assets/42?signature=sig-bbb)',
                '![TOS图](https://bucket.tos-cn-beijing.volces.com/u1/pic2.png?X-Tos-Algorithm=TOS4-HMAC-SHA256&X-Tos-Date=20261213T020000Z&X-Tos-Expires=3600&X-Tos-Signature=tos-222)',
                '![外链图](https://cdn.example.com/pic3.jpg?token=tok-2&expires=2000&sig=ext-2&w=640)',
                '<img src="https://bucket.tos-cn-beijing.volces.com/u1/pic4.png?X-Tos-Date=20261213T020000Z&amp;X-Tos-Signature=tos-html-2" alt="html" />',
                '',
                '![引用图][img-ref]',
                '',
                '[img-ref]: https://media.clip2md.cn/assets/u1/pic5.png?sign=1700000600-r6-0-fff',
            ].join('\n'),
            source_markdown_content: '原文 ![原图](https://media.clip2md.cn/assets/u1/src1.png?sign=1700000600-s2-0-222)',
            local_values: { local_cover: 'cover.png', local_author: 'Alice' },
            ack_scope: {
                version: 2,
                content_mode: 'full',
                image_mode: 'local',
                required_assets: [
                    {
                        id: 42,
                        url: 'https://media.clip2md.cn/assets/u1/pic1.png?sign=1700000600-r2-0-bbb',
                        original_url: 'https://cdn.example.com/orig.png?w=640&token=t2',
                        status: 'READY',
                    },
                ],
            },
        };

        const baseKey = await service.computeCloudVersionKey(baseTask, 'single', '{{content}}');
        const rotatedKey = await service.computeCloudVersionKey(rotatedTask, 'single', '{{content}}');
        expect(baseKey).toMatch(/^[a-f0-9]{64}$/);
        expect(rotatedKey).toBe(baseKey);

        // Real cloud updates MUST change the key:
        const editedMarkdownKey = await service.computeCloudVersionKey(
            { ...baseTask, note_markdown_content: `${baseTask.note_markdown_content}\n补充段落` },
            'single',
            '{{content}}',
        );
        const editedTitleKey = await service.computeCloudVersionKey(
            { ...baseTask, title: '云端修改后的新标题' },
            'single',
            '{{content}}',
        );
        const editedLocalValuesKey = await service.computeCloudVersionKey(
            { ...baseTask, local_values: { local_author: 'Bob', local_cover: 'cover.png' } },
            'single',
            '{{content}}',
        );
        const replacedImagePathKey = await service.computeCloudVersionKey(
            {
                ...baseTask,
                note_markdown_content: baseTask.note_markdown_content!.replace('pic1.png', 'pic1-replaced.png'),
            },
            'single',
            '{{content}}',
        );
        const replacedAssetIdKey = await service.computeCloudVersionKey(
            {
                ...baseTask,
                note_markdown_content: baseTask.note_markdown_content!.replace('/api/v1/assets/42', '/api/v1/assets/43'),
            },
            'single',
            '{{content}}',
        );
        const changedMeaningfulQueryKey = await service.computeCloudVersionKey(
            {
                ...baseTask,
                note_markdown_content: baseTask.note_markdown_content!.replace('w=640', 'w=1280'),
            },
            'single',
            '{{content}}',
        );

        expect(editedMarkdownKey).not.toBe(baseKey);
        expect(editedTitleKey).not.toBe(baseKey);
        expect(editedLocalValuesKey).not.toBe(baseKey);
        expect(replacedImagePathKey).not.toBe(baseKey);
        expect(replacedAssetIdKey).not.toBe(baseKey);
        expect(changedMeaningfulQueryKey).not.toBe(baseKey);
    });

    it('keeps "保留本地修改" suppressed in single-note mode when image downloads fail with 503 or presigned URLs rotate, and re-alerts on a real cloud update', async () => {
        const settings = makeSettings({
            imageMode: 'local',
            filenameTemplate: '{{title}}',
            frontmatterTemplate: DEFAULT_FRONTMATTER_TEMPLATE,
        });
        const service = new SyncService(settings);
        const vault = new FakeVault();

        const v1 = makeTask({
            id: 5501,
            title: '图片503保留测试',
            note_markdown_content: '## 智能笔记\n\n第一版正文\n\n![配图](https://media.clip2md.cn/assets/5501-a.png?sign=1000-r1-0-aaa)',
            source_markdown_content: null,
            ack_scope: {
                version: 2,
                content_mode: 'full',
                image_mode: 'local',
                required_assets: [
                    { id: 55010, url: 'https://media.clip2md.cn/assets/5501-a.png?sign=1000-r1-0-aaa', status: 'READY' },
                ],
            },
        });

        requestUrlMock.mockResolvedValue({
            status: 200,
            headers: { 'content-type': 'image/png', 'x-asset-status': 'READY' },
            arrayBuffer: pngBytes(),
        });

        // Initial sync writes V1 cleanly and localizes the hosted image.
        const initial = await service.renderToVault(vault as never, v1, 'Clippings', '{{content}}');
        expect(initial.skipped).toBe(false);
        expect(initial.localizedAssetCount).toBe(1);
        expect(requestUrlMock).toHaveBeenCalledTimes(1);
        const notePath = initial.filepath!;

        // User edits local note.
        const locallyEdited = `${String(vault.content(notePath))}\n\n## 我的本地重要修改`;
        await vault.modify(vault.getFileByPath(notePath)!, locallyEdited);

        // Sync #1: Cloud produces V2 (images succeed with 200 OK) -> triggers conflict.
        requestUrlMock.mockClear();
        const v2Sign1: SyncTask = {
            ...v1,
            note_content_version: 2,
            note_markdown_content: [
                '## 智能笔记',
                '',
                '第二版云端正文',
                '',
                '![配图](https://media.clip2md.cn/assets/5501-b.png?sign=2000-r1-0-bbb)',
                '![TOS图](https://bucket.tos-cn-beijing.volces.com/assets/5501-tos.png?X-Tos-Date=20261213T010000Z&X-Tos-Expires=3600&X-Tos-Signature=sig-1)',
            ].join('\n'),
            ack_scope: {
                version: 2,
                content_mode: 'full',
                image_mode: 'local',
                required_assets: [
                    { id: 55011, url: 'https://media.clip2md.cn/assets/5501-b.png?sign=2000-r1-0-bbb', status: 'READY' },
                ],
            },
        };
        const conflict1 = await service.renderToVault(vault as never, v2Sign1, 'Clippings', '{{content}}');
        expect(requestUrlMock).toHaveBeenCalledTimes(1);
        expect(conflict1.skipped).toBe(true);
        expect(conflict1.localEditConflict).toBe(true);
        const v2Conflict = service.localEditConflict(5501)!;
        expect(v2Conflict.proposedHash).toBe(await service.computeCloudVersionKey(v2Sign1, 'single', '{{content}}'));

        // User chooses "保留本地修改".
        service.markPending(5501);
        expect(service.keepLocalEditConflict(5501, v2Conflict.proposedHash)).toBe(true);
        expect(service.getKeptLocalConflictVersions()[5501]).toBe(v2Conflict.proposedHash);

        // Sync #2: Exact same cloud version V2, but presigned query params rotated AND image server returns 503!
        requestUrlMock.mockReset();
        requestUrlMock.mockResolvedValue({
            status: 503,
            headers: {},
            arrayBuffer: new ArrayBuffer(0),
        });
        const v2Rotated: SyncTask = {
            ...v2Sign1,
            note_markdown_content: [
                '## 智能笔记',
                '',
                '第二版云端正文',
                '',
                '![配图](https://media.clip2md.cn/assets/5501-b.png?sign=3000-r2-0-ccc)',
                '![TOS图](https://bucket.tos-cn-beijing.volces.com/assets/5501-tos.png?X-Tos-Date=20261213T020000Z&X-Tos-Expires=3600&X-Tos-Signature=sig-2)',
            ].join('\n'),
            ack_scope: {
                version: 2,
                content_mode: 'full',
                image_mode: 'local',
                required_assets: [
                    { id: 55011, url: 'https://media.clip2md.cn/assets/5501-b.png?sign=3000-r2-0-ccc', status: 'READY' },
                ],
            },
        };
        const retry503 = await service.renderToVault(vault as never, v2Rotated, 'Clippings', '{{content}}');
        expect(retry503.skipped).toBe(true);
        expect(retry503.keptLocalModification).toBe(true);
        expect(retry503.localEditConflict).toBeUndefined();
        expect(retry503.pendingAssets).toBe(false);
        expect(retry503.failedAssets).toBe(false);
        expect(retry503.unlocalizedImages).toBe(false);
        expect(service.localEditConflict(5501)).toBeUndefined();
        expect(service.getKeptLocalConflictVersions()[5501]).toBe(v2Conflict.proposedHash);
        expect(service.getPendingTaskIds()).toEqual([]);
        expect(vault.content(notePath)).toBe(locallyEdited);
        expect(requestUrlMock).not.toHaveBeenCalled();

        // Sync #3: Images recover (200 OK) for the exact same cloud version -> STILL stays suppressed!
        requestUrlMock.mockReset();
        requestUrlMock.mockResolvedValue({
            status: 200,
            headers: { 'content-type': 'image/png', 'x-asset-status': 'READY' },
            arrayBuffer: pngBytes(),
        });
        const retry200 = await service.renderToVault(vault as never, v2Sign1, 'Clippings', '{{content}}');
        expect(retry200.skipped).toBe(true);
        expect(retry200.keptLocalModification).toBe(true);
        expect(retry200.localEditConflict).toBeUndefined();
        expect(service.getKeptLocalConflictVersions()[5501]).toBe(v2Conflict.proposedHash);
        expect(vault.content(notePath)).toBe(locallyEdited);

        // Sync #4: Genuinely NEW cloud version (replaced image asset identity) -> conflict DOES trigger again!
        const v3NewAsset: SyncTask = {
            ...v2Sign1,
            note_markdown_content: v2Sign1.note_markdown_content!.replace('5501-b.png', '5501-c.png'),
            ack_scope: {
                version: 2,
                content_mode: 'full',
                image_mode: 'local',
                required_assets: [
                    { id: 55012, url: 'https://media.clip2md.cn/assets/5501-c.png?sign=4000-r3-0-ddd', status: 'READY' },
                ],
            },
        };
        const conflictV3 = await service.renderToVault(vault as never, v3NewAsset, 'Clippings', '{{content}}');
        expect(requestUrlMock).toHaveBeenCalledTimes(1);
        expect(conflictV3.skipped).toBe(true);
        expect(conflictV3.localEditConflict).toBe(true);
        expect(conflictV3.keptLocalModification).toBeUndefined();
        expect(service.getKeptLocalConflictVersions()[5501]).toBeUndefined();
        expect(service.localEditConflict(5501)?.proposedHash).not.toBe(v2Conflict.proposedHash);
    });

    it('keeps "保留本地修改" suppressed even if the initial conflict sync itself hit 503 and a later sync succeeds with 200 OK', async () => {
        const settings = makeSettings({
            imageMode: 'local',
            filenameTemplate: '{{title}}',
            frontmatterTemplate: DEFAULT_FRONTMATTER_TEMPLATE,
        });
        const service = new SyncService(settings);
        const vault = new FakeVault();

        const v1 = makeTask({
            id: 5502,
            title: '首次冲突503测试',
            note_markdown_content: '## 智能笔记\n\n第一版正文',
            source_markdown_content: null,
        });
        const first = await service.renderToVault(vault as never, v1, 'Clippings', '{{content}}');
        const notePath = first.filepath!;
        const locallyEdited = `${String(vault.content(notePath))}\n\n本地批注`;
        await vault.modify(vault.getFileByPath(notePath)!, locallyEdited);

        const v2: SyncTask = {
            ...v1,
            note_content_version: 2,
            note_markdown_content: '## 智能笔记\n\n第二版含图\n\n![图](https://media.clip2md.cn/assets/5502.png?sign=100-aaa)',
        };

        // Sync #1 hits 503 during image download -> conflict modal opens with stable cloudVersionKey!
        requestUrlMock.mockResolvedValue({ status: 503, headers: {}, arrayBuffer: new ArrayBuffer(0) });
        const conflictOn503 = await service.renderToVault(vault as never, v2, 'Clippings', '{{content}}');
        expect(requestUrlMock).toHaveBeenCalledTimes(1);
        expect(conflictOn503.localEditConflict).toBe(true);
        expect(conflictOn503.pendingAssets).toBe(true);
        const hashFrom503 = service.localEditConflict(5502)!.proposedHash;
        expect(hashFrom503).toBe(await service.computeCloudVersionKey(v2, 'single', '{{content}}'));

        // User chooses "保留本地修改".
        expect(service.keepLocalEditConflict(5502, hashFrom503)).toBe(true);

        // Sync #2 succeeds with 200 OK and rotated sign -> STILL stays suppressed!
        requestUrlMock.mockReset();
        requestUrlMock.mockResolvedValue({
            status: 200,
            headers: { 'content-type': 'image/png', 'x-asset-status': 'READY' },
            arrayBuffer: pngBytes(),
        });
        const v2Rotated: SyncTask = {
            ...v2,
            note_markdown_content: '## 智能笔记\n\n第二版含图\n\n![图](https://media.clip2md.cn/assets/5502.png?sign=200-bbb)',
        };
        const retry = await service.renderToVault(vault as never, v2Rotated, 'Clippings', '{{content}}');
        expect(retry.skipped).toBe(true);
        expect(retry.keptLocalModification).toBe(true);
        expect(retry.localEditConflict).toBeUndefined();
        expect(retry.pendingAssets).toBe(false);
        expect(service.getKeptLocalConflictVersions()[5502]).toBe(hashFrom503);
        expect(vault.content(notePath)).toBe(locallyEdited);
    });

    it('keeps "保留本地修改" suppressed in daily-merge mode across transient image 503 and rotated presigned URLs, and re-alerts on a genuinely new cloud version', async () => {
        const settings = makeSettings({
            imageMode: 'local',
            mergeMode: 'daily',
        });
        const service = new SyncService(settings);
        const vault = new FakeVault();

        const dailyV1 = makeTask({
            id: 5503,
            content_source: 'wechat',
            title: '按日图片503测试',
            note_markdown_content: '## 智能笔记\n\n按日初版\n\n![图](https://media.clip2md.cn/assets/5503-a.png?sign=100-aaa)',
            source_markdown_content: null,
        });

        requestUrlMock.mockResolvedValue({
            status: 200,
            headers: { 'content-type': 'image/png', 'x-asset-status': 'READY' },
            arrayBuffer: pngBytes(),
        });
        const first = await service.renderToVault(vault as never, dailyV1, 'Clippings', '{{content}}');
        expect(first.localizedAssetCount).toBe(1);
        expect(requestUrlMock).toHaveBeenCalledTimes(1);
        const dailyPath = first.filepath!;
        const editedDaily = String(vault.content(dailyPath)).replace('按日初版', '按日初版（本地编辑）');
        await vault.modify(vault.getFileByPath(dailyPath)!, editedDaily);

        // Sync #1: Cloud updates to V2 (image download 200 OK) -> conflict triggers.
        requestUrlMock.mockClear();
        const dailyV2: SyncTask = {
            ...dailyV1,
            note_content_version: 2,
            note_markdown_content: '## 智能笔记\n\n按日云端第二版\n\n![图](https://media.clip2md.cn/assets/5503-b.png?sign=200-bbb)',
        };
        const conflictV2 = await service.renderToVault(vault as never, dailyV2, 'Clippings', '{{content}}');
        expect(requestUrlMock).toHaveBeenCalledTimes(1);
        expect(conflictV2.localEditConflict).toBe(true);
        const dailyV2Hash = service.localEditConflict(5503)!.proposedHash;
        expect(dailyV2Hash).toBe(await service.computeCloudVersionKey(dailyV2, 'daily', '{{content}}'));

        // User chooses "保留本地修改".
        expect(service.keepLocalEditConflict(5503, dailyV2Hash)).toBe(true);

        // Sync #2: Same cloud version V2 with rotated sign + transient 503 image error!
        requestUrlMock.mockReset();
        requestUrlMock.mockResolvedValue({ status: 503, headers: {}, arrayBuffer: new ArrayBuffer(0) });
        const dailyV2Rotated: SyncTask = {
            ...dailyV2,
            note_markdown_content: '## 智能笔记\n\n按日云端第二版\n\n![图](https://media.clip2md.cn/assets/5503-b.png?sign=300-ccc)',
        };
        const retry503 = await service.renderToVault(vault as never, dailyV2Rotated, 'Clippings', '{{content}}');
        expect(retry503.skipped).toBe(true);
        expect(retry503.keptLocalModification).toBe(true);
        expect(retry503.localEditConflict).toBeUndefined();
        expect(retry503.pendingAssets).toBe(false);
        expect(retry503.failedAssets).toBe(false);
        expect(retry503.unlocalizedImages).toBe(false);
        expect(service.getKeptLocalConflictVersions()[5503]).toBe(dailyV2Hash);
        expect(vault.content(dailyPath)).toBe(editedDaily);
        expect(requestUrlMock).not.toHaveBeenCalled();

        // Sync #3: Images recover (200 OK) for same cloud version -> STILL suppressed!
        requestUrlMock.mockResolvedValue({
            status: 200,
            headers: { 'content-type': 'image/png', 'x-asset-status': 'READY' },
            arrayBuffer: pngBytes(),
        });
        const retry200 = await service.renderToVault(vault as never, dailyV2, 'Clippings', '{{content}}');
        expect(retry200.skipped).toBe(true);
        expect(retry200.keptLocalModification).toBe(true);
        expect(retry200.localEditConflict).toBeUndefined();
        expect(service.getKeptLocalConflictVersions()[5503]).toBe(dailyV2Hash);

        // Sync #4: Genuinely new cloud version V3 -> conflict DOES re-trigger!
        const dailyV3: SyncTask = {
            ...dailyV2,
            note_content_version: 3,
            note_markdown_content: '## 智能笔记\n\n按日云端第三版\n\n![图](https://media.clip2md.cn/assets/5503-b.png?sign=400-ddd)',
        };
        const conflictV3 = await service.renderToVault(vault as never, dailyV3, 'Clippings', '{{content}}');
        expect(requestUrlMock).toHaveBeenCalledTimes(1);
        expect(conflictV3.skipped).toBe(true);
        expect(conflictV3.localEditConflict).toBe(true);
        expect(conflictV3.keptLocalModification).toBeUndefined();
        expect(service.getKeptLocalConflictVersions()[5503]).toBeUndefined();
        expect(service.localEditConflict(5503)?.proposedHash).not.toBe(dailyV2Hash);
    });

    it('applies authorized single-note replacement on first follow-up when 503 image download recovers to 200 OK, while still guarding local and cloud changes', async () => {
        const settings = makeSettings({
            imageMode: 'local',
            filenameTemplate: '{{title}}',
            frontmatterTemplate: DEFAULT_FRONTMATTER_TEMPLATE,
        });
        const service = new SyncService(settings);
        const vault = new FakeVault();

        const v1 = makeTask({
            id: 5504,
            title: '确认覆盖图片恢复测试',
            note_markdown_content: '## 智能笔记\n\n第一版正文',
            source_markdown_content: null,
        });
        const first = await service.renderToVault(vault as never, v1, 'Clippings', '{{content}}');
        const notePath = first.filepath!;
        const locallyEdited = `${String(vault.content(notePath))}\n\n## 本地手写笔记`;
        await vault.modify(vault.getFileByPath(notePath)!, locallyEdited);

        const v2Sign1: SyncTask = {
            ...v1,
            note_content_version: 2,
            note_markdown_content: '## 智能笔记\n\n云端第二版正文\n\n![配图](https://media.clip2md.cn/assets/5504-v2.png?sign=100-aaa)',
            ack_scope: {
                version: 2,
                content_mode: 'full',
                image_mode: 'local',
                required_assets: [
                    { id: 55041, url: 'https://media.clip2md.cn/assets/5504-v2.png?sign=100-aaa', status: 'READY' },
                ],
            },
        };
        const v2Rotated: SyncTask = {
            ...v2Sign1,
            note_markdown_content: '## 智能笔记\n\n云端第二版正文\n\n![配图](https://media.clip2md.cn/assets/5504-v2.png?sign=200-bbb)',
            ack_scope: {
                version: 2,
                content_mode: 'full',
                image_mode: 'local',
                required_assets: [
                    { id: 55041, url: 'https://media.clip2md.cn/assets/5504-v2.png?sign=200-bbb', status: 'READY' },
                ],
            },
        };

        // Sync #1: Image download transiently fails with 503 -> local-edit conflict records stable proposedHash.
        requestUrlMock.mockResolvedValue({ status: 503, headers: {}, arrayBuffer: new ArrayBuffer(0) });
        const conflict503 = await service.renderToVault(vault as never, v2Sign1, 'Clippings', '{{content}}');
        expect(conflict503.skipped).toBe(true);
        expect(conflict503.localEditConflict).toBe(true);
        expect(conflict503.pendingAssets).toBe(true);
        const conflict = service.localEditConflict(5504)!;
        expect(conflict.proposed).toContain('图片仍在处理中');
        expect(conflict.proposed).not.toContain('.png)');
        expect(conflict.proposedHash).toBe(await service.computeCloudVersionKey(v2Sign1, 'single', '{{content}}'));

        // Guard 1 (local edit after confirm): modifying local file again MUST reject authorization and re-prompt.
        service.authorizeNoteReplacement(5504, conflict.before, conflict.proposed, conflict.proposedHash);
        const locallyEditedAgain = `${locallyEdited}\n\n确认后又追加的本地修改`;
        await vault.modify(vault.getFileByPath(notePath)!, locallyEditedAgain);
        requestUrlMock.mockResolvedValue({
            status: 200,
            headers: { 'content-type': 'image/png', 'x-asset-status': 'READY' },
            arrayBuffer: pngBytes(),
        });
        const blockedByLocalEdit = await service.renderToVault(vault as never, v2Rotated, 'Clippings', '{{content}}');
        expect(blockedByLocalEdit.skipped).toBe(true);
        expect(blockedByLocalEdit.localEditConflict).toBe(true);
        expect(vault.content(notePath)).toBe(locallyEditedAgain);
        expect(service.localEditConflict(5504)?.before).toBe(locallyEditedAgain);

        // Guard 2 (genuine cloud edit after confirm): cloud V3 MUST reject V2 authorization and re-prompt.
        requestUrlMock.mockResolvedValue({ status: 503, headers: {}, arrayBuffer: new ArrayBuffer(0) });
        const conflictAgain503 = await service.renderToVault(vault as never, v2Sign1, 'Clippings', '{{content}}');
        expect(conflictAgain503.localEditConflict).toBe(true);
        const refreshedConflict = service.localEditConflict(5504)!;
        service.authorizeNoteReplacement(
            5504,
            refreshedConflict.before,
            refreshedConflict.proposed,
            refreshedConflict.proposedHash,
        );
        requestUrlMock.mockResolvedValue({
            status: 200,
            headers: { 'content-type': 'image/png', 'x-asset-status': 'READY' },
            arrayBuffer: pngBytes(),
        });
        const v3Changed: SyncTask = {
            ...v2Rotated,
            note_content_version: 3,
            note_markdown_content: '## 智能笔记\n\n云端第三版未预览正文\n\n![配图](https://media.clip2md.cn/assets/5504-v2.png?sign=300-ccc)',
        };
        const blockedByCloudEdit = await service.renderToVault(vault as never, v3Changed, 'Clippings', '{{content}}');
        expect(blockedByCloudEdit.skipped).toBe(true);
        expect(blockedByCloudEdit.localEditConflict).toBe(true);
        expect(vault.content(notePath)).toBe(locallyEditedAgain);
        expect(service.localEditConflict(5504)?.proposed).toContain('云端第三版未预览正文');

        // Happy path: Sync #1 hits 503 -> confirm with proposedHash -> Sync #2 gets same V2 (rotated sign) + 200 OK -> applies cleanly!
        requestUrlMock.mockResolvedValue({ status: 503, headers: {}, arrayBuffer: new ArrayBuffer(0) });
        const finalConflict503 = await service.renderToVault(vault as never, v2Sign1, 'Clippings', '{{content}}');
        expect(finalConflict503.localEditConflict).toBe(true);
        const approvedConflict = service.localEditConflict(5504)!;
        service.authorizeNoteReplacement(
            5504,
            approvedConflict.before,
            approvedConflict.proposed,
            approvedConflict.proposedHash,
        );
        requestUrlMock.mockResolvedValue({
            status: 200,
            headers: { 'content-type': 'image/png', 'x-asset-status': 'READY' },
            arrayBuffer: pngBytes(),
        });
        const applied = await service.renderToVault(vault as never, v2Rotated, 'Clippings', '{{content}}');
        expect(applied.skipped).toBe(false);
        expect(applied.localEditConflict).toBeUndefined();
        expect(applied.pendingAssets).toBe(false);
        expect(applied.localizedAssetCount).toBe(1);
        expect(service.localEditConflict(5504)).toBeUndefined();
        const finalText = String(vault.content(notePath));
        expect(finalText).toContain('云端第二版正文');
        expect(finalText).toMatch(/!\[配图\]\([^\n]+\.png\)/);
        expect(finalText).not.toContain('图片仍在处理中');
        const backups = vault.paths()
            .filter(p => p.startsWith('.clip2md-note-backups/5504-'))
            .map(p => vault.content(p));
        expect(backups).toContain(locallyEditedAgain);
    });

    it('applies authorized broken-YAML and duplicate-copy replacements across 503 -> 200 OK image recovery using proposedHash', async () => {
        const settings = makeSettings({
            imageMode: 'local',
            filenameTemplate: '{{title}}',
            frontmatterTemplate: DEFAULT_FRONTMATTER_TEMPLATE,
        });
        const service = new SyncService(settings);
        const vault = new FakeVault();

        // 1) Broken YAML branch
        const yamlTaskV1 = makeTask({
            id: 5505,
            title: 'YAML图片恢复测试',
            note_markdown_content: '## 智能笔记\n\n初始正文',
            source_markdown_content: null,
        });
        const yamlFirst = await service.renderToVault(vault as never, yamlTaskV1, 'Clippings', '{{content}}');
        const brokenNote = '---\ntitle: [broken\n---\n\n本地损坏 YAML 正文\n<!-- biji-task-id:5505 -->';
        await vault.modify(vault.getFileByPath(yamlFirst.filepath!)!, brokenNote);

        const yamlV2Sign1: SyncTask = {
            ...yamlTaskV1,
            note_content_version: 2,
            note_markdown_content: '## 智能笔记\n\nYAML 修复后正文\n\n![图](https://media.clip2md.cn/assets/5505.png?sign=10-a)',
        };
        const yamlV2Rotated: SyncTask = {
            ...yamlV2Sign1,
            note_markdown_content: '## 智能笔记\n\nYAML 修复后正文\n\n![图](https://media.clip2md.cn/assets/5505.png?sign=20-b)',
        };
        requestUrlMock.mockResolvedValue({ status: 503, headers: {}, arrayBuffer: new ArrayBuffer(0) });
        const yamlConflictRun = await service.renderToVault(vault as never, yamlV2Sign1, 'Clippings', '{{content}}');
        expect(yamlConflictRun.localEditConflict).toBe(true);
        const yamlConflict = service.localEditConflict(5505)!;
        service.authorizeNoteReplacement(5505, yamlConflict.before, yamlConflict.proposed, yamlConflict.proposedHash);

        requestUrlMock.mockResolvedValue({
            status: 200,
            headers: { 'content-type': 'image/png', 'x-asset-status': 'READY' },
            arrayBuffer: pngBytes(),
        });
        const yamlApplied = await service.renderToVault(vault as never, yamlV2Rotated, 'Clippings', '{{content}}');
        expect(yamlApplied.skipped).toBe(false);
        expect(yamlApplied.localEditConflict).toBeUndefined();
        expect(String(vault.content(yamlFirst.filepath!))).toContain('YAML 修复后正文');
        expect(String(vault.content(yamlFirst.filepath!))).toMatch(/!\[图\]\([^\n]+\.png\)/);

        // 2) Duplicate-copy merge branch
        const dupV1 = makeTask({
            id: 5506,
            title: '副本原名',
            note_markdown_content: '## 智能笔记\n\n初始副本正文',
            source_markdown_content: null,
        });
        const dupFirst = await service.renderToVault(vault as never, dupV1, 'Clippings', '{{content}}');
        const dupOriginal = String(vault.content(dupFirst.filepath!));
        await vault.create('Clippings/副本新名.md', dupOriginal);
        await vault.modify(vault.getFileByPath('Clippings/副本原名.md')!, `${dupOriginal}\n\n原稿批注`);

        const dupV2Sign1: SyncTask = {
            ...dupV1,
            title: '副本新名',
            note_content_version: 2,
            note_markdown_content: '## 智能笔记\n\n副本云端新正文\n\n![副本图](https://media.clip2md.cn/assets/5506.png?sign=10-a)',
        };
        const dupV2Rotated: SyncTask = {
            ...dupV2Sign1,
            note_markdown_content: '## 智能笔记\n\n副本云端新正文\n\n![副本图](https://media.clip2md.cn/assets/5506.png?sign=20-b)',
        };
        requestUrlMock.mockResolvedValue({ status: 503, headers: {}, arrayBuffer: new ArrayBuffer(0) });
        const dupConflictRun = await service.renderToVault(vault as never, dupV2Sign1, 'Clippings', '{{content}}');
        expect(dupConflictRun.localEditConflict).toBe(true);
        const dupConflict = service.localEditConflict(5506)!;
        service.authorizeNoteReplacement(5506, dupConflict.before, dupConflict.proposed, dupConflict.proposedHash);

        requestUrlMock.mockResolvedValue({
            status: 200,
            headers: { 'content-type': 'image/png', 'x-asset-status': 'READY' },
            arrayBuffer: pngBytes(),
        });
        const dupApplied = await service.renderToVault(vault as never, dupV2Rotated, 'Clippings', '{{content}}');
        expect(dupApplied.skipped).toBe(false);
        expect(dupApplied.localEditConflict).toBeUndefined();
        expect(dupApplied.filepath).toBe('Clippings/副本新名.md');
        expect(String(vault.content('Clippings/副本新名.md'))).toContain('副本云端新正文');
        expect(String(vault.content('Clippings/副本新名.md'))).toMatch(/!\[副本图\]\([^\n]+\.png\)/);
    });

    it('applies authorized daily-merge replacement on first follow-up when 503 image download recovers to 200 OK, while still guarding local and cloud changes', async () => {
        const settings = makeSettings({
            imageMode: 'local',
            mergeMode: 'daily',
        });
        const service = new SyncService(settings);
        const vault = new FakeVault();

        const dailyV1 = makeTask({
            id: 5507,
            content_source: 'wechat',
            title: '按日确认覆盖恢复测试',
            note_markdown_content: '## 智能笔记\n\n按日初版正文',
            source_markdown_content: null,
        });
        const first = await service.renderToVault(vault as never, dailyV1, 'Clippings', '{{content}}');
        const dailyPath = first.filepath!;
        const editedDaily = String(vault.content(dailyPath)).replace('按日初版正文', '按日初版正文（本地已改）');
        await vault.modify(vault.getFileByPath(dailyPath)!, editedDaily);

        const dailyV2Sign1: SyncTask = {
            ...dailyV1,
            note_content_version: 2,
            note_markdown_content: '## 智能笔记\n\n按日云端第二版\n\n![按日图](https://media.clip2md.cn/assets/5507-v2.png?sign=100-aaa)',
        };
        const dailyV2Rotated: SyncTask = {
            ...dailyV2Sign1,
            note_markdown_content: '## 智能笔记\n\n按日云端第二版\n\n![按日图](https://media.clip2md.cn/assets/5507-v2.png?sign=200-bbb)',
        };

        // Sync #1: 503 during image download -> conflict recorded with stable proposedHash.
        requestUrlMock.mockResolvedValue({ status: 503, headers: {}, arrayBuffer: new ArrayBuffer(0) });
        const conflict503 = await service.renderToVault(vault as never, dailyV2Sign1, 'Clippings', '{{content}}');
        expect(conflict503.skipped).toBe(true);
        expect(conflict503.localEditConflict).toBe(true);
        const dailyConflict = service.localEditConflict(5507)!;
        expect(dailyConflict.mode).toBe('daily');
        expect(dailyConflict.proposed).toContain('图片仍在处理中');
        expect(dailyConflict.proposedHash).toBe(await service.computeCloudVersionKey(dailyV2Sign1, 'daily', '{{content}}'));

        // Guard 1 (local edit after confirm): editing daily block again MUST re-prompt.
        service.authorizeNoteReplacement(5507, dailyConflict.before, dailyConflict.proposed, dailyConflict.proposedHash);
        const editedDailyAgain = editedDaily.replace('本地已改', '本地二次修改');
        await vault.modify(vault.getFileByPath(dailyPath)!, editedDailyAgain);
        requestUrlMock.mockResolvedValue({
            status: 200,
            headers: { 'content-type': 'image/png', 'x-asset-status': 'READY' },
            arrayBuffer: pngBytes(),
        });
        const blockedByLocal = await service.renderToVault(vault as never, dailyV2Rotated, 'Clippings', '{{content}}');
        expect(blockedByLocal.skipped).toBe(true);
        expect(blockedByLocal.localEditConflict).toBe(true);
        expect(vault.content(dailyPath)).toBe(editedDailyAgain);

        // Guard 2 (genuine cloud edit after confirm): cloud V3 MUST reject V2 authorization.
        requestUrlMock.mockResolvedValue({ status: 503, headers: {}, arrayBuffer: new ArrayBuffer(0) });
        await service.renderToVault(vault as never, dailyV2Sign1, 'Clippings', '{{content}}');
        const refreshed = service.localEditConflict(5507)!;
        service.authorizeNoteReplacement(5507, refreshed.before, refreshed.proposed, refreshed.proposedHash);
        requestUrlMock.mockResolvedValue({
            status: 200,
            headers: { 'content-type': 'image/png', 'x-asset-status': 'READY' },
            arrayBuffer: pngBytes(),
        });
        const dailyV3: SyncTask = {
            ...dailyV2Rotated,
            note_content_version: 3,
            note_markdown_content: '## 智能笔记\n\n按日云端第三版未预览\n\n![按日图](https://media.clip2md.cn/assets/5507-v2.png?sign=300-ccc)',
        };
        const blockedByCloud = await service.renderToVault(vault as never, dailyV3, 'Clippings', '{{content}}');
        expect(blockedByCloud.skipped).toBe(true);
        expect(blockedByCloud.localEditConflict).toBe(true);
        expect(vault.content(dailyPath)).toBe(editedDailyAgain);
        expect(service.localEditConflict(5507)?.proposed).toContain('按日云端第三版未预览');

        // Happy path: 503 conflict -> confirm with proposedHash -> 200 OK follow-up with rotated sign -> applies cleanly!
        requestUrlMock.mockResolvedValue({ status: 503, headers: {}, arrayBuffer: new ArrayBuffer(0) });
        const readyConflictRun = await service.renderToVault(vault as never, dailyV2Sign1, 'Clippings', '{{content}}');
        expect(readyConflictRun.localEditConflict).toBe(true);
        const approvedDaily = service.localEditConflict(5507)!;
        service.authorizeNoteReplacement(5507, approvedDaily.before, approvedDaily.proposed, approvedDaily.proposedHash);
        requestUrlMock.mockResolvedValue({
            status: 200,
            headers: { 'content-type': 'image/png', 'x-asset-status': 'READY' },
            arrayBuffer: pngBytes(),
        });
        const applied = await service.renderToVault(vault as never, dailyV2Rotated, 'Clippings', '{{content}}');
        expect(applied.skipped).toBe(false);
        expect(applied.localEditConflict).toBeUndefined();
        expect(applied.pendingAssets).toBe(false);
        expect(applied.localizedAssetCount).toBe(1);
        expect(service.localEditConflict(5507)).toBeUndefined();
        const finalDaily = String(vault.content(dailyPath));
        expect(finalDaily).toContain('按日云端第二版');
        expect(finalDaily).toMatch(/!\[按日图\]\([^\n]+\.png\)/);
        expect(finalDaily).not.toContain('图片仍在处理中');
        const backups = vault.paths()
            .filter(p => p.startsWith('.clip2md-note-backups/5507-'))
            .map(p => vault.content(p));
        expect(backups).toContain(editedDailyAgain);
    });

    it('does not download unrendered note images when syncing source-only mode without ack_scope', async () => {
        const vault = new FakeVault();
        const service = new SyncService(makeSettings({
            syncContentMode: 'source',
            imageMode: 'local',
        }));
        requestUrlMock.mockResolvedValue({
            status: 200,
            headers: { 'content-type': 'image/png', 'x-asset-status': 'READY' },
            arrayBuffer: pngBytes(),
        });
        const task = makeTask({
            id: 62555,
            ack_scope: undefined,
            note_markdown_content: '![note-only](https://media.clip2md.cn/assets/note-only.png)',
            source_markdown_content: '![src-only](https://media.clip2md.cn/assets/src-only.png)',
        });
        const result = await service.renderToVault(vault as never, task, 'Clippings', '{{content}}');
        expect(result.skipped).toBe(false);
        expect(result.localizedAssetCount).toBe(1);
        const downloaded = vault.paths().filter(p => p.startsWith('Clippings/_assets/task-62555/'));
        expect(downloaded).toHaveLength(1);
        expect(requestUrlMock).toHaveBeenCalledTimes(1);
        expect(requestUrlMock.mock.calls[0][0].url).toContain('src-only.png');
    });

    it('protects legacy empty-slot proofs and non-empty managed media slots against silent replacement or removal while honoring kept-local decisions', async () => {
        const vault = new FakeVault();
        const template = '<!-- clip2md-local-variable:v1:62601:local_media:0 --><!-- /clip2md-local-variable:62601:local_media:0 -->\n\n{{content}}';
        const service = new SyncService(makeSettings({
            template,
            syncContentMode: 'note',
            imageMode: 'remote',
        }));
        const taskV1 = makeTask({
            id: 62601,
            note_content_version: 1,
            note_markdown_content: '第一版云端智能笔记',
        });
        const first = await service.renderToVault(vault as never, taskV1, 'Clippings', template);
        expect(first.skipped).toBe(false);
        const notePath = first.filepath!;
        const initialContent = String(vault.content(notePath));
        const originalEmptyProof = service.getNoteContentProofs()[62601].contentHash;

        // 1) Legacy pre-1.0.62 note: stored proof is empty-slot hash while disk has local_media.
        // Because empty-slot stripping cannot distinguish plugin write from manual video swap,
        // cloud updates MUST NOT auto-bypass conflict protection or silently rewrite the proof.
        const legacyWithMedia = initialContent.replace(
            '<!-- clip2md-local-variable:v1:62601:local_media:0 --><!-- /clip2md-local-variable:62601:local_media:0 -->',
            '<!-- clip2md-local-variable:v1:62601:local_media:0 -->\n\n![[Clippings/_local/62601/62601-video-abc123.mp4]]\n\n<!-- /clip2md-local-variable:62601:local_media:0 -->',
        );
        await vault.create(notePath, legacyWithMedia);

        const taskV2 = makeTask({
            id: 62601,
            note_content_version: 2,
            note_markdown_content: '第二版云端智能笔记',
        });
        const legacyConflict = await service.renderToVault(vault as never, taskV2, 'Clippings', template);
        expect(legacyConflict.skipped).toBe(true);
        expect(legacyConflict.localEditConflict).toBe(true);
        expect(String(vault.content(notePath))).toBe(legacyWithMedia);
        expect(service.getNoteContentProofs()[62601].contentHash).toBe(originalEmptyProof);

        // 1b) If the user keeps local for V2 (e.g., #67328), subsequent V2 syncs honor kept-local
        // without touching the note or clearing keptLocalConflictVersions.
        const v2Conflict = service.localEditConflict(62601)!;
        expect(service.keepLocalEditConflict(62601, v2Conflict.proposedHash)).toBe(true);
        const keptRetry = await service.renderToVault(vault as never, taskV2, 'Clippings', template);
        expect(keptRetry.keptLocalModification).toBe(true);
        expect(String(vault.content(notePath))).toBe(legacyWithMedia);
        expect(service.hasKeptLocalConflict(62601)).toBe(true);

        // 2) Once the note has an EXACT verified proof including local_media:
        service.clearKeptLocalConflict(62601);
        const refreshed = await service.refreshNoteProofAfterPluginWrite(62601, notePath, initialContent, legacyWithMedia, 'single');
        expect(refreshed).toBe(true);
        // 2a) Cloud update keeping local_media unchanged succeeds cleanly and preserves the embed.
        const cleanV2 = await service.renderToVault(vault as never, taskV2, 'Clippings', template);
        expect(cleanV2.skipped).toBe(false);
        expect(cleanV2.localEditConflict).toBeUndefined();
        const afterV2 = String(vault.content(notePath));
        expect(afterV2).toContain('第二版云端智能笔记');
        expect(afterV2).toContain('![[Clippings/_local/62601/62601-video-abc123.mp4]]');

        // 2b) Even with exact proof match, cloud candidate REPLACING non-empty local_media MUST conflict.
        const taskV3Replace = makeTask({
            id: 62601,
            note_content_version: 3,
            note_markdown_content: '第三版云端智能笔记',
            local_values: { local_media: ['Clippings/_local/62601/different-video.mp4'] },
        });
        const replaceTemplate = '{{local_media}}\n\n{{content}}';
        // Put the exact slot index 0 content from taskV2 and ensure exact proof matches
        const conflictReplace = await service.renderToVault(vault as never, taskV3Replace, 'Clippings', template.replace(
            '<!-- clip2md-local-variable:v1:62601:local_media:0 --><!-- /clip2md-local-variable:62601:local_media:0 -->',
            '<!-- clip2md-local-variable:v1:62601:local_media:0 -->\n\n![[Clippings/_local/62601/different-video.mp4]]\n\n<!-- /clip2md-local-variable:62601:local_media:0 -->',
        ));
        expect(conflictReplace.skipped).toBe(true);
        expect(conflictReplace.localEditConflict).toBe(true);
        expect(String(vault.content(notePath))).toContain('![[Clippings/_local/62601/62601-video-abc123.mp4]]');
        expect(String(vault.content(notePath))).not.toContain('different-video.mp4');

        // 2c) Even with exact proof match, cloud candidate REMOVING non-empty local_media slot MUST conflict.
        const conflictRemove = await service.renderToVault(vault as never, makeTask({
            id: 62601,
            note_content_version: 4,
            note_markdown_content: '第四版（模板移除媒体槽）',
        }), 'Clippings', '{{content}}');
        expect(conflictRemove.skipped).toBe(true);
        expect(conflictRemove.localEditConflict).toBe(true);
        expect(String(vault.content(notePath))).toContain('![[Clippings/_local/62601/62601-video-abc123.mp4]]');
        void replaceTemplate;

        // 2d) Manual edit inside or outside slot also conflicts cleanly.
        const manualSwap = afterV2.replace(
            '![[Clippings/_local/62601/62601-video-abc123.mp4]]',
            '![[manual/user-picked.mp4]]',
        );
        await vault.create(notePath, manualSwap);
        const conflictManual = await service.renderToVault(vault as never, makeTask({
            id: 62601,
            note_content_version: 5,
            note_markdown_content: '第五版',
        }), 'Clippings', template);
        expect(conflictManual.skipped).toBe(true);
        expect(conflictManual.localEditConflict).toBe(true);
        expect(String(vault.content(notePath))).toContain('![[manual/user-picked.mp4]]');
    });

    it('rejects daily-merge cloud updates that replace or remove non-empty managed media slots and strips code-block task markers in mapped verification', async () => {
        const vault = new FakeVault();
        const template = '<!-- clip2md-local-variable:v1:62609:local_media:0 --><!-- /clip2md-local-variable:62609:local_media:0 -->\n\n{{content}}';
        const service = new SyncService(makeSettings({
            mergeMode: 'daily',
            template,
            syncContentMode: 'note',
            imageMode: 'remote',
        }));
        const taskV1 = makeTask({
            id: 62609,
            content_source: 'wechat',
            note_content_version: 1,
            note_markdown_content: '按日第一版',
        });
        const first = await service.renderToVault(vault as never, taskV1, 'Clippings', template);
        expect(first.skipped).toBe(false);
        const dailyPath = first.filepath!;
        const initial = String(vault.content(dailyPath));
        const withMedia = initial.replace(
            '<!-- clip2md-local-variable:v1:62609:local_media:0 --><!-- /clip2md-local-variable:62609:local_media:0 -->',
            '<!-- clip2md-local-variable:v1:62609:local_media:0 -->\n\n![[_local/62609/orig.mp4]]\n\n<!-- /clip2md-local-variable:62609:local_media:0 -->',
        );
        await vault.create(dailyPath, withMedia);
        expect(await service.refreshNoteProofAfterPluginWrite(62609, dailyPath, initial, withMedia, 'daily')).toBe(true);

        // Removing the non-empty managed media slot in a daily cloud update MUST conflict
        const removeResult = await service.renderToVault(vault as never, makeTask({
            id: 62609,
            content_source: 'wechat',
            note_content_version: 2,
            note_markdown_content: '按日第二版（无媒体槽）',
        }), 'Clippings', '{{content}}');
        expect(removeResult.skipped).toBe(true);
        expect(removeResult.localEditConflict).toBe(true);
        expect(String(vault.content(dailyPath))).toContain('![[_local/62609/orig.mp4]]');

        // Fenced code block containing task markers MUST NOT pass verifyTaskFile
        const svcCode = new SyncService(makeSettings({ preventReimportAfterLocalRemoval: true }));
        const vaultCode = new FakeVault();
        await vaultCode.create('Docs/example.md', '```markdown\n<!-- clip2md-task-start:777 -->\n<!-- clip2md-task-end:777 -->\n```');
        svcCode.loadTaskFileMap({ 777: 'Docs/example.md' });
        expect(await svcCode.verifyTaskFile(vaultCode as never, 777)).toBe(false);
    });
});
