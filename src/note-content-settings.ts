import { withSourcePropertyTemplate } from './property-template';
import { LOCAL_PROPERTY_NAMES, type LocalField } from './companion-protocol';
import { LOCAL_VARIABLES, LOCAL_VARIABLE_DESCRIPTIONS, LOCAL_BODY_VARIABLES, desktopTokens } from './desktop-variables';
import { Platform, Notice, Component, MarkdownRenderer, parseYaml, Setting, type EventRef, type Events } from 'obsidian';
import type BijiSyncPlugin from './main';
import { DEFAULT_DAILY_MERGE_FRONTMATTER_TEMPLATE, NEW_DEFAULT_FRONTMATTER_TEMPLATE } from './settings';
import { SyncService, validateFrontmatterTemplate, type FrontmatterValidationResult } from './sync';

type TemplateKey = 'template' | 'frontmatterTemplate' | 'dailyMergeFrontmatterTemplate';
export interface NoteContentViewState {
    expanded?: boolean;
    target?: 'single' | 'daily';
    source?: boolean;
    undoBody?: string;
}
export interface PropertyInsertionResult {
    value: string;
    selectionStart: number;
    selectionEnd: number;
    alreadyPresent?: boolean;
}
const VARIABLES: Record<string, string> = {
    content: '所选同步内容', note_content: '智能笔记', source_content: '原文',
    source_content_highlighted: '带高亮原文', highlights: '划线与批注',
    note_title: '笔记标题', title: 'AI标题', source_title: '原始标题', source_title_or_title: '原标题（缺失时用AI标题）',
    display_title: '账号展示标题', source: '来源', source_date: '原文日期', date: '日期',
    created_at: '创建时间', created_date: '创建日期', duration: '时长', content_type: '内容类型',
    url: '原文链接', task_id: '任务 ID', tags: '标签', task_count: '任务数量', task_ids: '任务 ID 数组', tasks: '任务清单',
};
const BODY_KEYS = ['note_title', 'content', 'note_content', 'source_content', 'source_content_highlighted', 'highlights', 'title', 'source_title', 'source_title_or_title', 'display_title', 'source', 'date', 'created_at', 'created_date', 'duration', 'content_type', 'url', 'task_id', 'tags'];
const PROPERTY_KEYS = ['note_title', 'title', 'source_title', 'source_title_or_title', 'display_title', 'source_date', 'created_at', 'source', 'duration', 'content_type', 'url', 'task_id', 'tags'];
const UNQUOTED_PROPERTY_VARIABLES = new Set(['tags', 'ai_entities', 'task_id', 'task_count', 'task_ids', 'tasks']);
const PROPERTY_DEFAULT_KEYS: Record<string, string> = {
    note_title: 'title', title: 'title', source_title: 'source_title', source_title_or_title: 'source_title',
    display_title: 'display_title', source_date: 'date', date: 'date', created_at: 'created_at',
    source: 'source', duration: 'duration', content_type: 'content_type', url: 'url',
    task_id: 'task_id', tags: 'tags', ai_folder: 'ai_folder', ai_summary: 'ai_summary',
    ai_one_liner: 'ai_one_liner', ai_entities: 'ai_entities',
    task_count: 'task_count', task_ids: 'task_ids', tasks: 'tasks',
};

function isUnquotedPropertyVariable(name: string): boolean {
    return UNQUOTED_PROPERTY_VARIABLES.has(name) || name.startsWith('local_');
}

function collectYamlKeys(yamlBody: string): Set<string> {
    const keys = new Set<string>();
    for (const match of yamlBody.matchAll(/^[ \t]*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^:\r\n#]+?))[ \t]*:/gm)) {
        const key = (match[1] ?? match[2] ?? match[3] ?? '').trim();
        if (key) keys.add(key);
    }
    return keys;
}

function choosePropertyKey(yamlBody: string, name: string): { key: string; serialized: string } {
    const existing = collectYamlKeys(yamlBody);
    if (name.startsWith('local_')) {
        const localField = name.slice('local_'.length) as LocalField;
        const label = LOCAL_PROPERTY_NAMES[localField];
        if (label) {
            if (!existing.has(label)) return { key: label, serialized: JSON.stringify(label) };
            let index = 2;
            while (existing.has(`${label}_${index}`)) index++;
            return { key: `${label}_${index}`, serialized: JSON.stringify(`${label}_${index}`) };
        }
    }
    const base = PROPERTY_DEFAULT_KEYS[name] || name;
    const candidates = base === name ? [base] : [base, name];
    for (const candidate of candidates) {
        if (!existing.has(candidate)) return { key: candidate, serialized: candidate };
    }
    let index = 2;
    while (existing.has(`${base}_${index}`)) index++;
    const next = `${base}_${index}`;
    return { key: next, serialized: next };
}

function formatPropertyLine(yamlBody: string, name: string): string {
    const { serialized } = choosePropertyKey(yamlBody, name);
    if (name === 'tasks') return `${serialized}:\n{{tasks}}`;
    return isUnquotedPropertyVariable(name)
        ? `${serialized}: {{${name}}}`
        : `${serialized}: "{{${name}}}"`;
}

function hasOddUnescapedQuotes(text: string, quote: '"' | '\''): boolean {
    let count = 0;
    for (let index = 0; index < text.length; index++) {
        if (text[index] === '\\' && quote === '"') {
            index++;
            continue;
        }
        if (text[index] === quote) count++;
    }
    return count % 2 === 1;
}

/** Insert a variable into a YAML frontmatter editor without corrupting `---` delimiters or quoting rules. */
export function insertPropertyVariable(
    current: string,
    selectionStart: number,
    selectionEnd: number,
    name: string,
): PropertyInsertionResult {
    const token = `{{${name}}}`;
    const start = Math.max(0, Math.min(selectionStart, current.length));
    const end = Math.max(start, Math.min(selectionEnd, current.length));

    if (!current.trim()) {
        const line = formatPropertyLine('', name);
        const value = `---\n${line}\n---`;
        const cursor = 4 + line.length;
        return { value, selectionStart: cursor, selectionEnd: cursor };
    }

    const block = /^(\uFEFF?---[ \t]*\r?\n)([\s\S]*?)(\r?\n?---[ \t]*(?:\r?\n)*)$/.exec(current);
    if (!block) {
        const value = current.slice(0, start) + token + current.slice(end);
        const cursor = start + token.length;
        return { value, selectionStart: cursor, selectionEnd: cursor };
    }

    const open = block[1];
    const inner = block[2];
    const close = block[3];
    const innerStart = open.length;
    const innerEnd = innerStart + inner.length;
    const appendBeforeClose = (): PropertyInsertionResult => {
        const existingOffset = inner.indexOf(token);
        if (existingOffset >= 0) {
            const pos = innerStart + existingOffset;
            return { value: current, selectionStart: pos, selectionEnd: pos + token.length, alreadyPresent: true };
        }
        const line = formatPropertyLine(inner, name);
        const trimmedInner = inner.replace(/\r?\n$/, '');
        const nextInner = trimmedInner ? `${trimmedInner}\n${line}` : line;
        const normalizedClose = close.startsWith('\n') || close.startsWith('\r') ? close : `\n${close}`;
        const value = `${open}${nextInner}${normalizedClose}`;
        const cursor = innerStart + nextInner.length;
        return { value, selectionStart: cursor, selectionEnd: cursor };
    };

    if (start < innerStart || end > innerEnd) {
        return appendBeforeClose();
    }

    const lineStart = Math.max(innerStart, current.lastIndexOf('\n', start - 1) + 1);
    const nextNewline = current.indexOf('\n', end);
    const lineEnd = nextNewline === -1 || nextNewline > innerEnd ? innerEnd : nextNewline;
    const beforeOnLine = current.slice(lineStart, start);
    const afterOnLine = current.slice(end, lineEnd);

    if (!beforeOnLine.trim() && !afterOnLine.trim()) {
        const line = formatPropertyLine(inner, name);
        const value = current.slice(0, start) + line + current.slice(end);
        const cursor = start + line.length;
        return { value, selectionStart: cursor, selectionEnd: cursor };
    }

    const colonIndex = beforeOnLine.indexOf(':');
    if (colonIndex >= 0) {
        const valuePrefix = beforeOnLine.slice(colonIndex + 1);
        const inDoubleQuotes = hasOddUnescapedQuotes(valuePrefix, '"');
        const inSingleQuotes = !inDoubleQuotes && hasOddUnescapedQuotes(valuePrefix, '\'');
        const needsSpace = valuePrefix.length === 0;
        const insertion = inDoubleQuotes || inSingleQuotes || isUnquotedPropertyVariable(name)
            ? `${needsSpace ? ' ' : ''}${token}`
            : `${needsSpace ? ' ' : ''}"${token}"`;
        const value = current.slice(0, start) + insertion + current.slice(end);
        const cursor = start + insertion.length;
        return { value, selectionStart: cursor, selectionEnd: cursor };
    }

    return appendBeforeClose();
}

/** A single owner for editor state, validation, and the final-note preview. */
export class NoteContentSettings {
    private root: HTMLElement;
    private details: HTMLDetailsElement;
    private preview: HTMLElement;
    private status: HTMLElement;
    private saveStatus: HTMLElement;
    private restore: HTMLButtonElement;
    private undo: HTMLButtonElement;
    private targetControl: HTMLSelectElement;
    private modeControl!: HTMLSelectElement;
    private orderControl!: HTMLSelectElement;
    private editors = new Map<TemplateKey, HTMLTextAreaElement>();
    private propertySections = new Map<TemplateKey, HTMLElement>();
    private renderer: Component | null = null;
    private revision = 0;
    private saveRevision = 0;
    private timer: number | null = null;
    private disposed = false;
    private sourceTemplateEvent?:EventRef;

    constructor(private plugin: BijiSyncPlugin, container: HTMLElement, private state: NoteContentViewState) {
        this.root = this.el(container, 'div', '', 'clip2md-note-content');
        new Setting(this.root).setName('同步内容').setDesc('选择填入 {{content}} 的内容；笔记属性独立保留。')
            .addDropdown(dropdown => {
                dropdown.addOption('full', '完整内容').addOption('note', '仅智能笔记').addOption('source', '仅原文')
                    .setValue(this.plugin.settings.syncContentMode).onChange(value => {
                        if (!this.plugin.settings.template.includes('{{content}}')) return;
                        this.plugin.settings.syncContentMode = value as 'full' | 'note' | 'source';
                        this.changed();
                    });
                this.modeControl = dropdown.selectEl;
            });
        new Setting(this.root).setName('展示顺序').setDesc('完整内容的展示顺序；影响后续新笔记，已有笔记不重排。')
            .addDropdown(dropdown => {
                dropdown.addOption('note-first', '智能笔记 → 原文').addOption('source-first', '原文 → 智能笔记')
                    .setValue(this.plugin.settings.syncContentOrder || 'note-first').onChange(value => {
                        if (!this.plugin.settings.template.includes('{{content}}') || this.plugin.settings.syncContentMode !== 'full') return;
                        this.plugin.settings.syncContentOrder = value === 'source-first' ? 'source-first' : 'note-first';
                        this.changed();
                    });
                this.orderControl = dropdown.selectEl;
            });
        this.status = this.el(this.root, 'p', '', 'setting-item-description');
        this.status.setAttribute('aria-live', 'polite');
        const actions = this.el(this.root, 'div', '', 'clip2md-content-actions');
        this.restore = this.button(actions, '恢复标准正文', () => {
            this.state.undoBody = this.plugin.settings.template;
            this.setTemplate('template', '{{content}}');
        });
        this.undo = this.button(actions, '撤销恢复', () => {
            if (this.state.undoBody === undefined) return;
            const value = this.state.undoBody;
            this.state.undoBody = undefined;
            this.setTemplate('template', value);
        });
        new Setting(this.root).setName('消息按日合并')
            .setDesc('仅微信、QQ、邮件按日合并，其他内容仍生成单篇笔记。')
            .addDropdown(dropdown => dropdown.addOption('none', '关闭').addOption('daily', '按日合并')
                .setValue(this.plugin.settings.mergeMode).onChange(value => {
                    this.plugin.settings.mergeMode = value === 'daily' ? 'daily' : 'none';
                    this.state.target = value === 'daily' ? 'daily' : 'single';
                    this.changed();
                }));
        this.state.target ??= this.plugin.settings.mergeMode === 'daily' ? 'daily' : 'single';
        new Setting(this.root).setName('编辑和预览对象').addDropdown(dropdown => {
            dropdown.addOption('single', '单篇笔记').addOption('daily', '按日合并')
                .setValue(this.state.target!).onChange(value => {
                    this.state.target = value === 'daily' ? 'daily' : 'single'; this.refresh();
                });
            this.targetControl = dropdown.selectEl;
        });
        this.details = this.el(this.root, 'details', '', 'clip2md-content-custom');
        this.details.open = !!state.expanded;
        this.el(this.details, 'summary', '自定义模板');
        this.details.addEventListener('toggle', () => { this.state.expanded = this.details.open; });
        this.editor('frontmatterTemplate', '笔记属性', '单篇文件顶部的 YAML，默认包含 title、date、tags、url。留空沿用默认属性。', PROPERTY_KEYS);
        this.editor('dailyMergeFrontmatterTemplate', '合并文件属性', '文件级 YAML；任务清单放在 tasks: 的下一行。留空使用默认模板。', ['title', 'date', 'source', 'tags', 'task_count', 'task_ids', 'tasks']);
        this.editor('template', '正文布局', '属性之后的正文。{{content}} 跟随上方的同步内容选择。', BODY_KEYS);
        this.saveStatus = this.el(this.details, 'p', '修改自动保存', 'setting-item-description');
        this.saveStatus.setAttribute('role', 'status');
        this.syncInitialValidationStatus();
        new Setting(this.root).setName('最终笔记预览').addDropdown(dropdown => dropdown
            .addOption('note', '笔记效果').addOption('source', 'Markdown 源码')
            .setValue(state.source ? 'source' : 'note').onChange(value => {
                this.state.source = value === 'source'; this.refresh();
            }));
        this.el(this.root, 'p', '示例数据；模板修改在后续同步时生效。', 'setting-item-description');
        this.preview = this.el(this.root, 'div', '', 'clip2md-content-preview');
        this.refresh();
        const events=plugin.app?.workspace as Events|undefined;
        if(events?.on)this.sourceTemplateEvent=events.on('clip2md:source-property-template-changed',()=>{
            if(this.disposed)return;
            const editor=this.editors.get('frontmatterTemplate');
            if(editor)editor.value=this.plugin.settings.frontmatterTemplate;
            this.refresh();
        });
    }

    private el<K extends keyof HTMLElementTagNameMap>(parent: HTMLElement, tag: K, text = '', cls = ''): HTMLElementTagNameMap[K] {
        return parent.createEl(tag, { text, cls });
    }

    private button(parent: HTMLElement, title: string, action: () => void): HTMLButtonElement {
        const button = this.el(parent, 'button', title);
        button.type = 'button';
        button.addEventListener('click', action);
        return button;
    }

    private editor(key: TemplateKey, title: string, help: string, variables: string[]) {
        const section = this.el(this.details, 'div', '', 'clip2md-content-editor');
        if (key !== 'template') this.propertySections.set(key, section);
        let input!: HTMLTextAreaElement;
        const setting = new Setting(section).setName(title).setDesc(help).addTextArea(text => {
            input = text.inputEl;
            text.setValue(this.plugin.settings[key]);
        });
        setting.settingEl.classList.add('clip2md-template-setting');
        input.rows = key === 'template' ? 8 : 7;
        input.spellcheck = false;
        input.className = 'clip2md-template-editor';
        this.editors.set(key, input);
        input.addEventListener('input', () => {
            if (key === 'template') this.state.undoBody = undefined;
            this.onEditorChange(key);
        });
        const tools = this.el(section, 'details', '', 'clip2md-content-variables');
        this.el(tools, 'summary', '插入变量');
        const list = this.el(tools, 'div', '', 'clip2md-template-toolbar');
        if (key !== 'template') {
            this.el(tools, 'p', '点击变量会自动安全插入到属性区；文本变量需加双引号（如 "{{note_title}}"），数组和数字变量（如 {{tags}}、{{task_id}}）不加引号。', 'setting-item-description');
        }
        if (Platform.isDesktopApp) this.el(tools, 'p', '本地字段由本地剪藏扩展采集，未取得的字段会留空；互动数量是采集时的快照。', 'setting-item-description');
        for (const name of [...variables, ...(Platform.isDesktopApp && key !== "dailyMergeFrontmatterTemplate" ? Object.keys(LOCAL_VARIABLES).filter(name => key === "template" || !LOCAL_BODY_VARIABLES.includes(name)) : [])]) {
            const token = `{{${name}}}`;
            const parent = name in LOCAL_VARIABLES ? this.el(list, 'div', '', 'clip2md-local-variable-row') : list;
            const button = this.button(parent, `${VARIABLES[name] || LOCAL_VARIABLES[name]} ${token}`, () => {
                if (name in LOCAL_VARIABLES && (!this.plugin.companion?.enabled() || !(this.plugin.companion.snapshot()?.readyFeatures || []).includes(name.startsWith("local_transcript") || name === "local_transcribed_at" ? "transcription" : "metadata"))) { new Notice("桌面扩展未开启或能力未准备好，请打开桌面扩展设置完成检查"); return; }
                const start = input.selectionStart;
                const end = input.selectionEnd;
                if (key === 'template') {
                    input.value = input.value.slice(0, start) + token + input.value.slice(end);
                    input.focus();
                    input.setSelectionRange(start + token.length, start + token.length);
                    this.state.undoBody = undefined;
                    this.onEditorChange(key);
                } else {
                    const inserted = insertPropertyVariable(input.value, start, end, name);
                    input.value = inserted.value;
                    input.focus();
                    input.setSelectionRange(inserted.selectionStart, inserted.selectionEnd);
                    if (inserted.alreadyPresent) {
                        this.setSaveStatus(`属性模板已包含 ${token}，已定位到对应位置。`, 'warning');
                    } else {
                        this.onEditorChange(key);
                    }
                }
            });
            button.className = 'clip2md-chip-button';
            if (name in LOCAL_VARIABLES) this.el(parent, 'small', LOCAL_VARIABLE_DESCRIPTIONS[name], 'setting-item-description');
            button.title = name === 'content' ? '根据上方选择插入完整内容、智能笔记或原文'
                : name === 'highlights' ? '插入划线摘录与批注引用块'
                : name === 'source_content_highlighted' ? '插入将划线内容包裹为 ==高亮== 的原文'
                : name === 'tasks' ? '含任务 ID、标题和已知链接的 YAML 清单（无需加引号）'
                : key !== 'template' && UNQUOTED_PROPERTY_VARIABLES.has(name) ? `插入${VARIABLES[name]}（YAML 数组或数字，无需加引号）`
                : key !== 'template' && !(name in LOCAL_VARIABLES) ? `插入${VARIABLES[name]}（YAML 文本，建议保留双引号）`
                    : name in LOCAL_VARIABLES ? LOCAL_VARIABLE_DESCRIPTIONS[name] : `插入${VARIABLES[name]}`;
        }
        this.button(section, key === 'template' ? '恢复标准正文' : '恢复默认属性', () => {
            if (key === 'template') this.state.undoBody = this.draft('template');
            this.setTemplate(key, key === 'template' ? '{{content}}'
                : key === 'frontmatterTemplate' ? this.plugin.companion?.enabled() ? withSourcePropertyTemplate(NEW_DEFAULT_FRONTMATTER_TEMPLATE) : NEW_DEFAULT_FRONTMATTER_TEMPLATE : DEFAULT_DAILY_MERGE_FRONTMATTER_TEMPLATE);
        });
    }

    private draft(key: TemplateKey): string {
        return this.editors.get(key)?.value ?? this.plugin.settings[key];
    }

    private validateEditor(key: TemplateKey, value: string): FrontmatterValidationResult {
        if (key === 'template') return this.plugin.validateTemplate(value);
        return validateFrontmatterTemplate(value, key === 'dailyMergeFrontmatterTemplate' ? 'daily' : 'single', this.plugin.settings);
    }

    private syncInitialValidationStatus() {
        for (const key of ['frontmatterTemplate', 'dailyMergeFrontmatterTemplate', 'template'] as TemplateKey[]) {
            const check = this.validateEditor(key, this.draft(key));
            if (!check.valid) {
                this.setSaveStatus(`当前配置存在无效模板：${check.message}`, 'error');
                return;
            }
        }
    }

    private setSaveStatus(text: string, tone: 'normal' | 'warning' | 'error' = 'normal') {
        this.saveStatus.textContent = text;
        this.saveStatus.toggleClass('clip2md-save-status-warning', tone === 'warning');
        this.saveStatus.toggleClass('clip2md-save-status-error', tone === 'error');
    }

    private setTemplate(key: TemplateKey, value: string) {
        if (key === 'frontmatterTemplate' && this.plugin.companion?.enabled()) {
            this.plugin.settings.sourcePropertiesTemplateInitialized = true;
            this.plugin.settings.sourceNotePropertyInitialized = true;
        }
        const editor = this.editors.get(key);
        if (editor) editor.value = value;
        this.onEditorChange(key);
    }

    private scheduleRefresh() {
        this.plugin.timers.clearTimeout(this.timer);
        // Invalidate a slow Markdown render as soon as the input changes.
        this.revision++;
        this.renderer?.unload();
        this.renderer = null;
        this.timer = this.plugin.timers.setTimeout(() => this.refresh(), 300, 'settings-ui');
    }

    private onEditorChange(key: TemplateKey) {
        const value = this.draft(key);
        const validation = this.validateEditor(key, value);
        if (!validation.valid) {
            this.updateControls();
            this.setSaveStatus(`未保存：${validation.message}（上次有效配置已保留）`, 'error');
            this.scheduleRefresh();
            return;
        }
        this.plugin.settings[key] = value;
        this.changed(validation.warning);
    }

    private changed(warning?: string) {
        this.updateControls();
        const save = ++this.saveRevision;
        this.setSaveStatus('保存中…');
        void this.plugin.saveSettings().then(() => {
            if (this.disposed || save !== this.saveRevision) return;
            const invalidKey = (['frontmatterTemplate', 'dailyMergeFrontmatterTemplate', 'template'] as TemplateKey[])
                .find(item => !this.validateEditor(item, this.draft(item)).valid);
            if (invalidKey) {
                const err = this.validateEditor(invalidKey, this.draft(invalidKey)).message;
                this.setSaveStatus(`未保存无效草稿：${err}`, 'error');
            } else if (warning) {
                this.setSaveStatus(`已保存（提示：${warning}）`, 'warning');
            } else {
                this.setSaveStatus('已保存');
            }
        }).catch(() => {
            if (!this.disposed && save === this.saveRevision) this.setSaveStatus('保存失败，请修改后重试。', 'error');
        });
        this.scheduleRefresh();
    }

    private updateControls() {
        const local = [...this.editors.values()].flatMap(input => desktopTokens(input.value));
        if (Platform.isDesktopApp && local.length && !this.plugin.companion?.enabled() && this.saveStatus && !this.saveStatus.classList.contains('clip2md-save-status-error')) {
            this.setSaveStatus('模板含桌面变量，但扩展未开启或不可用；相关字段暂不可使用，请打开桌面扩展设置。', 'warning');
        }
        const custom = !this.draft('template').includes('{{content}}');
        this.modeControl.disabled = custom;
        this.modeControl.value = this.plugin.settings.syncContentMode;
        this.orderControl.disabled = custom || this.plugin.settings.syncContentMode !== 'full';
        this.orderControl.value = this.plugin.settings.syncContentOrder || 'note-first';
        this.status.textContent = custom ? '自定义正文：正文由下方模板决定。恢复标准正文后可选择同步内容和展示顺序。'
            : '所选内容填入正文中的 {{content}}，笔记属性独立保留。';
        this.restore.hidden = !custom;
        this.undo.hidden = this.state.undoBody === undefined;
        if (this.plugin.settings.mergeMode !== 'daily') this.state.target = 'single';
        this.targetControl.value = this.state.target || 'single';
        this.targetControl.closest<HTMLElement>('.setting-item')!.hidden = this.plugin.settings.mergeMode !== 'daily';
        for (const [key, section] of this.propertySections) {
            section.hidden = (key === 'dailyMergeFrontmatterTemplate') !== (this.state.target === 'daily');
        }
    }

    private focusEditor(key: TemplateKey) {
        this.details.open = true;
        this.state.expanded = true;
        this.editors.get(key)?.focus();
    }

    refreshPreview() { this.refresh(); }

    private renderDraftPreview(target: 'single' | 'daily'): string {
        const bodyDraft = this.draft('template');
        const singleDraft = this.draft('frontmatterTemplate');
        const dailyDraft = this.draft('dailyMergeFrontmatterTemplate');
        const hasUnsavedDraft = bodyDraft !== this.plugin.settings.template
            || singleDraft !== this.plugin.settings.frontmatterTemplate
            || dailyDraft !== this.plugin.settings.dailyMergeFrontmatterTemplate;
        try {
            if (!hasUnsavedDraft) {
                return this.plugin.renderTemplatePreview(target);
            }
            const previewService = new SyncService({
                ...this.plugin.settings,
                template: bodyDraft,
                frontmatterTemplate: singleDraft,
                dailyMergeFrontmatterTemplate: dailyDraft,
            });
            return previewService.renderTemplatePreview(bodyDraft, target);
        } catch {
            return target === 'daily' ? dailyDraft : singleDraft;
        }
    }

    private refresh() {
        if (this.disposed) return;
        this.updateControls();
        const revision = ++this.revision;
        this.renderer?.unload();
        this.renderer = null;
        this.preview.replaceChildren();
        const bodyDraft = this.draft('template');
        const validation = this.plugin.validateTemplate(bodyDraft);
        if (!validation.valid) {
            this.el(this.preview, 'p', validation.message, 'clip2md-template-error').setAttribute('role', 'alert');
            this.button(this.preview, '定位到正文模板', () => this.focusEditor('template'));
            return;
        }
        const target = this.state.target || 'single';
        const propKey: TemplateKey = target === 'daily' ? 'dailyMergeFrontmatterTemplate' : 'frontmatterTemplate';
        const propValidation = this.validateEditor(propKey, this.draft(propKey));
        const markdown = this.renderDraftPreview(target);
        const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
        let properties: Record<string, unknown> = {};
        let yamlError = propValidation.valid ? '' : propValidation.message;
        if (!yamlError) {
            try {
                if (!match) throw new Error('属性模板需以 --- 开始并以 --- 结束。');
                const parsed: unknown = parseYaml(match[1]);
                if (parsed !== null && (typeof parsed !== 'object' || Array.isArray(parsed))) throw new Error('属性需为 YAML 键值字段。');
                properties = (parsed || {}) as Record<string, unknown>;
            } catch (error) { yamlError = error instanceof Error ? error.message : String(error); }
        }
        if (yamlError) {
            this.el(this.preview, 'p', `属性 YAML 无效：${yamlError}`, 'clip2md-template-error').setAttribute('role', 'alert');
            this.button(this.preview, '定位到属性模板', () => this.focusEditor(propKey));
        } else if (propValidation.warning) {
            this.el(this.preview, 'p', `提示：${propValidation.warning}`, 'clip2md-template-warning');
        }
        if (this.state.source) {
            this.el(this.el(this.preview, 'pre'), 'code', markdown);
            return;
        }
        if (yamlError) return;
        const table = this.el(this.preview, 'dl', '', 'clip2md-note-properties');
        for (const [key, value] of Object.entries(properties)) {
            this.el(table, 'dt', key);
            this.el(table, 'dd', typeof value === 'string' ? value : JSON.stringify(value));
        }
        const body = markdown.slice(match![0].length);
        const targetEl = this.preview.createDiv({ cls: 'markdown-rendered clip2md-note-body' });
        // Render off-screen; only the latest completed preview is attached.
        targetEl.remove();
        const component = new Component();
        component.load();
        this.renderer = component;
        void MarkdownRenderer.render(this.plugin.app, body, targetEl, '', component).then(() => {
            if (!this.disposed && revision === this.revision) this.preview.appendChild(targetEl);
        }).catch(() => {
            if (!this.disposed && revision === this.revision) this.el(this.preview, 'p', '笔记效果加载失败，请切换 Markdown 源码查看。');
        });
    }

    dispose() {
        if(this.sourceTemplateEvent)this.plugin.app.workspace.offref(this.sourceTemplateEvent);
        this.disposed = true;
        this.revision++;
        this.plugin.timers.clearTimeout(this.timer);
        this.renderer?.unload();
        this.renderer = null;
    }
}
