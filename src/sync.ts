import { LOCAL_FIELDS } from './companion-protocol';
import { slot, identifyLocalAI, updateLocalAI, localSourceChanged, LocalAIConflict } from './local-ai-document';
import { desktopTokens, LOCAL_VARIABLES, renderLocalToken, renderLocalMedia, renderLocalSourceNote, renderLocalTranscript, preserveLocalTemplateValues } from './desktop-variables';
import { parseDocument, isMap, isScalar } from 'yaml';
import { preserveLocalProperties, projectLocalProperties } from './local-properties';
import { commentLocalLink, commentProperties, isCommentSource, savedCommentProperties, withCommentProperties, type CommentSource } from './comment-source';
import { resolveNoteTitleDetails, type ResolvedNoteTitle } from './note-title';
import { isDouyinTask, mergeTaskTags } from './douyin-title';
import { appendMarkdownSuffix, sanitizePathSegment } from './filename';
import { renderLocalPropertyValues, sourcePropertyKeys } from './property-template';
import { sourceImageRequest } from './image-sources';
import { safeArchiveSegment } from './subscription-archive';
import { archiveConfig, resolvedArchiveConfig, bloggerName, isSubscriptionContext, type SubscriptionContext } from './subscriptions';
import { documentMetadata, managedRegion, region, verifiedRegion, withMetadata, stripFrontmatter, SubscriptionConflict, backupNote, backupSubscription } from './subscription-document';
import { FileManager, requestUrl, TFile, Vault } from 'obsidian';
import { BijiSyncSettings, DEFAULT_DAILY_MERGE_FRONTMATTER_TEMPLATE, SyncContentMode } from './settings';
import { CLIP2MD_API_BASE_URL, CLIP2MD_MEDIA_CDN_BASE_URL } from './config';
import { resolveImagePath, projectProofContent, savedTaskContent, sha256, type SavedSyncProof } from './saved-sync-proof';
import { formatBeijingDateTime } from './date-format';
import {
    getLocalSyncFilterSkipReason,
    localFilterSignature,
    matchesLocalSyncFilters,
    normalizeTagName,
    normalizeTaskTagNames,
    parseTagFilterPrefixes,
    tagMatchesPrefix,
} from './local-sync-filter';
import { hasTaskId } from './task-id';
import type { LocalLogger } from './local-diagnostics';

export {
    getLocalSyncFilterSkipReason,
    matchesLocalSyncFilters,
    normalizeTagName,
    normalizeTaskTagNames,
    parseTagFilterPrefixes,
    tagMatchesPrefix,
};

class ConcurrentNoteEditError extends Error {}

export interface SyncAckScope {
    version: 2;
    content_mode: SyncContentMode;
    image_mode?: 'local' | 'disabled';
    required_assets: Array<{ id: number; url: string; original_url?: string | null; status: string }>;
}

export interface SyncHighlight {
    id: number;
    section?: string | null;
    quote_text: string;
    note_text?: string | null;
    color?: string | null;
    created_at?: string | null;
}

export interface SyncTask {
    upgrade_required?: boolean;
    is_starred?: boolean | null;
    snippet_mode?: string | null;
    highlights?: SyncHighlight[] | null;
    ai_title?: string | null;
    desktop_input?: {id: string; sha256: string; source_version: number; update_policy: "ai-only"} | null;
    local_values?: Record<string,string|number|string[]>;
    subscription_context?: SubscriptionContext | null;
    comment_source?: CommentSource | null;
    comment_local_link?: string | null;
    artifact_kind?: string;
    id: number;
    ack_token?: string | null;
    ack_scope?: SyncAckScope | null;
    url: string;
    resolved_url?: string | null;
    status: string;
    title: string | null;
    display_title?: string | null;
    summary: string | null;
    note_markdown_content: string | null;
    source_markdown_content: string | null;
    note_content_version: number;
    source_content_version: number;
    source_date: string | null;
    duration_seconds: number | null;
    content_type: string | null;
    content_source: string;
    asset_count: number;
    asset_ready_count: number;
    asset_pending_count: number;
    asset_failed_count: number;
    assets_updated_at: string | null;
    created_at: string;
    updated_at: string;
    source_title: string | null;
    source_description: string | null;
    ai_folder?: string | null;
    ai_entities?: string[];
    ai_one_liner?: string | null;
    tags?: Array<{ id: number; name: string; source: 'AI' | 'USER'; upstream_type: string }>;
}

interface TaskFileMapping {
    [taskId: number]: string;
}

export interface NoteContentProof {
    filepath: string;
    contentHash: string;
}

export type NoteContentProofMap = Record<number, NoteContentProof>;

export interface LocalEditConflict {
    taskId: number;
    filepath: string;
    before: string;
    proposed: string;
    proposedHash: string;
    mode: 'single' | 'daily';
}

export interface SyncResult {
    desktopConflict?: boolean;
    subscriptionConflict?: boolean;
    localEditConflict?: boolean;
    keptLocalModification?: boolean;
    filepath: string | null;
    skipped: boolean;
    reason?: string;
    ignoredLocally?: boolean;
    filteredOutLocally?: boolean;
    pendingAssets?: boolean;
    failedAssets?: boolean;
    localizedAssetCount?: number;
    unlocalizedImages?: boolean;
    warning?: string;
    selectedContentWritten?: boolean;
    verifiedAssetIds?: number[];
    imageErrors?: string[];
    savedProof?: SavedSyncProof;
    imagesOmitted?: boolean;
}

const DAILY_FRONTMATTER_MARKER = '<!-- clip2md-daily-frontmatter:v1 -->';
const DAILY_BLOCK_PATTERN = /<!-- clip2md-task-start:(\d+) -->([\s\S]*?)<!-- clip2md-task-end:\1 -->/g;

interface DailyTaskMetadata {
    id: number;
    title: string;
    url?: string;
    tags?: string[];
}

export interface FrontmatterValidationResult {
    valid: boolean;
    message: string;
    warning?: string;
}

const RESERVED_LOCAL_PROPERTY_KEYS = new Set<string>(LOCAL_FIELDS.map(field => `clip2md_local_${field}`));
const STRICT_FRONTMATTER_BLOCK = /^\uFEFF?---\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n)*$/;
const QUOTED_ARRAY_TOKEN_PATTERN = /["'][^"'\r\n]*\{\{(tags|ai_entities|task_ids)\}\}[^"'\r\n]*["']/;

export function validateMarkdownBodyTemplate(template: string): { valid: boolean; message: string } {
    if (!template.trim()) return { valid: false, message: 'Markdown 模板不能为空。' };
    if (/^\uFEFF?\s*---[ \t]*(?:\r?\n|$)/.test(template)) {
        return { valid: false, message: 'Markdown 模板不能包含开头的 frontmatter；请将 YAML 移到前置元数据模板后再同步。' };
    }
    return { valid: true, message: '' };
}

export function validateRenderedFrontmatter(
    rendered: string,
    kind: 'single' | 'daily' = 'single',
    sourceTemplate?: string,
): { valid: boolean; message: string } {
    const label = kind === 'daily' ? '合并文件属性' : '笔记属性';
    const match = STRICT_FRONTMATTER_BLOCK.exec(rendered);
    if (!match) {
        return {
            valid: false,
            message: `${label}需以单独一行的 --- 开始，并以单独一行的 --- 结束（闭合 --- 后不能附加变量或正文）。`,
        };
    }
    const yamlBody = match[1] ?? '';
    if (/^---[ \t]*$/m.test(yamlBody)) {
        return {
            valid: false,
            message: `${label}中间不能包含单独一行的 --- 分隔线，请只保留开头和结尾的 ---。`,
        };
    }
    const doc = parseDocument(yamlBody, {
        keepSourceTokens: true,
        uniqueKeys: true,
    });
    if (doc.errors.length > 0) {
        if (sourceTemplate && QUOTED_ARRAY_TOKEN_PATTERN.test(sourceTemplate)) {
            return {
                valid: false,
                message: `${label}中的数组变量（{{tags}}、{{ai_entities}}、{{task_ids}}）不要加引号，请改为例如 tags: {{tags}}。`,
            };
        }
        const firstLine = doc.errors[0].message.split('\n')[0];
        if (/Map keys must be unique/i.test(firstLine)) {
            return { valid: false, message: `${label}存在重复的字段名，请删除重复键。` };
        }
        return { valid: false, message: `${label} YAML 语法无效：${firstLine}` };
    }
    if (doc.contents && !isMap(doc.contents)) {
        return {
            valid: false,
            message: `${label}需为有效的 YAML 键值对（例如 title: "{{note_title}}"），请检查英文冒号与空格格式。`,
        };
    }
    if (isMap(doc.contents)) {
        for (const pair of doc.contents.items) {
            const key = isScalar(pair.key) ? String(pair.key.value) : '';
            if (RESERVED_LOCAL_PROPERTY_KEYS.has(key)) {
                return {
                    valid: false,
                    message: `${label}不能写入保留的 ${key} 本地属性。`,
                };
            }
        }
    }
    return { valid: true, message: '' };
}

export function validateFrontmatterTemplate(
    template: string,
    kind: 'single' | 'daily' = 'single',
    settingsOverride: Partial<BijiSyncSettings> = {},
): FrontmatterValidationResult {
    if (!template.trim()) {
        return { valid: true, message: '' };
    }
    const label = kind === 'daily' ? '合并文件属性' : '笔记属性';
    const rawMatch = STRICT_FRONTMATTER_BLOCK.exec(template);
    if (!rawMatch) {
        return {
            valid: false,
            message: `${label}需以单独一行的 --- 开始，并以单独一行的 --- 结束（闭合 --- 后不能附加变量或正文）。`,
        };
    }
    if (/^---[ \t]*$/m.test(rawMatch[1] ?? '')) {
        return {
            valid: false,
            message: `${label}中间不能包含单独一行的 --- 分隔线，请只保留开头和结尾的 ---。`,
        };
    }
    const previewSettings: BijiSyncSettings = {
        apiKey: '',
        installationId: '',
        settingsSchemaVersion: 3,
        syncInterval: 60,
        syncOnStart: false,
        preventReimportAfterLocalRemoval: false,
        targetFolder: 'Clip2MD',
        filenameTemplate: '{{created_date}}-{{note_title}}',
        filenameDateFormat: settingsOverride.filenameDateFormat || 'yyyy-MM-dd',
        titleMode: settingsOverride.titleMode || 'website',
        customTitleTemplate: settingsOverride.customTitleTemplate || '',
        stripDouyinTitleHashtags: settingsOverride.stripDouyinTitleHashtags === true,
        template: '{{content}}',
        frontmatterTemplate: kind === 'single' ? template : '',
        dailyMergeFrontmatterTemplate: kind === 'daily' ? template : DEFAULT_DAILY_MERGE_FRONTMATTER_TEMPLATE,
        syncContentMode: 'full',
        syncContentOrder: 'note-first',
        imageMode: 'local',
        imageFolder: '',
        mergeMode: kind === 'daily' ? 'daily' : 'none',
    };
    const validator = new SyncService(previewSettings);
    const baseTask: SyncTask = {
        ...validator.createPreviewTask(),
        ai_entities: ['Obsidian', 'Clip2MD'],
        ai_one_liner: '示例一句话总结',
        ai_folder: '知识管理',
    };
    let rendered: string;
    try {
        rendered = validator.renderFrontmatterForValidation(baseTask, kind);
    } catch (error) {
        return {
            valid: false,
            message: error instanceof Error ? error.message : `${label} YAML 无效。`,
        };
    }
    const check = validateRenderedFrontmatter(rendered, kind, template);
    if (!check.valid) return check;
    if (/'[^'\r\n]*\{\{(tags|ai_entities|task_ids)\}\}[^'\r\n]*'/.test(template)) {
        return {
            valid: true,
            message: '',
            warning: `${label}中的数组变量（{{tags}}、{{ai_entities}}、{{task_ids}}）建议不要加单引号，直接写为例如 tags: {{tags}}，否则 Obsidian 会将其识别为纯文本而非标签列表。`,
        };
    }

    const probeText = `示例标题: 含冒号与 "引号" '单引号' \\反斜杠`;
    const probeTask: SyncTask = kind === 'daily'
        ? { ...baseTask, content_source: '示例来源: "测试"', title: probeText, display_title: probeText }
        : {
            ...baseTask,
            title: probeText,
            display_title: probeText,
            source_title: probeText,
            summary: probeText,
            ai_one_liner: probeText,
            ai_folder: '知识管理: 分类',
        };
    try {
        const probeRendered = validator.renderFrontmatterForValidation(probeTask, kind);
        const probeCheck = validateRenderedFrontmatter(probeRendered, kind, template);
        if (!probeCheck.valid) {
            return {
                valid: true,
                message: '',
                warning: kind === 'daily'
                    ? '检测到文本变量未加双引号（如 title: "{{title}}"）；当标题或来源包含冒号、引号等符号时可能导致 YAML 解析失败，建议加上双引号。'
                    : '检测到文本变量未加双引号（如 title: "{{note_title}}"）；当文章标题或摘要包含冒号、引号等符号时可能导致 YAML 解析失败，建议加上双引号。',
            };
        }
    } catch {
        return {
            valid: true,
            message: '',
            warning: '检测到文本变量可能未加双引号；当内容包含冒号、引号等特殊符号时可能导致 YAML 解析失败，建议为文本变量加上双引号。',
        };
    }
    return { valid: true, message: '' };
}

export interface SyncBatch {
    tasks: SyncTask[];
    total: number;
    nextCursor: string | null;
    hasMore: boolean;
}

export interface PendingTaskFetchResult {
    taskId: number;
    task: SyncTask | null;
    missing: boolean;
}

export interface TemplatePreviewData {
    folder: string;
    filename: string;
}

export class SyncRequestError extends Error {
    constructor(
        message: string,
        readonly status: number,
    ) {
        super(message);
        this.name = 'SyncRequestError';
    }
}

export function isInvalidApiKeyError(error: unknown): boolean {
    return error instanceof SyncRequestError && error.status === 401;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNullableString(value: unknown): value is string | null {
    return value === null || typeof value === 'string';
}

function isSyncHighlight(value: unknown): value is SyncHighlight {
    return isRecord(value)
        && typeof value.id === 'number'
        && (value.section === undefined || isNullableString(value.section))
        && typeof value.quote_text === 'string'
        && (value.note_text === undefined || isNullableString(value.note_text))
        && (value.color === undefined || isNullableString(value.color))
        && (value.created_at === undefined || isNullableString(value.created_at));
}

export function renderHighlightsMarkdown(highlights?: SyncHighlight[] | null): string {
    if (!Array.isArray(highlights) || highlights.length === 0) return '';
    const blocks: string[] = [];
    for (const item of highlights) {
        if (!item || typeof item.quote_text !== 'string') continue;
        const quote = item.quote_text.replace(/\r\n/g, '\n').trim();
        if (!quote) continue;
        const lines = quote.split('\n').map(line => (line ? `> ${line}` : '>'));
        const note = typeof item.note_text === 'string' ? item.note_text.replace(/\r\n/g, '\n').trim() : '';
        if (note) {
            const noteLines = note.split('\n');
            lines.push(`> — 💭 批注：${noteLines[0]}`);
            for (let index = 1; index < noteLines.length; index++) {
                lines.push(noteLines[index] ? `> ${noteLines[index]}` : '>');
            }
        }
        blocks.push(lines.join('\n'));
    }
    return blocks.join('\n\n');
}

function escapeRegExpLiteral(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function wrapMatchedHighlightLines(matched: string): string {
    if (!matched.includes('\n')) {
        return `==${matched}==`;
    }
    return matched.split('\n').map(line => {
        const lineMatch = /^([ \t]*(?:>[ \t]*)*(?:[-*+][ \t]+|\d+\.[ \t]+|#{1,6}[ \t]+)?)([\s\S]*?)([ \t]*)$/.exec(line);
        if (!lineMatch || !lineMatch[2]) return line;
        return `${lineMatch[1]}==${lineMatch[2]}==${lineMatch[3]}`;
    }).join('\n');
}

function collectHighlightProtectedRanges(markdown: string): Array<[number, number]> {
    let masked = markdown;
    const ranges: Array<[number, number]> = [];
    const maskRange = (start: number, end: number) => {
        if (end <= start) return;
        ranges.push([start, end]);
        const blanked = masked.slice(start, end).replace(/[^\n]/g, ' ');
        masked = masked.slice(0, start) + blanked + masked.slice(end);
    };
    const maskAll = (pattern: RegExp) => {
        const found = [...masked.matchAll(pattern)];
        for (const match of found) {
            if (match.index !== undefined) {
                maskRange(match.index, match.index + match[0].length);
            }
        }
    };

    // 1. Fenced code blocks (``` or ~~~) and inline code spans
    maskAll(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\1[ \t]*$|$)/gm);
    maskAll(/(`+)[^\n]*?\1/g);
    // 2. HTML comments and embeds/images
    maskAll(/<!--[\s\S]*?-->/g);
    maskAll(markdownImagePattern());
    maskAll(/!\[\[[^\]]*\]\]/g);
    // 3. Reference-style link/image definitions
    maskAll(/^ {0,3}\[[^\]]+\]:[ \t]*\S+[^\n]*/gm);
    // 4. Inline Markdown links: protect `[` and `](destination)` while leaving link label text highlightable
    const inlineLinks = [...masked.matchAll(/\[([^\]]*)\](\((?:<[^>\n]+>|(?:[^\s()]|\([^()\n]*\))+)(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)))?[ \t]*\))/g)];
    for (const match of inlineLinks) {
        if (match.index === undefined) continue;
        const openBracket = match.index;
        const closeBracket = openBracket + 1 + match[1].length;
        maskRange(openBracket, openBracket + 1);
        maskRange(closeBracket, openBracket + match[0].length);
    }
    // 5. HTML tags / autolinks, bare URLs, and existing ==highlights==
    maskAll(/<[^>\n]+>/g);
    maskAll(/\b(?:[a-z][a-z\d+.-]{1,31}:\/\/|mailto:)[^\s<>"')\]]+/gi);
    const protocolRelativeUrls = [...masked.matchAll(/(^|[\s([{"'])(\/\/[^\s<>"')\]]+)/gm)];
    for (const match of protocolRelativeUrls) {
        if (match.index === undefined) continue;
        const urlStart = match.index + match[1].length;
        maskRange(urlStart, match.index + match[0].length);
    }
    maskAll(/==[^\n=]+==/g);

    const merged: Array<[number, number]> = [];
    for (const range of ranges.sort((a, b) => a[0] - b[0])) {
        const previous = merged[merged.length - 1];
        if (previous && range[0] <= previous[1]) {
            previous[1] = Math.max(previous[1], range[1]);
        } else {
            merged.push([range[0], range[1]]);
        }
    }
    return merged;
}

export function renderSourceContentHighlighted(
    sourceContent: string | null | undefined,
    highlights?: SyncHighlight[] | null,
): string {
    const source = sourceContent || '';
    if (!source || !Array.isArray(highlights) || highlights.length === 0) {
        return source;
    }
    const uniqueQuotes = [...new Set(
        highlights
            .map(item => (item && typeof item.quote_text === 'string' ? item.quote_text.replace(/\r\n/g, '\n').trim() : ''))
            .filter(quote => quote.length > 0 && !quote.includes('==')),
    )].sort((a, b) => b.length - a.length);

    if (uniqueQuotes.length === 0) {
        return source;
    }

    const quotePattern = new RegExp(`(?:${uniqueQuotes.map(escapeRegExpLiteral).join('|')})`, 'g');
    const protectedRanges = collectHighlightProtectedRanges(source);
    let cursor = 0;
    let output = '';
    for (const [start, end] of protectedRanges) {
        if (start > cursor) {
            output += source.slice(cursor, start).replace(quotePattern, matched => wrapMatchedHighlightLines(matched));
        }
        output += source.slice(start, end);
        cursor = end;
    }
    if (cursor < source.length) {
        output += source.slice(cursor).replace(quotePattern, matched => wrapMatchedHighlightLines(matched));
    }
    return output;
}

function isSyncTask(value: unknown): value is SyncTask {
    if (!isRecord(value)) return false;

    const numberFields = [
        'id', 'note_content_version', 'source_content_version', 'asset_count',
        'asset_ready_count', 'asset_pending_count', 'asset_failed_count',
    ];
    const stringFields = ['url', 'status', 'content_source', 'created_at', 'updated_at'];
    const nullableStringFields = [
        'title', 'summary', 'note_markdown_content', 'source_markdown_content',
        'source_date', 'content_type', 'assets_updated_at', 'source_title', 'source_description',
    ];

    return numberFields.every(field => typeof value[field] === 'number')
        && stringFields.every(field => typeof value[field] === 'string')
        && nullableStringFields.every(field => isNullableString(value[field]))
        && (value.desktop_input == null || (isRecord(value.desktop_input) && typeof value.desktop_input.id === 'string' && /^[a-f0-9]{64}$/.test(String(value.desktop_input.sha256)) && value.desktop_input.update_policy === 'ai-only' && Number.isSafeInteger(value.desktop_input.source_version)))
        && (value.ai_title === undefined || isNullableString(value.ai_title))
        && (value.display_title === undefined || isNullableString(value.display_title))
        && (value.resolved_url === undefined || isNullableString(value.resolved_url))
        && (value.duration_seconds === null || typeof value.duration_seconds === 'number')
        && (value.ack_token === undefined || isNullableString(value.ack_token))
        && (value.ack_scope == null || (isRecord(value.ack_scope)
            && value.ack_scope.version === 2
            && ['full', 'note', 'source'].includes(String(value.ack_scope.content_mode))
            && (value.ack_scope.image_mode === undefined || value.ack_scope.image_mode === 'local' || value.ack_scope.image_mode === 'disabled')
            && Array.isArray(value.ack_scope.required_assets)
            && value.ack_scope.required_assets.every(asset => isRecord(asset)
                && Number.isSafeInteger(asset.id) && Number(asset.id) > 0
                && typeof asset.url === 'string' && typeof asset.status === 'string')))
        && (value.tags === undefined || (
            Array.isArray(value.tags)
            && value.tags.every(tag => isRecord(tag)
                && typeof tag.id === 'number'
                && typeof tag.name === 'string'
                && (tag.source === 'AI' || tag.source === 'USER')
                && typeof tag.upstream_type === 'string')
        ))
        && (value.ai_folder === undefined || isNullableString(value.ai_folder))
        && (value.ai_entities === undefined || (Array.isArray(value.ai_entities) && value.ai_entities.every(item => typeof item === 'string')))
        && (value.ai_one_liner === undefined || isNullableString(value.ai_one_liner))
        && (value.is_starred == null || typeof value.is_starred === 'boolean')
        && (value.snippet_mode === undefined || isNullableString(value.snippet_mode))
        && (value.highlights == null || (Array.isArray(value.highlights) && value.highlights.every(isSyncHighlight)));
}

function parseSyncTask(value: unknown): SyncTask {
    if (!isSyncTask(value)) {
        throw new Error('服务返回了格式无效的同步任务');
    }
    if (value.subscription_context != null && !isSubscriptionContext(value.subscription_context)) {
        throw new Error('服务返回了格式无效的订阅身份，已暂停同步');
    }
    if (value.comment_source != null && !isCommentSource(value.comment_source)) {
        throw new Error('服务返回了格式无效的评论来源，已暂停同步');
    }
    return value;
}

interface LocalizeResult {
    task: SyncTask;
    pendingAssets: boolean;
    failedAssets: boolean;
    localizedAssetCount: number;
    images: Array<{ url: string; path: string; id?: number }>;
    imageErrors: string[];
}

interface MarkdownImageParts {
    altText: string;
    remoteUrl: string;
    suffix: string;
}

const markdownImagePattern = () => /!\[([^\]]*)\]\((<[^>\n]+>|(?:[^\s()]|\([^()\n]*\))+)([ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)))?[ \t]*\)/g;

function parseMarkdownImage(whole: string): MarkdownImageParts | null {
    const match = markdownImagePattern().exec(whole);
    if (!match || match[0] !== whole) return null;
    return {
        altText: match[1],
        remoteUrl: match[2].replace(/^<|>$/g, ''),
        suffix: match[3] || '',
    };
}

function isManagedImageUrl(remoteUrl: string): boolean {
    if (remoteUrl.startsWith('/api/v1/assets/')) {
        return true;
    }

    try {
        const parsed = new URL(remoteUrl, CLIP2MD_MEDIA_CDN_BASE_URL);
        const mediaCdn = new URL(CLIP2MD_MEDIA_CDN_BASE_URL);
        // Platform captures use /weibo/, /csdn/, /zhihu/, etc. rather
        // than /assets/. Trust the exact CDN origin, then verify image bytes.
        return parsed.protocol === mediaCdn.protocol
            && parsed.host === mediaCdn.host
            && !parsed.username && !parsed.password
            && parsed.pathname !== '/'
            && /^(?:https:\/\/|\/\/)/i.test(remoteUrl);
    } catch {
        return false;
    }
}

function stableImageIdentity(remoteUrl: string): string {
    try {
        const parsed = new URL(remoteUrl, CLIP2MD_API_BASE_URL);
        return `${parsed.origin}${parsed.pathname}`;
    } catch {
        return remoteUrl.replace(/[?#].*$/, '');
    }
}

function apiAssetId(remoteUrl: string): number | null {
    try {
        const url = new URL(remoteUrl, CLIP2MD_API_BASE_URL);
        if (url.origin !== new URL(CLIP2MD_API_BASE_URL).origin) return null;
        const match = /^\/api\/v1\/assets\/(\d+)$/.exec(url.pathname);
        return match ? Number(match[1]) : null;
    } catch { return null; }
}

const TRANSIENT_URL_QUERY_PREFIXES = [
    'x-tos-',
    'x-amz-',
    'x-goog-',
    'x-cos-',
];

const TRANSIENT_URL_QUERY_KEYS = new Set([
    'sign',
    'sig',
    'signature',
    'expires',
    'expire',
    'exp',
    'token',
    'auth_key',
    'authkey',
    'security-token',
    'security_token',
    'ossaccesskeyid',
    'awsaccesskeyid',
    'googleaccessid',
    'accesskeyid',
    'x-signature',
    'x-expires',
    'x-token',
    'x-oss-signature',
    'x-oss-signature-version',
    'x-oss-credential',
    'x-oss-date',
    'x-oss-expires',
    'x-oss-additional-headers',
    'x-oss-security-token',
    'q-sign-algorithm',
    'q-ak',
    'q-sign-time',
    'q-key-time',
    'q-header-list',
    'q-url-param-list',
    'q-signature',
    'timestamp',
    'nonce',
]);

function isTransientSigningQueryParam(key: string): boolean {
    const lower = key.toLowerCase();
    if (TRANSIENT_URL_QUERY_KEYS.has(lower)) return true;
    return TRANSIENT_URL_QUERY_PREFIXES.some(prefix => lower.startsWith(prefix));
}

function canonicalizeCloudUrl(rawUrl: string): string {
    const trimmed = rawUrl.trim();
    if (!trimmed) return '';
    const assetId = apiAssetId(trimmed);
    if (assetId !== null) {
        return `/api/v1/assets/${assetId}`;
    }
    if (isManagedImageUrl(trimmed)) {
        return stableImageIdentity(trimmed);
    }
    if (!/^(?:https?:\/\/|\/\/)/i.test(trimmed)) {
        return trimmed;
    }
    try {
        const parsed = new URL(trimmed.startsWith('//') ? `https:${trimmed}` : trimmed);
        const keptParams: Array<[string, string]> = [];
        for (const [key, value] of parsed.searchParams.entries()) {
            if (!isTransientSigningQueryParam(key)) {
                keptParams.push([key, value]);
            }
        }
        keptParams.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
        const nextSearch = new URLSearchParams(keptParams).toString();
        return `${parsed.origin}${parsed.pathname}${nextSearch ? `?${nextSearch}` : ''}${parsed.hash}`;
    } catch {
        return trimmed;
    }
}

function canonicalizeCloudMarkdown(markdown: string | null | undefined): string {
    if (!markdown) return '';
    let result = markdown.replace(markdownImagePattern(), (whole: string) => {
        const parsed = parseMarkdownImage(whole);
        if (!parsed) return whole;
        const canonicalUrl = canonicalizeCloudUrl(parsed.remoteUrl);
        if (canonicalUrl === parsed.remoteUrl) return whole;
        const formatted = /\s/.test(canonicalUrl) ? `<${canonicalUrl}>` : canonicalUrl;
        return `![${parsed.altText}](${formatted}${parsed.suffix})`;
    });
    result = result.replace(/<img\b[^>]*>/gi, (tag: string) =>
        tag.replace(
            /(\bsrc\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i,
            (attrWhole: string, prefix: string, doubleQuoted?: string, singleQuoted?: string, unquoted?: string) => {
                const rawAttr = doubleQuoted ?? singleQuoted ?? unquoted ?? '';
                const decodedUrl = rawAttr.replace(/&amp;/gi, '&');
                const canonicalUrl = canonicalizeCloudUrl(decodedUrl);
                if (canonicalUrl === rawAttr) return attrWhole;
                if (doubleQuoted !== undefined) return `${prefix}"${canonicalUrl}"`;
                if (singleQuoted !== undefined) return `${prefix}'${canonicalUrl}'`;
                return `${prefix}${canonicalUrl}`;
            },
        ),
    );
    result = result.replace(
        /^( {0,3}\[[^\]]+\]:[ \t]*)(<[^>\n]+>|\S+)/gm,
        (whole: string, prefix: string, dest: string) => {
            const unwrapped = dest.replace(/^<|>$/g, '');
            const canonicalUrl = canonicalizeCloudUrl(unwrapped);
            if (canonicalUrl === unwrapped) return whole;
            const formatted = dest.startsWith('<') && dest.endsWith('>') ? `<${canonicalUrl}>` : canonicalUrl;
            return `${prefix}${formatted}`;
        },
    );
    result = result.replace(
        /(?:(?:https?:)?\/\/[^\s<>"')\]]+|\/api\/v1\/assets\/\d+(?:\?[^\s<>"')\]]*)?)/gi,
        (candidate: string) => {
            if (apiAssetId(candidate) !== null || isManagedImageUrl(candidate)) {
                return canonicalizeCloudUrl(candidate);
            }
            return candidate;
        },
    );
    return result;
}

function canonicalizeJsonValue(value: unknown): unknown {
    if (value === null || value === undefined) return null;
    if (Array.isArray(value)) {
        return value.map(item => canonicalizeJsonValue(item));
    }
    if (isRecord(value)) {
        const sorted: Record<string, unknown> = {};
        for (const key of Object.keys(value).sort()) {
            const entry = value[key];
            if (entry !== undefined) {
                sorted[key] = canonicalizeJsonValue(entry);
            }
        }
        return sorted;
    }
    return value;
}

function canonicalizeRecord(record: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
    if (!record) return null;
    const sorted = canonicalizeJsonValue(record) as Record<string, unknown>;
    return Object.keys(sorted).length > 0 ? sorted : null;
}

function hasHostedMediaReference(markdown: string): boolean {
    return [...markdown.matchAll(/(?:https?:)?\/\/[^\s<>"')\]]+/gi)].some(match => isManagedImageUrl(match[0]));
}

function hasUnlocalizedImages(markdown: string | null): boolean {
    if (!markdown) return false;
    // These syntaxes are not handled by localizeTaskImages. A false positive
    // only keeps the source task; a false negative could delete its images.
    return /<img\b/i.test(markdown)
        || /!\[[^\]]*\]\[[^\]]*\]/.test(markdown)
        || /!\[[^\]]*\]\(\s*<?(?:https?:\/\/|\/\/|\/api\/v1\/assets\/)/i.test(markdown)
        || markdown.includes('/api/v1/assets/')
        || hasHostedMediaReference(markdown);
}

function imageExtension(bytes: ArrayBuffer): 'png' | 'jpg' | 'gif' | 'webp' | 'avif' | null {
    const data = new Uint8Array(bytes);
    const ascii = (start: number, end: number) => String.fromCharCode(...data.slice(start, end));
    if (data.length >= 8 && [137, 80, 78, 71, 13, 10, 26, 10].every((byte, index) => data[index] === byte)) {
        return 'png';
    }
    if (data.length >= 4 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
        return 'jpg';
    }
    if (data.length >= 6 && (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a')) {
        return 'gif';
    }
    if (data.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') {
        return 'webp';
    }
    if (data.length >= 16 && ascii(4, 8) === 'ftyp'
        && (ascii(8, 12) === 'avif' || ascii(8, 12) === 'avis')) {
        return 'avif';
    }
    return null;
}

export class SyncService {
    logger?: LocalLogger;
    operation?: string;
    private settings: BijiSyncSettings;
    private lastApiKey: string;
    private filterSignature: string;
    private fileManager: FileManager | null;
    private cursor: string | null = null;
    private taskFileMap: TaskFileMapping = {};
    private collisionTaskIds = new Set<number>();
    private pendingTaskIds: number[] = [];
    private ignoredTaskIds = new Set<number>();
    private warnedUnmanagedDailyPaths = new Set<string>();
    private archiveCollisions = new Set<number>();
    private legacyProofs: Record<string, { filepath: string; contentHash: string }> = {};
    private noteContentProofs: NoteContentProofMap = {};
    private keptLocalConflictVersions: Record<number, string> = {};
    private localEditConflicts = new Map<number, LocalEditConflict>();
    private noteReplacement = new Map<number, { before: string; proposed?: string; proposedHash?: string }>();
    private desktopCatchupDone = false;
    async refreshLocalRetryTasks(): Promise<void> {
        if(this.desktopCatchupDone || !this.settings.apiKey)return;
        let before:number|null=null;
        do {
            const response=await requestUrl({url:`${CLIP2MD_API_BASE_URL}/tasks/local-retries/results${before?`?before_id=${before}`:""}`,headers:{"X-API-Key":this.settings.apiKey},throw:false});
            if(response.status!==200)return;
            const data:unknown=response.json;
            if(!isRecord(data)||!Array.isArray(data.ids)||!data.ids.every(id=>Number.isSafeInteger(id)&&Number(id)>0))return;
            for(const id of data.ids as number[])this.markPending(id);
            before=typeof data.next==="number"&&data.next>0&&data.next!==before?data.next:null;
        }while(before);
        this.desktopCatchupDone=true;
    }
    private desktopMigrations = new Map<number, {before: string; rendered: string; path: string}>();
    private authorizedDesktopMigrations = new Map<number,string>();
    desktopMigration(id: number) { return this.desktopMigrations.get(id); }
    authorizeDesktopMigration(id: number, before: string) { this.authorizedDesktopMigrations.set(id,before); }
    private subscriptionReplacement = new Map<number, string>();

    authorizeSubscriptionReplacement(taskId: number, content: string) { this.subscriptionReplacement.set(taskId, content); }

    localEditConflict(taskId: number): LocalEditConflict | undefined { return this.localEditConflicts.get(taskId); }
    authorizeNoteReplacement(
        taskId: number,
        expectedBefore: string,
        expectedProposed?: string,
        expectedProposedHash?: string,
    ) {
        delete this.keptLocalConflictVersions[taskId];
        this.noteReplacement.set(taskId, {
            before: expectedBefore,
            proposed: expectedProposed,
            proposedHash: expectedProposedHash,
        });
    }
    private matchesAuthorizedProposed(
        authorized: { before: string; proposed?: string; proposedHash?: string },
        candidate: string,
        proposedHash: string,
    ): boolean {
        if (authorized.proposedHash !== undefined) {
            return proposedHash === authorized.proposedHash;
        }
        return authorized.proposed === undefined || candidate === authorized.proposed;
    }
    clearLocalEditConflict(taskId: number) {
        this.localEditConflicts.delete(taskId);
        this.noteReplacement.delete(taskId);
    }
    keepLocalEditConflict(taskId: number, proposedHash?: string): boolean {
        const current = this.localEditConflicts.get(taskId);
        if (proposedHash && current && current.proposedHash !== proposedHash) {
            return false;
        }
        const hash = proposedHash ?? current?.proposedHash;
        if (hash) {
            this.keptLocalConflictVersions[taskId] = hash;
        }
        this.clearLocalEditConflict(taskId);
        this.removePending(taskId);
        return true;
    }
    getKeptLocalConflictVersions(): Record<number, string> {
        return { ...this.keptLocalConflictVersions };
    }
    setKeptLocalConflictVersions(versions: Record<number, string> | null | undefined) {
        const normalized: Record<number, string> = {};
        if (versions && typeof versions === 'object' && !Array.isArray(versions)) {
            for (const [key, value] of Object.entries(versions)) {
                const id = Number(key);
                if (Number.isSafeInteger(id) && id > 0 && typeof value === 'string' && value.length > 0) {
                    normalized[id] = value;
                }
            }
        }
        this.keptLocalConflictVersions = normalized;
    }
    clearKeptLocalConflict(taskId: number) {
        delete this.keptLocalConflictVersions[taskId];
    }

    loadNoteContentProofs(proofs: NoteContentProofMap) {
        this.noteContentProofs = proofs ? { ...proofs } : {};
    }

    getNoteContentProofs(): NoteContentProofMap {
        return this.noteContentProofs;
    }

    configureArchive(collisions: number[], proofs: Record<string, { filepath: string; contentHash: string }> = {}) {
        this.archiveCollisions = new Set(collisions);
        this.legacyProofs = proofs;
    }

    constructor(settings: BijiSyncSettings, fileManager?: FileManager) {
        this.settings = settings;
        this.lastApiKey = settings.apiKey;
        this.filterSignature = localFilterSignature(settings);
        this.fileManager = fileManager || null;
    }

    updateSettings(settings: BijiSyncSettings) {
        if (this.lastApiKey !== settings.apiKey) {
            this.lastApiKey = settings.apiKey;
            this.desktopCatchupDone = false;
            this.keptLocalConflictVersions = {};
            this.localEditConflicts.clear();
            this.noteReplacement.clear();
        }
        const nextFilterSignature = localFilterSignature(settings);
        if (this.filterSignature !== nextFilterSignature) {
            this.filterSignature = nextFilterSignature;
            this.cursor = null;
        }
        this.settings = settings;
    }

    previewTask(task: SyncTask): string {
        return this.renderSingleTask(task, this.renderBodyTemplate(this.settings.template, task));
    }

    folderForTask(task: SyncTask): string { return this.resolveFolderPath(task, this.settings.targetFolder); }
    folderForLocalComments(task:SyncTask,mainNotePath:string):string {
        if(!this.settings.commentFolder?.trim())return mainNotePath.split('/').slice(0,-1).join('/');
        return this.resolveFolderPath({...task,content_source:'comment_supplement',comment_source:undefined},this.settings.targetFolder);
    }

    setCursor(cursor: string | null) {
        this.cursor = cursor;
    }

    getCursor(): string | null {
        return this.cursor;
    }

    loadPendingTaskIds(ids: number[]) {
        this.pendingTaskIds = Array.from(new Set(ids || []))
            .filter(id => !this.settings.preventReimportAfterLocalRemoval || !this.ignoredTaskIds.has(id));
    }

    getPendingTaskIds(): number[] {
        return this.pendingTaskIds;
    }

    markPending(taskId: number) {
        if (this.settings.preventReimportAfterLocalRemoval && this.ignoredTaskIds.has(taskId)) {
            return;
        }
        if (!this.pendingTaskIds.includes(taskId)) {
            this.pendingTaskIds.push(taskId);
        }
    }

    removePending(taskId: number) {
        this.pendingTaskIds = this.pendingTaskIds.filter(id => id !== taskId);
    }

    markComplete(taskId: number) {
        this.pendingTaskIds = this.pendingTaskIds.filter(id => id !== taskId);
    }

    loadTaskFileMap(mapping: TaskFileMapping) {
        this.taskFileMap = mapping || {};
    }

    getTaskFileMap(): TaskFileMapping {
        return this.taskFileMap;
    }

    loadIgnoredTaskIds(ids: number[]) {
        this.ignoredTaskIds = new Set((ids || []).filter(id => Number.isSafeInteger(id) && id > 0));
        this.pendingTaskIds = this.pendingTaskIds.filter(id => !this.ignoredTaskIds.has(id));
    }

    getIgnoredTaskIds(): number[] {
        return [...this.ignoredTaskIds];
    }

    markIgnored(taskId: number) {
        this.ignoredTaskIds.add(taskId);
        this.removePending(taskId);
    }

    removeIgnored(taskId: number) {
        this.ignoredTaskIds.delete(taskId);
    }

    async verifyTaskFile(vault: Vault, taskId: number): Promise<boolean> {
        const mappedPath = this.taskFileMap[taskId];
        if (!mappedPath) return false;
        const file = vault.getFileByPath(mappedPath);
        if (!file) return false;
        const content = await vault.read(file);
        return this.hasMappedTaskMarker(content, taskId);
    }

    async findMissingMappedTaskIds(vault: Vault): Promise<number[]> {
        const missing: number[] = [];
        for (const key of Object.keys(this.taskFileMap)) {
            const taskId = Number(key);
            if (Number.isSafeInteger(taskId) && taskId > 0 && !await this.verifyTaskFile(vault, taskId)) {
                missing.push(taskId);
            }
        }
        return missing;
    }

    async probeConnection(): Promise<void> {
        await this.fetchTasksPage(null, 1);
    }

    async fetchPendingTasks(): Promise<PendingTaskFetchResult[]> {
        return this.fetchTasksByIds(this.pendingTaskIds);
    }

    async fetchIgnoredTasks(): Promise<PendingTaskFetchResult[]> {
        return this.fetchTasksByIds(this.getIgnoredTaskIds());
    }

    async fetchTasksByIds(taskIds: number[]): Promise<PendingTaskFetchResult[]> {
        const ids = [...new Set(taskIds)].filter(id => Number.isSafeInteger(id) && id > 0);
        const results: PendingTaskFetchResult[] = [];
        for (let offset = 0; offset < ids.length; offset += 5) {
            const batch = await Promise.all(ids.slice(offset, offset + 5).map(async (taskId) => {
                try {
                    const response = await requestUrl({
                        url: `${CLIP2MD_API_BASE_URL}/sync/tasks/${taskId}?sync_content_mode=${this.settings.syncContentMode}&sync_image_mode=${this.settings.imageMode}`,
                        method: 'GET',
                        headers: { 'X-API-Key': this.settings.apiKey, Accept: 'application/json, application/vnd.clip2md.desktop-local-ai-v1+json' },
                        throw: false,
                    });
                    if (response.status === 404) {
                        return { taskId, task: null, missing: true };
                    }
                    if (response.status < 200 || response.status >= 300) {
                        throw this.buildRequestError(response.status);
                    }
                    return {
                        taskId,
                        task: parseSyncTask(response.json as unknown),
                        missing: false,
                    };
                } catch (error) {
                    const friendly = this.normalizeRequestError(error);
                    friendly.message = `同步任务 ${taskId}: ${friendly.message}`;
                    throw friendly;
                }
            }));
            results.push(...batch);
        }

        return results
            .map(item => ({
                ...item,
                task: item.task && this.hasSyncableContent(item.task) ? item.task : null,
            }));
    }

    async fetchNextPage(cursor: string | null): Promise<SyncBatch> {
        return this.fetchTasksPage(cursor, 100);
    }

    createPreviewTask(): SyncTask {
        return {
            id: 9527,
            url: 'https://clip2.md/example',
            status: 'SUCCESS',
            is_starred: true,
            snippet_mode: null,
            title: 'Clip2MD 使用示例',
            display_title: '网站展示标题',
            summary: '示例摘要',
            note_markdown_content: '## 智能笔记\n\n这是智能笔记示例。',
            source_markdown_content: '# 原文标题\n\n这是原文内容示例。',
            highlights: [
                {
                    id: 1,
                    section: 'source',
                    quote_text: '这是原文内容示例。',
                    note_text: '重要观点示例',
                    color: 'yellow',
                    created_at: '2026-08-08T09:35:00Z',
                },
            ],
            note_content_version: 1,
            source_content_version: 1,
            source_date: '2026-08-08T08:00:00Z',
            duration_seconds: 420,
            content_type: 'article',
            content_source: 'wechat',
            asset_count: 0,
            asset_ready_count: 0,
            asset_pending_count: 0,
            asset_failed_count: 0,
            assets_updated_at: null,
            created_at: '2026-08-08T09:30:00Z',
            updated_at: '2026-08-08T09:30:00Z',
            source_title: '示例原文',
            source_description: '示例描述',
            tags: [
                { id: 1, name: '示例', source: 'USER', upstream_type: 'manual' },
                { id: 2, name: '知识管理', source: 'AI', upstream_type: 'topic' },
            ],
        };
    }

    getTemplatePreviewData(): TemplatePreviewData {
        const task = this.createPreviewTask();
        return {
            folder: this.resolveFolderPath(task, this.settings.targetFolder || 'Clip2MD'),
            filename: this.generateFilename(task),
        };
    }

    renderTemplatePreview(template: string, target?: 'single' | 'daily'): string {
        const task = this.createPreviewTask();
        const body = this.renderBodyTemplate(template, task);
        if (target === 'daily' || (!target && this.shouldMergeDaily(task))) {
            let block = this.buildMergeBlock(task.id, this.getNoteTitle(task), body, task);
            if (target === 'daily') {
                const second = { ...task, id: task.id + 1, title: '第二篇示例', display_title: '第二篇网站标题', url: 'https://clip2.md/example-2',
                    note_markdown_content: '这是第二篇智能笔记。', source_markdown_content: '这是第二篇原文。',
                    highlights: [{ id: 2, section: 'source', quote_text: '这是第二篇原文。', note_text: null, color: 'yellow', created_at: '2026-08-08T09:40:00Z' }] };
                block += `\n\n${this.buildMergeBlock(second.id, this.getNoteTitle(second), this.renderBodyTemplate(template, second), second)}`;
            }
            const heading = `# ${this.getSourceLabel(task)} · ${this.formatDateForFilename(task.created_at)}`;
            return this.applyDailyFrontmatter(`${heading}\n\n${block}`, task).content;
        }
        return this.renderSingleTask(task, body);
    }

    renderDailyMergeFrontmatterPreview(): string {
        const task = this.createPreviewTask();
        const block = this.buildMergeBlock(task.id, task.title || '', '', task);
        return this.renderDailyFrontmatter(block, task);
    }

    renderFrontmatterForValidation(task: SyncTask, kind: 'single' | 'daily'): string {
        if (kind === 'daily') {
            const block = this.buildMergeBlock(task.id, this.getNoteTitle(task), '', task);
            const heading = `# ${this.getSourceLabel(task)} · ${this.formatDateForFilename(task.created_at)}`;
            return this.renderDailyFrontmatter(`${heading}\n\n${block}`, task);
        }
        const title = task.title || this.extractTitle(task.note_markdown_content || task.source_markdown_content || '');
        return this.generateFrontmatter(task, title);
    }

    validateTemplate(template: string): { valid: boolean; message: string } {
        return validateMarkdownBodyTemplate(template);
    }

    validateFrontmatterTemplate(template: string, kind: 'single' | 'daily' = 'single'): FrontmatterValidationResult {
        return validateFrontmatterTemplate(template, kind, this.settings);
    }

    validateTargetFolder(folder: string): boolean {
        const rawSegments = (folder || 'Clip2MD').replace(/\\/g, '/').split('/');
        if (rawSegments.some(segment => segment.trim() === '..')) {
            return false;
        }
        const resolved = this.normalizePathTemplate(folder || 'Clip2MD');
        return resolved.length > 0 && !resolved.split('/').some(segment => segment === '..');
    }

    private vaultWrites: Promise<unknown> = Promise.resolve();

    runExclusive<T>(action: () => Promise<T>): Promise<T> {
        const next = this.vaultWrites.catch(() => undefined).then(action);
        this.vaultWrites = next;
        return next;
    }

    renderToVault(vault: Vault, task: SyncTask, folderTemplate: string, template: string): Promise<SyncResult> {
        return this.runExclusive(() => this.renderToVaultUnlocked(vault, task, folderTemplate, template));
    }

    private async computeSingleNoteHash(content: string): Promise<string> {
        try {
            return await sha256(projectProofContent(content, sourcePropertyKeys(this.settings.frontmatterTemplate)));
        } catch {
            return await sha256(content);
        }
    }

    private async matchesStoredProof(taskId: number, currentContent: string, mode: 'single' | 'daily'): Promise<boolean> {
        const proofs = [this.noteContentProofs[taskId], this.legacyProofs[taskId]].filter(
            (proof): proof is NoteContentProof => Boolean(proof && typeof proof.contentHash === 'string' && proof.contentHash),
        );
        if (!proofs.length) return false;
        if (mode === 'daily') {
            const block = savedTaskContent(currentContent, taskId);
            if (!block) return false;
            const blockHash = await sha256(block);
            return proofs.some(proof => proof.contentHash === blockHash);
        }
        const projectedHash = await this.computeSingleNoteHash(currentContent);
        if (proofs.some(proof => proof.contentHash === projectedHash)) return true;
        const rawHash = await sha256(currentContent);
        return proofs.some(proof => proof.contentHash === rawHash);
    }

    async computeCloudVersionKey(
        task: SyncTask,
        mode: 'single' | 'daily' = this.shouldMergeDaily(task) ? 'daily' : 'single',
        template = this.settings.template,
    ): Promise<string> {
        const canonicalRequiredAssets = Array.isArray(task.ack_scope?.required_assets)
            ? [...task.ack_scope.required_assets]
                .map(asset => ({
                    id: asset.id,
                    url: canonicalizeCloudUrl(asset.url),
                    original_url: asset.original_url ? canonicalizeCloudUrl(asset.original_url) : null,
                    status: asset.status,
                }))
                .sort((a, b) => a.id - b.id || a.url.localeCompare(b.url))
            : [];
        const canonicalHighlights = Array.isArray(task.highlights) && task.highlights.length > 0
            ? task.highlights.map(item => ({
                section: item.section ?? null,
                quote_text: item.quote_text,
                note_text: item.note_text ?? null,
                color: item.color ?? null,
            }))
            : [];
        const payload = {
            schema: 'cloud-version-v1',
            mode,
            settings: {
                syncContentMode: this.settings.syncContentMode,
                syncContentOrder: this.settings.syncContentOrder,
                imageMode: this.settings.imageMode,
                titleMode: this.settings.titleMode,
                customTitleTemplate: this.settings.customTitleTemplate || '',
                ...(this.settings.stripDouyinTitleHashtags ? { stripDouyinTitleHashtags: true } : {}),
                filenameDateFormat: this.settings.filenameDateFormat || 'yyyy-MM-dd',
                template,
                frontmatterTemplate: mode === 'single' ? (this.settings.frontmatterTemplate || '') : '',
            },
            task: {
                id: task.id,
                url: task.url || '',
                title: task.title ?? null,
                display_title: task.display_title ?? null,
                ai_title: task.ai_title ?? null,
                source_title: task.source_title ?? null,
                source_description: task.source_description ?? null,
                summary: task.summary ?? null,
                note_markdown_content: canonicalizeCloudMarkdown(task.note_markdown_content),
                source_markdown_content: canonicalizeCloudMarkdown(task.source_markdown_content),
                note_content_version: task.note_content_version ?? 0,
                source_content_version: task.source_content_version ?? 0,
                source_date: task.source_date ?? null,
                duration_seconds: task.duration_seconds ?? null,
                content_type: task.content_type ?? null,
                content_source: task.content_source || '',
                created_at: task.created_at || '',
                ai_folder: task.ai_folder ?? null,
                ai_entities: this.getCleanAiEntities(task),
                ai_one_liner: task.ai_one_liner ?? null,
                tags: normalizeTaskTagNames(task.tags),
                highlights: canonicalHighlights,
                local_values: canonicalizeRecord(task.local_values),
                comment_source: canonicalizeRecord(task.comment_source as unknown as Record<string, unknown> | null | undefined),
                required_assets: canonicalRequiredAssets,
            },
        };
        return await sha256(JSON.stringify(payload));
    }

    private async tryKeepLocalBeforeAssetDownload(
        vault: Vault,
        task: SyncTask,
        mappedPath: string | undefined,
        folder: string,
        restoring: boolean,
        collisionTask: boolean,
        mode: 'single' | 'daily',
        cloudVersionKey: string,
    ): Promise<SyncResult | null> {
        if (
            task.desktop_input
            || task.subscription_context
            || this.noteReplacement.has(task.id)
            || this.keptLocalConflictVersions[task.id] !== cloudVersionKey
        ) {
            return null;
        }
        if (mode === 'daily') {
            const mergedBase = this.sanitizeFilenameSegment(`${this.formatDateForFilename(task.created_at)}-${this.getSourceLabel(task)}`) || `merged-${task.id}`;
            const targetPath = `${folder}/${mergedBase}.md`;
            const mappedFile = mappedPath ? vault.getFileByPath(mappedPath) : null;
            if (mappedPath && mappedFile) {
                const mappedContent = await vault.read(mappedFile);
                if (this.hasMergeBlock(mappedContent, task.id)) {
                    if (!await this.matchesStoredProof(task.id, mappedContent, 'daily')) {
                        this.clearLocalEditConflict(task.id);
                        this.removePending(task.id);
                        return this.keptLocalModificationResult(mappedPath);
                    }
                    return null;
                }
            }
            const existing = vault.getFileByPath(targetPath);
            if (!existing) return null;
            const existingContent = await vault.read(existing);
            if (restoring && !this.isManagedDailyFile(existingContent)) {
                return null;
            }
            if (this.hasMergeBlock(existingContent, task.id) && !await this.matchesStoredProof(task.id, existingContent, 'daily')) {
                this.clearLocalEditConflict(task.id);
                this.removePending(task.id);
                return this.keptLocalModificationResult(targetPath);
            }
            return null;
        }

        const filename = this.generateFilename(task);
        const filepath = [folder, filename].filter(Boolean).join('/');
        if (mappedPath) {
            const mappedFile = vault.getFileByPath(mappedPath);
            if (mappedFile) {
                const fileContent = await vault.read(mappedFile);
                if (this.hasTaskMarker(fileContent, task.id)) {
                    if (mappedPath !== filepath && !this.isTaskCollisionPath(mappedPath, task.id)) {
                        const existingTarget = vault.getAbstractFileByPath(filepath);
                        if (existingTarget) {
                            if (!(existingTarget instanceof TFile)) {
                                return null;
                            }
                            const targetContent = await vault.read(existingTarget);
                            if (!this.hasTaskMarker(targetContent, task.id)) {
                                return null;
                            }
                            if (fileContent !== targetContent) {
                                this.clearLocalEditConflict(task.id);
                                this.removePending(task.id);
                                return this.keptLocalModificationResult(mappedPath);
                            }
                            if (!await this.matchesStoredProof(task.id, targetContent, 'single')) {
                                this.clearLocalEditConflict(task.id);
                                this.removePending(task.id);
                                return this.keptLocalModificationResult(filepath);
                            }
                            return null;
                        }
                    }
                    if (!await this.matchesStoredProof(task.id, fileContent, 'single')) {
                        this.clearLocalEditConflict(task.id);
                        this.removePending(task.id);
                        return this.keptLocalModificationResult(mappedPath);
                    }
                    return null;
                }
            }
        }

        const existingFile = vault.getFileByPath(filepath);
        if (existingFile) {
            const fileContent = await vault.read(existingFile);
            if (this.hasTaskMarker(fileContent, task.id)) {
                if (!await this.matchesStoredProof(task.id, fileContent, 'single')) {
                    this.clearLocalEditConflict(task.id);
                    this.removePending(task.id);
                    return this.keptLocalModificationResult(filepath);
                }
                return null;
            }
            const collisionPath = this.taskCollisionPath(filepath, task.id);
            const collisionTarget = vault.getAbstractFileByPath(collisionPath);
            if (!collisionTask && !(restoring && !collisionTarget) && collisionTarget instanceof TFile) {
                const collisionContent = await vault.read(collisionTarget);
                if (this.hasTaskMarker(collisionContent, task.id) && !await this.matchesStoredProof(task.id, collisionContent, 'single')) {
                    this.clearLocalEditConflict(task.id);
                    this.removePending(task.id);
                    return this.keptLocalModificationResult(collisionPath);
                }
            }
        }
        return null;
    }

    private keptLocalModificationResult(
        filepath: string,
        reason = '已按用户选择保留当前本地修改',
    ): SyncResult {
        return {
            filepath,
            skipped: true,
            keptLocalModification: true,
            reason,
            pendingAssets: false,
            failedAssets: false,
            localizedAssetCount: 0,
            unlocalizedImages: false,
        };
    }

    private singleNoteCheckBlockedResult(
        filepath: string,
        check: { ok: false; keptLocal?: boolean; reason: string },
        assetResult: Pick<SyncResult, 'pendingAssets' | 'failedAssets' | 'localizedAssetCount' | 'unlocalizedImages'>,
    ): SyncResult {
        if (check.keptLocal) {
            return this.keptLocalModificationResult(filepath, check.reason);
        }
        return {
            filepath,
            skipped: true,
            localEditConflict: true,
            reason: check.reason,
            ...assetResult,
        };
    }

    private async checkSingleNoteUpdate(
        file: TFile,
        before: string,
        rendered: string,
        task: SyncTask,
        cloudVersionKey: string,
    ): Promise<
        | { ok: true; next: string; force: boolean; unchanged: boolean }
        | { ok: false; keptLocal: true; reason: string }
        | { ok: false; keptLocal?: false; reason: string }
    > {
        const proposedHash = cloudVersionKey;
        let next: string;
        try {
            next = preserveLocalProperties(
                before,
                preserveLocalTemplateValues(before, rendered, task.id, task.local_values, this.settings.frontmatterTemplate),
            );
        } catch (error) {
            const authorized = this.noteReplacement.get(task.id);
            if (authorized !== undefined) {
                const beforeMatches = before === authorized.before;
                const proposedMatches = this.matchesAuthorizedProposed(authorized, rendered, proposedHash);
                if (beforeMatches && proposedMatches) {
                    return { ok: true, next: rendered, force: true, unchanged: rendered === before };
                }
                delete this.keptLocalConflictVersions[task.id];
                this.localEditConflicts.set(task.id, {
                    taskId: task.id,
                    filepath: file.path,
                    before,
                    proposed: rendered,
                    proposedHash,
                    mode: 'single',
                });
                return { ok: false, reason: '确认后本地或云端内容已变化，请重新查看差异后再应用云端更新' };
            }
            if (this.keptLocalConflictVersions[task.id] === proposedHash) {
                this.clearLocalEditConflict(task.id);
                this.removePending(task.id);
                return { ok: false, keptLocal: true, reason: '已按用户选择保留当前本地修改' };
            }
            delete this.keptLocalConflictVersions[task.id];
            this.localEditConflicts.set(task.id, {
                taskId: task.id,
                filepath: file.path,
                before,
                proposed: rendered,
                proposedHash,
                mode: 'single',
            });
            return {
                ok: false,
                reason: error instanceof Error
                    ? `本地笔记 YAML 属性解析失败（${error.message}），已保留原文件；请修复 YAML 或确认备份后应用云端更新`
                    : '检测到本地笔记 YAML 属性损坏，已保留原文件；请修复 YAML 或确认备份后应用云端更新',
            };
        }
        const authorized = this.noteReplacement.get(task.id);
        if (authorized !== undefined) {
            const beforeMatches = before === authorized.before;
            const proposedMatches = this.matchesAuthorizedProposed(authorized, next, proposedHash);
            if (!beforeMatches || !proposedMatches) {
                delete this.keptLocalConflictVersions[task.id];
                this.localEditConflicts.set(task.id, {
                    taskId: task.id,
                    filepath: file.path,
                    before,
                    proposed: next,
                    proposedHash,
                    mode: 'single',
                });
                return { ok: false, reason: '确认后本地或云端内容已变化，请重新查看差异后再应用云端更新' };
            }
            return { ok: true, next, force: true, unchanged: next === before };
        }
        if (next === before) {
            return { ok: true, next, force: false, unchanged: true };
        }
        if (await this.matchesStoredProof(task.id, before, 'single')) {
            return { ok: true, next, force: false, unchanged: false };
        }
        if (this.keptLocalConflictVersions[task.id] === proposedHash) {
            this.clearLocalEditConflict(task.id);
            this.removePending(task.id);
            return { ok: false, keptLocal: true, reason: '已按用户选择保留当前本地修改' };
        }
        delete this.keptLocalConflictVersions[task.id];
        this.localEditConflicts.set(task.id, {
            taskId: task.id,
            filepath: file.path,
            before,
            proposed: next,
            proposedHash,
            mode: 'single',
        });
        return {
            ok: false,
            reason: '检测到本地笔记已被编辑，已保留原正文；请确认备份后再应用云端更新',
        };
    }

    private async modifyPreservingLocal(
        vault: Vault,
        file: TFile,
        content: string,
        task?: SyncTask,
        options?: { before?: string; next?: string; backupBeforeWrite?: boolean },
    ): Promise<string> {
        const before = options?.before ?? await vault.read(file);
        const next = options?.next ?? preserveLocalProperties(before, task ? preserveLocalTemplateValues(before,content,task.id,task.local_values,this.settings.frontmatterTemplate) : content);
        if (options?.backupBeforeWrite && task) {
            await backupNote(vault, task.id, before);
        }
        await vault.process(file, current => {
            if (current !== before) throw new ConcurrentNoteEditError('写入期间笔记已变化，请重试');
            return next;
        });
        return next;
    }

    private async recordSingleNoteProof(taskId: number, filepath: string, writtenContent: string): Promise<void> {
        this.noteContentProofs[taskId] = {
            filepath,
            contentHash: await this.computeSingleNoteHash(writtenContent),
        };
        delete this.keptLocalConflictVersions[taskId];
        this.localEditConflicts.delete(taskId);
        this.noteReplacement.delete(taskId);
    }

    private async recordDailyBlockProof(taskId: number, filepath: string, blockContent: string): Promise<void> {
        this.noteContentProofs[taskId] = {
            filepath,
            contentHash: await sha256(blockContent),
        };
        delete this.keptLocalConflictVersions[taskId];
        this.localEditConflicts.delete(taskId);
        this.noteReplacement.delete(taskId);
    }

    private async renderToVaultUnlocked(
        vault: Vault,
        task: SyncTask,
        folderTemplate: string,
        template: string,
    ): Promise<SyncResult> {
        // Freeze the content settings while downloads and Vault writes await I/O.
        const settings = { ...this.settings };
        const writer = new SyncService(settings, this.fileManager ?? undefined);
        const initialPending = new Set(this.pendingTaskIds);
        const initialCollisions = new Set(this.collisionTaskIds);
        const initialIgnored = new Set(this.ignoredTaskIds);
        const initialKeptLocal: Record<number, string> = { ...this.keptLocalConflictVersions };
        writer.taskFileMap = this.taskFileMap;
        writer.collisionTaskIds = new Set(this.collisionTaskIds);
        writer.ignoredTaskIds = new Set(this.ignoredTaskIds);
        writer.pendingTaskIds = [...this.pendingTaskIds];
        writer.keptLocalConflictVersions = { ...this.keptLocalConflictVersions };
        writer.warnedUnmanagedDailyPaths = this.warnedUnmanagedDailyPaths;
        writer.archiveCollisions = this.archiveCollisions;
        writer.legacyProofs = this.legacyProofs;
        writer.noteContentProofs = this.noteContentProofs;
        writer.localEditConflicts = this.localEditConflicts;
        writer.noteReplacement = this.noteReplacement;
        writer.subscriptionReplacement = this.subscriptionReplacement;
        try {
            return await writer.writeTaskToVault(vault, task, folderTemplate, template);
        } finally {
            this.subscriptionReplacement.delete(task.id);
            this.noteReplacement.delete(task.id);
            for (const id of writer.ignoredTaskIds) {
                if (!initialIgnored.has(id)) {
                    this.markIgnored(id);
                }
            }
            for (const id of initialIgnored) {
                if (!writer.ignoredTaskIds.has(id)) {
                    this.removeIgnored(id);
                }
            }
            const writerPending = new Set(writer.pendingTaskIds);
            for (const id of writerPending) {
                if (!initialPending.has(id)) {
                    this.markPending(id);
                }
            }
            for (const id of initialPending) {
                if (!writerPending.has(id)) {
                    this.removePending(id);
                }
            }
            for (const id of writer.collisionTaskIds) {
                if (!initialCollisions.has(id)) {
                    this.collisionTaskIds.add(id);
                }
            }
            for (const id of initialCollisions) {
                if (!writer.collisionTaskIds.has(id)) {
                    this.collisionTaskIds.delete(id);
                }
            }
            for (const [key, hash] of Object.entries(writer.keptLocalConflictVersions)) {
                const id = Number(key);
                if (initialKeptLocal[id] !== hash) {
                    this.keptLocalConflictVersions[id] = hash;
                }
            }
            for (const [key, initialHash] of Object.entries(initialKeptLocal)) {
                const id = Number(key);
                if (!Object.prototype.hasOwnProperty.call(writer.keptLocalConflictVersions, id)
                    && this.keptLocalConflictVersions[id] === initialHash) {
                    delete this.keptLocalConflictVersions[id];
                }
            }
        }
    }

    private async writeTaskToVault(vault: Vault, task: SyncTask, folderTemplate: string, template: string): Promise<SyncResult> {
        const sourceTask = task;
        const filterSkipReason = getLocalSyncFilterSkipReason(task, this.settings);
        if (filterSkipReason) {
            return {
                filepath: null,
                skipped: true,
                filteredOutLocally: true,
                reason: filterSkipReason,
            };
        }
        if (task.comment_source) {
            if (!isCommentSource(task.comment_source)) throw new Error('评论来源格式无效');
            const prefix = task.comment_source.header_markdown;
            task = { ...task,
                comment_local_link: await commentLocalLink(vault, this.taskFileMap, task.comment_source.main_task_id),
                source_markdown_content: prefix && task.source_markdown_content?.startsWith(prefix)
                    ? task.source_markdown_content.slice(prefix.length) : task.source_markdown_content,
            };
        }
        const validation = this.validateTemplate(template);
        if (!validation.valid) throw new Error(validation.message);
        const mappedPath = this.taskFileMap[task.id];
        const wasIgnored = this.ignoredTaskIds.has(task.id);
        const collisionTask = this.collisionTaskIds.has(task.id);
        const protectLocalRemoval = this.settings.preventReimportAfterLocalRemoval;
        if (protectLocalRemoval && wasIgnored) {
            return this.ignoredResult(task.id);
        }
        const mappedFilePresent = mappedPath ? await this.verifyTaskFile(vault, task.id) : false;
        if (protectLocalRemoval && mappedPath && !mappedFilePresent) {
            this.markIgnored(task.id);
            return this.ignoredResult(task.id);
        }
        const restoring = Boolean(wasIgnored || (mappedPath && !mappedFilePresent));
        let folder = this.resolveFolderPath(task, folderTemplate);
        if ((task.subscription_context || this.isCommentTask(task)) && mappedFilePresent && mappedPath) {
            folder = mappedPath.split('/').slice(0, -1).join('/');
        }
        const conflictMode: 'single' | 'daily' = this.shouldMergeDaily(task) ? 'daily' : 'single';
        const cloudVersionKey = await this.computeCloudVersionKey(sourceTask, conflictMode, template);
        const earlyKeptLocal = await this.tryKeepLocalBeforeAssetDownload(
            vault,
            task,
            mappedPath,
            folder,
            restoring,
            collisionTask,
            conflictMode,
            cloudVersionKey,
        );
        if (earlyKeptLocal) {
            return earlyKeptLocal;
        }
        const selectedTask = task.ack_scope ? {
            ...task,
            note_markdown_content: this.settings.syncContentMode === 'source' ? null : task.note_markdown_content,
            source_markdown_content: this.settings.syncContentMode === 'note' ? null : task.source_markdown_content,
        } : task;
        const referenceFolder = this.shouldMergeDaily(task) && mappedFilePresent && mappedPath
            ? mappedPath.split('/').slice(0, -1).join('/') : folder;
        const localized = await this.localizeTaskImages(vault, selectedTask, folder, referenceFolder);
        // Explicit custom template variables retain their existing meaning.
        // Only the selected fields are localized; additional remote images in
        // a custom template will be caught by the final-file verification.
        const localizedTask = task.ack_scope ? {
            ...task,
            note_markdown_content: this.settings.syncContentMode === 'source' ? task.note_markdown_content : localized.task.note_markdown_content,
            source_markdown_content: this.settings.syncContentMode === 'note' ? task.source_markdown_content : localized.task.source_markdown_content,
        } : localized.task;
        const assetResult = {
            pendingAssets: localized.pendingAssets,
            failedAssets: localized.failedAssets,
            localizedAssetCount: localized.localizedAssetCount,
            unlocalizedImages: [localizedTask.note_markdown_content, localizedTask.source_markdown_content]
                .some(hasUnlocalizedImages)
                || (this.settings.imageMode === 'disabled'
                    && [selectedTask.note_markdown_content, selectedTask.source_markdown_content]
                        .some(markdown => Boolean(markdown && (markdown.includes('![') || /<img\b/i.test(markdown))))),
        };
        if (localizedTask.desktop_input) {
            localizedTask.title = localizedTask.ai_title || null;
        }
        let body = this.renderBodyTemplate(template, localizedTask);
        if (task.ack_scope?.image_mode === 'disabled' && this.settings.imageMode === 'disabled') body = this.stripImages(body) || '';
        const finalize = async (result: SyncResult): Promise<SyncResult> => {
            if (!task.ack_scope || result.skipped || !result.filepath) return result;
            return this.verifyWrittenTask(vault, task, selectedTask, localized, result);
        };
        if (localized.pendingAssets) {
            body = `${body}\n\n> 图片仍在处理中（任务 #${task.id}），稍后会自动重试。`;
        }
        if (localized.failedAssets) {
            body = `${body}\n\n> 部分图片下载失败（任务 #${task.id}），请在 clip2md 网站同步页重试。`;
        }

        // The note can be moved while an image request is in flight.
        if (protectLocalRemoval && mappedPath && !await this.verifyTaskFile(vault, task.id)) {
            this.markIgnored(task.id);
            return this.ignoredResult(task.id);
        }

        if (localizedTask.desktop_input) {
            const result = await this.writeDesktopAI(vault,localizedTask,folder,body,assetResult,mappedPath);
            return finalize(result);
        }
        if (localizedTask.subscription_context) {
            try {
                return finalize(await this.writeSubscription(vault, localizedTask, folder, body, assetResult, mappedPath));
            } catch (error) {
                if (error instanceof SubscriptionConflict) return {
                    filepath: mappedPath || null, skipped: true, subscriptionConflict: true, reason: error.message,
                };
                throw error;
            }
        }
        if (this.shouldMergeDaily(localizedTask)) {
            return finalize(await this.renderMergedTask(vault, localizedTask, folder, body, assetResult, restoring, cloudVersionKey));
        }

        const content = this.renderSingleTask(localizedTask, body, true);

        const filename = this.generateFilename(localizedTask);
        const filepath = [folder, filename].filter(Boolean).join('/');

        await this.ensureFolder(vault, folder);

        if (mappedPath) {
            const mappedFile = vault.getFileByPath(mappedPath);
            if (mappedFile) {
                const fileContent = await vault.read(mappedFile);
                if (this.hasTaskMarker(fileContent, task.id)) {
                    if (mappedPath !== filepath) {
                        if (this.isTaskCollisionPath(mappedPath, task.id)) {
                            const check = await this.checkSingleNoteUpdate(mappedFile, fileContent, content, task, cloudVersionKey);
                            if (!check.ok) {
                                return this.singleNoteCheckBlockedResult(mappedPath, check, assetResult);
                            }
                            const written = check.unchanged
                                ? fileContent
                                : await this.modifyPreservingLocal(vault, mappedFile, content, task, {
                                    before: fileContent,
                                    next: check.next,
                                    backupBeforeWrite: check.force,
                                });
                            await this.recordSingleNoteProof(task.id, mappedPath, written);
                            this.taskFileMap[task.id] = mappedPath;
                            this.collisionTaskIds.add(task.id);
                            return finalize(this.completedResult(task.id, mappedPath, assetResult));
                        }
                        const existingTarget = vault.getAbstractFileByPath(filepath);
                        if (existingTarget) {
                            if (!(existingTarget instanceof TFile)) {
                                return {
                                    filepath: null,
                                    skipped: true,
                                    reason: `目标路径 ${filename} 已被文件夹占用，已跳过`,
                                };
                            }
                            const targetContent = await vault.read(existingTarget);
                            if (this.hasTaskMarker(targetContent, task.id)) {
                                const authorized = this.noteReplacement.get(task.id);
                                const computeDuplicateNext = (targetText: string): string => {
                                    try {
                                        return preserveLocalProperties(
                                            targetText,
                                            preserveLocalTemplateValues(targetText, content, task.id, task.local_values, this.settings.frontmatterTemplate),
                                        );
                                    } catch {
                                        return content;
                                    }
                                };
                                const duplicateDiffers = fileContent !== targetContent;
                                if (duplicateDiffers || authorized !== undefined) {
                                    const latestMapped = await vault.read(mappedFile);
                                    const latestTarget = await vault.read(existingTarget);
                                    const nextTarget = computeDuplicateNext(latestTarget);
                                    const proposedHash = cloudVersionKey;
                                    const duplicateBefore = `<!-- ${mappedPath} -->\n${latestMapped}\n\n<!-- ${filepath} -->\n${latestTarget}`;
                                    const beforeMatches = authorized !== undefined && authorized.before === duplicateBefore;
                                    const proposedMatches = authorized !== undefined && this.matchesAuthorizedProposed(authorized, nextTarget, proposedHash);
                                    if (!beforeMatches || !proposedMatches) {
                                        if (authorized === undefined && this.keptLocalConflictVersions[task.id] === proposedHash) {
                                            this.clearLocalEditConflict(task.id);
                                            this.removePending(task.id);
                                            return this.keptLocalModificationResult(mappedPath);
                                        }
                                        delete this.keptLocalConflictVersions[task.id];
                                        this.localEditConflicts.set(task.id, {
                                            taskId: task.id,
                                            filepath: mappedPath,
                                            before: duplicateBefore,
                                            proposed: nextTarget,
                                            proposedHash,
                                            mode: 'single',
                                        });
                                        return {
                                            filepath: mappedPath,
                                            skipped: true,
                                            localEditConflict: true,
                                            reason: authorized !== undefined
                                                ? '确认后本地副本或云端内容已变化，请重新查看差异后再合并'
                                                : `目标路径 ${filename} 已存在同任务副本，且与原文件 ${mappedPath} 正文不同，已保留双方文件`,
                                            ...assetResult,
                                        };
                                    }
                                    await backupNote(vault, task.id, latestMapped);
                                    await backupNote(vault, task.id, latestTarget);
                                    const written = nextTarget === latestTarget
                                        ? latestTarget
                                        : await this.modifyPreservingLocal(vault, existingTarget, content, task, {
                                            before: latestTarget,
                                            next: nextTarget,
                                            backupBeforeWrite: false,
                                        });
                                    const postWriteMapped = await vault.read(mappedFile);
                                    if (postWriteMapped !== latestMapped) {
                                        await backupNote(vault, task.id, postWriteMapped);
                                        this.noteReplacement.delete(task.id);
                                        delete this.keptLocalConflictVersions[task.id];
                                        this.localEditConflicts.set(task.id, {
                                            taskId: task.id,
                                            filepath: mappedPath,
                                            before: `<!-- ${mappedPath} -->\n${postWriteMapped}\n\n<!-- ${filepath} -->\n${written}`,
                                            proposed: written,
                                            proposedHash,
                                            mode: 'single',
                                        });
                                        return {
                                            filepath: mappedPath,
                                            skipped: true,
                                            localEditConflict: true,
                                            reason: '合并期间原稿出现新编辑，已备份并保留原稿与映射，请重新确认',
                                            ...assetResult,
                                        };
                                    }
                                    // Separate merge write from old-copy deletion: never auto-trash mappedFile
                                    // during merge so concurrent edits arriving after read can never be lost.
                                    await this.recordSingleNoteProof(task.id, filepath, written);
                                    this.taskFileMap[task.id] = filepath;
                                    return finalize(this.completedResult(task.id, filepath, assetResult));
                                }
                                // Automatic sync with an identical target copy: update target safely if needed,
                                // and preserve the old path copy instead of trashing it automatically so any
                                // concurrent or fresh edit to mappedFile can never be lost without confirmation.
                                const check = await this.checkSingleNoteUpdate(existingTarget, targetContent, content, task, cloudVersionKey);
                                if (!check.ok) {
                                    return this.singleNoteCheckBlockedResult(filepath, check, assetResult);
                                }
                                const written = check.unchanged
                                    ? targetContent
                                    : await this.modifyPreservingLocal(vault, existingTarget, content, task, {
                                        before: targetContent,
                                        next: check.next,
                                        backupBeforeWrite: check.force,
                                    });
                                await this.recordSingleNoteProof(task.id, filepath, written);
                                this.taskFileMap[task.id] = filepath;
                                return finalize(this.completedResult(task.id, filepath, assetResult));
                            }
                            return {
                                filepath: null,
                                skipped: true,
                                reason: `目标文件 ${filename} 已存在且不含任务标记，无法重命名，已跳过`,
                            };
                        }
                        const check = await this.checkSingleNoteUpdate(mappedFile, fileContent, content, task, cloudVersionKey);
                        if (!check.ok) {
                            return this.singleNoteCheckBlockedResult(mappedPath, check, assetResult);
                        }
                        if (check.force) {
                            await backupNote(vault, task.id, fileContent);
                        }
                        await vault.rename(mappedFile, filepath);
                        // Immediately update the task path mapping once rename succeeds so any subsequent
                        // body-write conflict or failure cannot leave taskFileMap pointing to the old path.
                        this.taskFileMap[task.id] = filepath;
                        if (this.noteContentProofs[task.id]?.filepath === mappedPath) {
                            this.noteContentProofs[task.id] = {
                                ...this.noteContentProofs[task.id],
                                filepath,
                            };
                        }
                        const targetFile = vault.getFileByPath(filepath);
                        if (!targetFile) {
                            throw new Error(`无法定位同步文件 ${filepath}`);
                        }
                        let written: string;
                        if (check.unchanged) {
                            written = fileContent;
                        } else {
                            try {
                                written = await this.modifyPreservingLocal(vault, targetFile, content, task, {
                                    before: fileContent,
                                    next: check.next,
                                    backupBeforeWrite: false,
                                });
                            } catch (error) {
                                if (error instanceof ConcurrentNoteEditError) {
                                    const latest = await vault.read(targetFile);
                                    let proposed = content;
                                    try {
                                        proposed = preserveLocalProperties(
                                            latest,
                                            preserveLocalTemplateValues(latest, content, task.id, task.local_values, this.settings.frontmatterTemplate),
                                        );
                                    } catch {
                                        proposed = content;
                                    }
                                    const proposedHash = cloudVersionKey;
                                    this.markPending(task.id);
                                    delete this.keptLocalConflictVersions[task.id];
                                    this.localEditConflicts.set(task.id, {
                                        taskId: task.id,
                                        filepath,
                                        before: latest,
                                        proposed,
                                        proposedHash,
                                        mode: 'single',
                                    });
                                    return {
                                        filepath,
                                        skipped: true,
                                        localEditConflict: true,
                                        reason: '写入期间检测到本地新编辑，已保留原正文；请确认后再应用云端更新',
                                        ...assetResult,
                                    };
                                }
                                throw error;
                            }
                        }
                        await this.recordSingleNoteProof(task.id, filepath, written);
                        this.taskFileMap[task.id] = filepath;
                        return finalize(this.completedResult(task.id, filepath, assetResult));
                    }
                    const check = await this.checkSingleNoteUpdate(mappedFile, fileContent, content, task, cloudVersionKey);
                    if (!check.ok) {
                        return this.singleNoteCheckBlockedResult(mappedPath, check, assetResult);
                    }
                    const written = check.unchanged
                        ? fileContent
                        : await this.modifyPreservingLocal(vault, mappedFile, content, task, {
                            before: fileContent,
                            next: check.next,
                            backupBeforeWrite: check.force,
                        });
                    await this.recordSingleNoteProof(task.id, filepath, written);
                    this.taskFileMap[task.id] = filepath;
                    return finalize(this.completedResult(task.id, filepath, assetResult));
                }
            }
            delete this.taskFileMap[task.id];
        }

        const existingFile = vault.getFileByPath(filepath);
        if (existingFile) {
            const fileContent = await vault.read(existingFile);
            if (this.hasTaskMarker(fileContent, task.id)) {
                const check = await this.checkSingleNoteUpdate(existingFile, fileContent, content, task, cloudVersionKey);
                if (!check.ok) {
                    return this.singleNoteCheckBlockedResult(filepath, check, assetResult);
                }
                const written = check.unchanged
                    ? fileContent
                    : await this.modifyPreservingLocal(vault, existingFile, content, task, {
                        before: fileContent,
                        next: check.next,
                        backupBeforeWrite: check.force,
                    });
                await this.recordSingleNoteProof(task.id, filepath, written);
                this.taskFileMap[task.id] = filepath;
                return finalize(this.completedResult(task.id, filepath, assetResult));
            }
            // A restored task has already been recognized as a safe collision.
            // Preserve the established numbered-file behavior in that case.
            const collisionPath = this.taskCollisionPath(filepath, task.id);
            const collisionTarget = vault.getAbstractFileByPath(collisionPath);
            if (collisionTask || restoring && !collisionTarget)
                return this.createCollisionTaskAtAvailablePath(vault, filepath, task, content, assetResult, finalize);
            if (collisionTarget) {
                if (!(collisionTarget instanceof TFile)) {
                    return {
                        filepath: null,
                        skipped: true,
                        reason: `目标路径 ${collisionPath} 已被文件夹占用，已跳过`,
                    };
                }
                const collisionContent = await vault.read(collisionTarget);
                if (!this.hasTaskMarker(collisionContent, task.id)) {
                    return {
                        filepath: null,
                        skipped: true,
                        reason: `目标文件 ${collisionPath} 已存在且不含任务标记，已跳过`,
                    };
                }
                const check = await this.checkSingleNoteUpdate(collisionTarget, collisionContent, content, task, cloudVersionKey);
                if (!check.ok) {
                    return this.singleNoteCheckBlockedResult(collisionPath, check, assetResult);
                }
                const written = check.unchanged
                    ? collisionContent
                    : await this.modifyPreservingLocal(vault, collisionTarget, content, task, {
                        before: collisionContent,
                        next: check.next,
                        backupBeforeWrite: check.force,
                    });
                await this.recordSingleNoteProof(task.id, collisionPath, written);
                this.taskFileMap[task.id] = collisionPath;
                this.collisionTaskIds.add(task.id);
                return finalize(this.completedResult(task.id, collisionPath, assetResult));
            }
            const createPath = this.nextAvailableMarkdownPath(vault, collisionPath);
            await vault.create(createPath, content);
            await this.recordSingleNoteProof(task.id, createPath, content);
            this.taskFileMap[task.id] = createPath;
            this.collisionTaskIds.add(task.id);
            return finalize(this.completedResult(task.id, createPath, assetResult));
        }

        const createPath = this.nextAvailableMarkdownPath(vault, filepath);

        await vault.create(createPath, content);
        await this.recordSingleNoteProof(task.id, createPath, content);
        this.taskFileMap[task.id] = createPath;
        return finalize(this.completedResult(task.id, createPath, assetResult));
    }

    private async writeDesktopAI(vault: Vault, task: SyncTask, folder: string, body: string,
        assets: Pick<SyncResult, 'pendingAssets'|'failedAssets'|'localizedAssetCount'|'unlocalizedImages'>, mappedPath?: string): Promise<SyncResult> {
        const template=parseDocument(this.settings.frontmatterTemplate.replace(/^---\r?\n/, '').replace(/\r?\n---[ \t]*$/, ''));
        const fields:string[]=['clip2md_ai_title'];
        if(isMap(template.contents))for(const pair of template.contents.items)if(isScalar(pair.key)&&isScalar(pair.value)&&typeof pair.value.value==='string'&&(/\{\{(?:title|note_content)\}\}/.test(pair.value.value)||pair.value.value.includes('{{note_title}}')&&this.getNoteTitle(task)===task.ai_title))fields.push(String(pair.key.value));
        let rendered=this.renderSingleTask(task,body,true);
        if(task.subscription_context)rendered=withMetadata(rendered,{...task.subscription_context,task_id:task.id,title:this.getNoteTitle(task),url:task.url});
        const front=/^(---\r?\n)([\s\S]*?)(\r?\n---)/.exec(rendered);
        if(front) {const doc=parseDocument(front[2]); if(doc.errors.length)throw new LocalAIConflict("笔记属性无效");doc.set('clip2md_ai_title',task.ai_title||'');rendered=front[1]+doc.toString().trimEnd()+front[3]+rendered.slice(front[0].length);}
        await this.ensureFolder(vault,folder);
        const path=mappedPath || this.nextAvailableMarkdownPath(vault,`${folder}/${this.generateFilename(task)}`);
        const file=vault.getFileByPath(path);
        let next:string, warning:string|undefined;
        if(file) {
            const before=await vault.read(file);
            try {
                if(await localSourceChanged(before,task.id))warning="本地原文已修改或原文区缺失，已保留；智能笔记基于回传时的原文快照。";
                next=await updateLocalAI(before,rendered,task.id,task.desktop_input!.id,fields,{ai:task.note_markdown_content||"",title:task.ai_title||""});
            } catch(error) {
                if(!(error instanceof LocalAIConflict))throw error;
                if(this.authorizedDesktopMigrations.get(task.id)!==before) {
                    this.desktopMigrations.set(task.id,{before,rendered,path});
                    return {filepath:path,skipped:true,desktopConflict:true,reason:error.message,...assets};
                }
                // Explicit migration appends a fresh AI region, preserving every original byte.
                const title=slot('title',task.id,999,task.ai_title||'');
                next=await identifyLocalAI(before.replace(/<!-- clip2md-desktop:v1:[^\n]+ -->/g,'').replace(/<!-- \/?clip2md-(?:ai|source|title)(?::v1)?:[^>]+ -->/g,'')+`\n\n## 智能笔记 ${title}\n\n`+slot('ai',task.id,999,task.note_markdown_content||''),task.id,task.desktop_input!.id,[]);
                this.authorizedDesktopMigrations.delete(task.id);
                // Keep the migration layout stable on subsequent updates.
                this.desktopMigrations.delete(task.id);
            }
            await vault.process(file,current=>{if(current!==before)throw new LocalAIConflict('写入期间笔记已变化');return next;});
        } else {
            next=await identifyLocalAI(rendered,task.id,task.desktop_input!.id,fields);
            await vault.create(path,next);
        }
        this.taskFileMap[task.id]=path;
        return {...this.completedResult(task.id,path,assets),warning};
    }

    private async writeSubscription(vault: Vault, task: SyncTask, folder: string, body: string,
        assets: Pick<SyncResult, 'pendingAssets' | 'failedAssets' | 'localizedAssetCount' | 'unlocalizedImages'>,
        mappedPath?: string): Promise<SyncResult> {
        const context = task.subscription_context!;
        const metadata = { ...context, task_id: task.id, title: this.getNoteTitle(task), url: task.url };
        const updateMetadata = (content: string) => {
            const next = withMetadata(content, metadata);
            return task.comment_source
                ? withCommentProperties(
                      next,
                      task.comment_source,
                      task.comment_local_link || null,
                  )
                : next;
        };
        const rendered = this.renderSingleTask(task, body, true);
        let cloud = await managedRegion('cloud', task.id, stripFrontmatter(rendered).trim());
        const links = await managedRegion('links', task.id, '');
        let path = mappedPath;
        let file = path ? vault.getFileByPath(path) : null;
        if (!file) {
            await this.ensureFolder(vault, folder);
            const filename = context.kind === 'daily_report'
                ? `${context.report_date}-博主订阅日报.md` : this.generateFilename(task);
            path = [folder, filename].filter(Boolean).join('/');
            file = vault.getFileByPath(path);
            if (file && !this.hasTaskMarker(await vault.read(file), task.id)) {
                path = this.nextAvailableMarkdownPath(vault, path); file = null;
            }
            if (!file && vault.getAbstractFileByPath(path)) path = this.nextAvailableMarkdownPath(vault, path);
        }
        if (!file) {
            const header = rendered.slice(0, rendered.length - stripFrontmatter(rendered).length);
            await vault.create(path!, updateMetadata(`${header}\n${cloud}\n\n${links}\n\n## 我的批注\n\n`));
        } else {
            const before = await vault.read(file);
            cloud=await managedRegion("cloud",task.id,stripFrontmatter(preserveLocalTemplateValues(before,rendered,task.id,task.local_values,this.settings.frontmatterTemplate)).trim());
            const prior = documentMetadata(before);
            const authorized = this.subscriptionReplacement.get(task.id);
            const force = authorized !== undefined;
            if (force && before !== authorized) throw new SubscriptionConflict('确认后文件已变化，请重新查看差异');
            if (prior && (prior.account_id !== context.account_id || prior.task_id !== task.id)) {
                throw new SubscriptionConflict('文件身份不匹配，已保留原文件');
            }
            let originalCloud = '';
            if (prior && !force) {
                const existing = region(before, 'cloud', task.id);
                originalCloud = existing && existing.body === region(cloud, 'cloud', task.id)!.body
                    ? existing.full : await verifiedRegion(before, 'cloud', task.id);
                await verifiedRegion(before, 'links', task.id);
            } else if (!prior && !force) {
                const proof = this.legacyProofs[task.id];
                if (!proof || proof.filepath !== path || await sha256(before) !== proof.contentHash) {
                    throw new SubscriptionConflict('旧笔记可能包含用户编辑，请查看差异后确认升级；原正文将保留');
                }
            }
            if (force || !prior) await backupSubscription(vault, task.id, before);
            await vault.process(file, current => {
                if (force || !prior) {
                    if (current !== before) throw new SubscriptionConflict('文件正在被编辑，请稍后重试');
                    if (prior && region(current, 'cloud', task.id) && region(current, 'links', task.id)) {
                        return updateMetadata(current.replace(region(current, 'cloud', task.id)!.full, () => cloud)
                            .replace(region(current, 'links', task.id)!.full, () => links));
                    }
                    // Uncertain legacy/broken content remains outside the new managed regions.
                    const kept = force ? stripFrontmatter(current).replace(
                        new RegExp(`<!-- /?clip2md-(?:cloud|links)(?::v1)?:${task.id}[^>]*-->`, 'g'), '') : '';
                    const header = current.slice(0, current.length - stripFrontmatter(current).length);
                    return updateMetadata(`${header}\n${cloud}\n\n${links}\n\n## 我的批注\n\n${kept}`);
                }
                if (region(current, 'cloud', task.id)?.full !== originalCloud
                    || region(current, 'links', task.id)?.full !== region(before, 'links', task.id)?.full) {
                    throw new SubscriptionConflict('同步期间受管理区域已变化，已暂停覆盖');
                }
                return updateMetadata(current.replace(originalCloud, () => cloud));
            });
            this.subscriptionReplacement.delete(task.id);
        }
        this.taskFileMap[task.id] = path!;
        return this.completedResult(task.id, path!, assets);
    }

    private async verifyWrittenTask(vault: Vault, task: SyncTask, selectedTask: SyncTask, localized: LocalizeResult, result: SyncResult): Promise<SyncResult> {
        const filepath = result.filepath!;
        const file = vault.getAbstractFileByPath(filepath);
        if (!(file instanceof TFile)) return { ...result, selectedContentWritten: false };
        const scope = task.subscription_context && !task.desktop_input ? 'subscription-v1' as const : undefined;
        const savedFile = await vault.read(file);
        const rawContent = savedTaskContent(savedFile, task.id, scope);
        const content = !scope && !savedFile.includes('<!-- clip2md-task-start:') ? projectLocalProperties(rawContent,sourcePropertyKeys(this.settings.frontmatterTemplate)) : rawContent;
        const projection = 'local-properties-v1' as const;
        const localPropertyKeys=sourcePropertyKeys(this.settings.frontmatterTemplate);
        const commentMetadata = task.comment_source ? savedCommentProperties(savedFile) : '';
        const commentMetadataValid = !task.comment_source || commentMetadata === JSON.stringify(Object.values(commentProperties(task.comment_source)));
        const commentSourceHash = task.comment_source && commentMetadataValid ? await sha256(commentMetadata) : undefined;
        const hasSelectedNote = Boolean(selectedTask.note_markdown_content?.trim());
        const hasSelectedSource = Boolean(selectedTask.source_markdown_content?.trim());
        const localizedNote = localized.task.note_markdown_content;
        const localizedSource = localized.task.source_markdown_content;
        const highlightedLocalizedSource = localizedSource
            ? renderSourceContentHighlighted(localizedSource, task.highlights)
            : '';
        const noteWritten = !hasSelectedNote || (Boolean(localizedNote?.trim()) && content.includes(localizedNote!));
        const sourceWritten = !hasSelectedSource || (
            Boolean(localizedSource?.trim())
            && (content.includes(localizedSource!) || (Boolean(highlightedLocalizedSource.trim()) && content.includes(highlightedLocalizedSource)))
        );
        const selectedContentWritten = commentMetadataValid
            && (hasSelectedNote || hasSelectedSource)
            && noteWritten
            && sourceWritten;
        if (task.ack_scope?.image_mode === 'disabled' && this.settings.imageMode === 'disabled') {
            return {
                ...result, selectedContentWritten, verifiedAssetIds: [], imageErrors: [],
                imagesOmitted: true, unlocalizedImages: false,
                savedProof: { filepath, contentHash: await sha256(projectProofContent(content,localPropertyKeys)), images: [], scope, commentSourceHash, projection, localPropertyKeys },
            };
        }
        const imageErrors = [...localized.imageErrors];
        if (this.settings.imageMode === 'disabled'
            && [selectedTask.note_markdown_content, selectedTask.source_markdown_content].some(value => value && /!\[|<img\b/i.test(value))) {
            imageErrors.push('所选正文含图片，但图片未设置为本地保存');
        }
        const verifiedAssetIds = new Set<number>();
        const images: SavedSyncProof['images'] = [];
        // HTML, reference and wiki images need a parser-specific mapping; withhold
        // receipts until supported rather than infer success from a file count.
        if (/<img\b|!\[[^\]]*\]\[[^\]]*\]|!\[\[/i.test(content)) {
            imageErrors.push('正文含暂不支持核验的 HTML、引用式或 Wiki 图片，请使用 Markdown 行内图片');
        }
        const refs = [...content.matchAll(markdownImagePattern())];
        if ((content.match(/!\[/g) || []).length !== refs.length) {
            imageErrors.push('正文含无法解析的图片引用，请检查图片语法');
        }
        for (const match of refs) {
            const reference = match[2];
            const path = resolveImagePath(filepath, reference);
            if (!path) {
                imageErrors.push(`图片 ${reference}：仍为远程引用或路径无效`);
                continue;
            }
            const image = vault.getAbstractFileByPath(path);
            if (!(image instanceof TFile)) {
                imageErrors.push(`图片 ${reference} → ${path}：附件不存在`);
                continue;
            }
            try {
                const bytes = await vault.readBinary(image);
                if (!imageExtension(bytes)) throw new Error('附件为空或图片格式无效');
                images.push({ path, hash: await sha256(bytes) });
                for (const saved of localized.images) {
                    if (saved.path === path && saved.id !== undefined) verifiedAssetIds.add(saved.id);
                }
            } catch (error) {
                imageErrors.push(`图片 ${reference} → ${path}：${String(error)}`);
            }
        }
        for (const asset of task.ack_scope!.required_assets) {
            if (asset.status !== 'READY' || !verifiedAssetIds.has(asset.id)) {
                imageErrors.push(`图片 #${asset.id} (${asset.url})：${asset.status !== 'READY' ? `服务端状态 ${asset.status}` : '未在正文中找到已核验的本地附件'}`);
            }
        }
        // A text link to a hosted attachment would also break after cleanup.
        if (content.includes('/api/v1/assets/') || hasHostedMediaReference(content)) {
            imageErrors.push('正文仍包含未保存到本地的托管素材引用');
        }
        return {
            ...result, selectedContentWritten, verifiedAssetIds: [...verifiedAssetIds].sort((a, b) => a - b), imageErrors,
            unlocalizedImages: imageErrors.length > 0,
            savedProof: { filepath, contentHash: await sha256(projectProofContent(content,localPropertyKeys)), images, scope, commentSourceHash, projection, localPropertyKeys },
        };
    }

    private ignoredResult(taskId: number): SyncResult {
        return {
            filepath: null,
            skipped: true,
            ignoredLocally: true,
            reason: `任务 ${taskId} 的原同步内容已在当前 Vault 删除或移走，已按设置忽略`,
        };
    }

    private completedResult(
        taskId: number,
        filepath: string,
        assetResult: Pick<SyncResult, 'pendingAssets' | 'failedAssets' | 'localizedAssetCount' | 'unlocalizedImages'>,
    ): SyncResult {
        if (!assetResult.pendingAssets && !assetResult.failedAssets) {
            this.removeIgnored(taskId);
        }
        return { filepath, skipped: false, ...assetResult };
    }

    private nextAvailableMarkdownPath(vault: Vault, filepath: string): string {
        let candidate = filepath;
        let suffix = 2;
        while (vault.getAbstractFileByPath(candidate)) {
            candidate = appendMarkdownSuffix(filepath, ` ${suffix}`);
            suffix += 1;
        }
        return candidate;
    }

    private taskCollisionPath(filepath: string, taskId: number): string {
        return appendMarkdownSuffix(filepath, ` (任务 ${taskId})`);
    }

    private isTaskCollisionPath(filepath: string, taskId: number): boolean {
        return filepath.endsWith(` (任务 ${taskId}).md`);
    }

    private async createCollisionTaskAtAvailablePath(
        vault: Vault,
        filepath: string,
        task: SyncTask,
        content: string,
        assetResult: Pick<SyncResult, 'pendingAssets' | 'failedAssets' | 'localizedAssetCount' | 'unlocalizedImages'>,
        finalize: (result: SyncResult) => Promise<SyncResult>,
    ): Promise<SyncResult> {
        // Restored tasks must keep the task-specific collision identity. A
        // plain numbered path (for example "Note 2.md") is indistinguishable
        // from an unmanaged user file on the next sync and can become stale.
        const createPath = this.nextAvailableMarkdownPath(
            vault,
            this.taskCollisionPath(filepath, task.id),
        );
        await vault.create(createPath, content);
        await this.recordSingleNoteProof(task.id, createPath, content);
        this.taskFileMap[task.id] = createPath;
        this.collisionTaskIds.add(task.id);
        return finalize(this.completedResult(task.id, createPath, assetResult));
    }

    private async fetchTasksPage(cursor: string | null, limit: number): Promise<SyncBatch> {
        const params = new URLSearchParams({ limit: String(limit), sync_content_mode: this.settings.syncContentMode, sync_image_mode: this.settings.imageMode });
        if (cursor) {
            params.set('cursor', cursor);
        }
        const response = await requestUrl({
            url: `${CLIP2MD_API_BASE_URL}/sync/tasks?${params.toString()}`,
            method: 'GET',
            headers: {
                'X-API-Key': this.settings.apiKey,
                Accept: 'application/json, application/vnd.clip2md.desktop-local-ai-v1+json',
            },
            throw: false,
        });
        if (response.status < 200 || response.status >= 300) {
            throw this.buildRequestError(response.status);
        }

        const body = response.json as unknown;
        if (!isRecord(body) || !Array.isArray(body.items)) {
            throw new Error('服务返回了格式无效的同步任务列表');
        }
        const items = body.items.map(item => parseSyncTask(item));
        return {
            tasks: items.filter(task => this.hasSyncableContent(task)),
            total: typeof body.total === 'number' && Number.isFinite(body.total) ? body.total : items.length,
            nextCursor: typeof body.next_cursor === 'string' ? body.next_cursor : null,
            hasMore: body.has_more === true,
        };
    }

    private hasSyncableContent(task: SyncTask): boolean {
        return Boolean(task.note_markdown_content || task.source_markdown_content);
    }

    private async writeDailyBlockSafely(
        vault: Vault,
        file: TFile,
        filepath: string,
        existingContent: string,
        block: string,
        task: SyncTask,
        assetResult: Pick<SyncResult, 'pendingAssets' | 'failedAssets' | 'localizedAssetCount' | 'unlocalizedImages'>,
        cloudVersionKey: string,
    ): Promise<SyncResult> {
        const nextBlock = preserveLocalTemplateValues(existingContent, block, task.id, task.local_values);
        const hasExistingBlock = this.hasMergeBlock(existingContent, task.id);
        let forceBackup = false;
        if (hasExistingBlock) {
            const currentBlock = savedTaskContent(existingContent, task.id);
            const proposedHash = cloudVersionKey;
            const authorized = this.noteReplacement.get(task.id);
            if (authorized !== undefined) {
                const beforeMatches = currentBlock === authorized.before || existingContent === authorized.before;
                const proposedMatches = this.matchesAuthorizedProposed(authorized, nextBlock, proposedHash);
                if (!beforeMatches || !proposedMatches) {
                    delete this.keptLocalConflictVersions[task.id];
                    this.localEditConflicts.set(task.id, {
                        taskId: task.id,
                        filepath,
                        before: currentBlock,
                        proposed: nextBlock,
                        proposedHash,
                        mode: 'daily',
                    });
                    return {
                        filepath,
                        skipped: true,
                        localEditConflict: true,
                        reason: '确认后本地或云端内容已变化，请重新查看差异后再应用云端更新',
                        ...assetResult,
                    };
                }
                forceBackup = true;
            } else if (nextBlock !== currentBlock) {
                if (!await this.matchesStoredProof(task.id, existingContent, 'daily')) {
                    if (this.keptLocalConflictVersions[task.id] === proposedHash) {
                        this.clearLocalEditConflict(task.id);
                        this.removePending(task.id);
                        return this.keptLocalModificationResult(filepath);
                    }
                    delete this.keptLocalConflictVersions[task.id];
                    this.localEditConflicts.set(task.id, {
                        taskId: task.id,
                        filepath,
                        before: currentBlock,
                        proposed: nextBlock,
                        proposedHash,
                        mode: 'daily',
                    });
                    return {
                        filepath,
                        skipped: true,
                        localEditConflict: true,
                        reason: '检测到按日合并笔记中的任务区块已被编辑，已保留原正文；请确认备份后再应用云端更新',
                        ...assetResult,
                    };
                }
            }
        }
        const next = this.applyDailyFrontmatter(this.upsertMergeBlock(existingContent, task.id, nextBlock), task, true);
        if (forceBackup) {
            await backupNote(vault, task.id, existingContent);
        }
        if (next.content !== existingContent) {
            await vault.process(file, current => {
                if (current !== existingContent) throw new Error('写入期间笔记已变化，请重试');
                return next.content;
            });
        }
        await this.recordDailyBlockProof(task.id, filepath, nextBlock);
        this.taskFileMap[task.id] = filepath;
        return { ...this.completedResult(task.id, filepath, assetResult), warning: this.dailyWarning(filepath, next.warning) };
    }

    private async renderMergedTask(
        vault: Vault,
        task: SyncTask,
        folder: string,
        content: string,
        assetResult: Pick<SyncResult, 'pendingAssets' | 'failedAssets' | 'localizedAssetCount' | 'unlocalizedImages'>,
        restoring: boolean,
        cloudVersionKey: string,
    ): Promise<SyncResult> {
        const mergedBase = this.sanitizeFilenameSegment(`${this.formatDateForFilename(task.created_at)}-${this.getSourceLabel(task)}`) || `merged-${task.id}`;
        const targetPath = `${folder}/${mergedBase}.md`;
        const block = this.buildMergeBlock(task.id, this.getNoteTitle(task), content, task);
        const mappedPath = this.taskFileMap[task.id];
        const mappedFile = mappedPath ? vault.getFileByPath(mappedPath) : null;
        if (mappedFile) {
            const mappedContent = await vault.read(mappedFile);
            if (this.hasMergeBlock(mappedContent, task.id)) {
                return this.writeDailyBlockSafely(vault, mappedFile, mappedPath, mappedContent, block, task, assetResult, cloudVersionKey);
            }
        }
        let filepath = targetPath;
        let existing = vault.getFileByPath(filepath);

        if (restoring && vault.getAbstractFileByPath(filepath)) {
            const existingContent = existing ? await vault.read(existing) : '';
            if (!this.isManagedDailyFile(existingContent)) {
                filepath = this.nextAvailableMarkdownPath(
                    vault,
                    this.taskCollisionPath(filepath, task.id),
                );
                this.collisionTaskIds.add(task.id);
                existing = null;
            }
        }

        if (!existing) {
            const initial = `# ${this.getSourceLabel(task)} · ${this.formatDateForFilename(task.created_at)}\n\n${block}`;
            const rendered = this.applyDailyFrontmatter(initial, task, true).content;
            await this.ensureFolder(vault, folder);
            await vault.create(filepath, rendered);
            await this.recordDailyBlockProof(task.id, filepath, block);
            this.taskFileMap[task.id] = filepath;
            return this.completedResult(task.id, filepath, assetResult);
        }

        const existingContent = await vault.read(existing);
        return this.writeDailyBlockSafely(vault, existing, filepath, existingContent, block, task, assetResult, cloudVersionKey);
    }

    private dailyWarning(path: string, warning?: string): string | undefined {
        if (!warning || this.warnedUnmanagedDailyPaths.has(path)) return undefined;
        this.warnedUnmanagedDailyPaths.add(path);
        return `${path}：${warning}`;
    }

    private applyDailyFrontmatter(content: string, task: SyncTask, strict = false): { content: string; warning?: string } {
        const frontmatter = this.renderDailyFrontmatter(content, task);
        if (strict) {
            const check = validateRenderedFrontmatter(frontmatter, 'daily', this.settings.dailyMergeFrontmatterTemplate);
            if (!check.valid) throw new Error(check.message);
        }
        const managed = /^---\r?\n[\s\S]*?\r?\n---[ \t]*\r?\n<!-- clip2md-daily-frontmatter:v1 -->/;
        if (managed.test(content)) {
            return { content: preserveLocalProperties(content, content.replace(managed, () => `${frontmatter}\n${DAILY_FRONTMATTER_MARKER}`)) };
        }
        if (/^\uFEFF?---[ \t]*(?:\r?\n|$)/.test(content)) {
            return { content, warning: '文件顶部已有手写 frontmatter，已保留；请手动迁移后使用按日合并元数据模板。' };
        }
        return { content: `${frontmatter}\n${DAILY_FRONTMATTER_MARKER}\n\n${content}` };
    }

    private renderDailyFrontmatter(content: string, task: SyncTask): string {
        const tasks = this.collectDailyTasks(content);
        const tags = [...new Set(tasks.flatMap(item => (item.tags || []).map(normalizeTagName).filter(Boolean)))];
        const fileHeading = content.match(/^# (.+) · (\d{4}-\d{2}-\d{2})$/m);
        const date = fileHeading?.[2] || this.formatDateForFilename(task.created_at);
        const source = fileHeading?.[1] || this.getSourceLabel(task);
        const yamlTasks = tasks.flatMap(item => [
            `  - id: ${item.id}`,
            ...(item.title ? [`    title: ${JSON.stringify(item.title)}`] : []),
            ...(item.url ? [`    url: ${JSON.stringify(item.url)}`] : []),
        ]).join('\n') || '  []';
        return this.replaceTemplateVariables(this.settings.dailyMergeFrontmatterTemplate || DEFAULT_DAILY_MERGE_FRONTMATTER_TEMPLATE, {
            '{{title}}': JSON.stringify(`${source} · ${date}`).slice(1, -1),
            '{{date}}': JSON.stringify(date).slice(1, -1),
            '{{source}}': JSON.stringify(source).slice(1, -1),
            '{{tags}}': JSON.stringify(tags),
            '{{task_count}}': String(tasks.length),
            '{{task_ids}}': JSON.stringify(tasks.map(item => item.id)),
            '{{tasks}}': yamlTasks,
        }).trimEnd();
    }

    private collectDailyTasks(content: string): DailyTaskMetadata[] {
        const tasks: DailyTaskMetadata[] = [];
        const seen = new Set<number>();
        const pattern = new RegExp(DAILY_BLOCK_PATTERN.source, 'g');
        let match: RegExpExecArray | null;
        while ((match = pattern.exec(content)) !== null) {
            const id = Number(match[1]);
            if (!Number.isSafeInteger(id) || seen.has(id)) continue;
            seen.add(id);
            const block = match[2];
            const heading = block.match(/^\s*## (.+)$/m)?.[1] || '';
            const encoded = block.match(new RegExp(`^\\s*<!-- clip2md-task-meta:${id}:([^\\s]+) -->`, 'm'))?.[1];
            let metadata: Partial<DailyTaskMetadata> = {};
            if (encoded) {
                try {
                    const parsed: unknown = JSON.parse(decodeURIComponent(encoded));
                    if (isRecord(parsed)) {
                        metadata = {
                            title: typeof parsed.title === 'string' ? parsed.title : heading,
                            url: typeof parsed.url === 'string' ? parsed.url : undefined,
                            tags: Array.isArray(parsed.tags) && parsed.tags.every(tag => typeof tag === 'string')
                                ? parsed.tags : undefined,
                        };
                    }
                } catch { /* Historical or edited blocks retain their visible heading. */ }
            }
            tasks.push({ id, title: metadata.title || heading, url: metadata.url, tags: metadata.tags });
        }
        return tasks;
    }

    private isManagedDailyFile(content: string): boolean {
        return /<!-- clip2md-task-start:\d+ -->/.test(content);
    }

    private hasMergeBlock(content: string, taskId: number): boolean {
        return new RegExp(
            `<!-- clip2md-task-start:${taskId} -->[\\s\\S]*?<!-- clip2md-task-end:${taskId} -->`,
        ).test(content);
    }

    private buildMergeBlock(taskId: number, title: string, content: string, task: SyncTask): string {
        const metadata = encodeURIComponent(JSON.stringify({
            title,
            url: task.url || undefined,
            tags: this.getTaskTags(task),
        }));
        return [
            `<!-- clip2md-task-start:${taskId} -->`,
            `<!-- clip2md-task-meta:${taskId}:${metadata} -->`,
            `## ${title}`,
            '',
            content,
            `<!-- clip2md-task-end:${taskId} -->`,
        ].join('\n');
    }

    private upsertMergeBlock(existing: string, taskId: number, block: string): string {
        const pattern = new RegExp(
            `<!-- clip2md-task-start:${taskId} -->[\\s\\S]*?<!-- clip2md-task-end:${taskId} -->`,
            'm',
        );
        if (pattern.test(existing)) {
            return existing.replace(pattern, () => block);
        }
        const separator = existing.endsWith('\n\n') ? '' : existing.endsWith('\n') ? '\n' : '\n\n';
        return `${existing}${separator}${block}\n`;
    }

    private shouldMergeDaily(task: SyncTask): boolean {
        if (task.comment_source || this.settings.mergeMode !== 'daily') {
            return false;
        }
        const source = (task.content_source || '').toLowerCase();
        return ['wechat', 'qq', 'email'].some(item => source.includes(item));
    }

    private async localizeTaskImages(
        vault: Vault,
        task: SyncTask,
        folder: string,
        referenceFolder = folder,
    ): Promise<LocalizeResult> {
        if (this.settings.imageMode === 'disabled') {
            return {
                task: {
                    ...task,
                    note_markdown_content: this.stripImages(task.note_markdown_content),
                    source_markdown_content: this.stripImages(task.source_markdown_content),
                },
                pendingAssets: false,
                failedAssets: false,
                localizedAssetCount: 0,
                images: [], imageErrors: [],
            };
        }

        const configuredImageFolder = this.settings.imageFolder?.trim() || '';
        const imageBaseFolder = configuredImageFolder
            ? configuredImageFolder === '/' ? '' : this.normalizePathTemplate(configuredImageFolder)
            : [folder, '_assets'].filter(Boolean).join('/');
        const imageFolder = imageBaseFolder
            ? `${imageBaseFolder}/task-${task.id}`
            : `task-${task.id}`;
        let imageFolderReady = false;
        let pendingAssets = false;
        let failedAssets = false;
        const localizedAssets = new Set<string>();
        const images: LocalizeResult['images'] = [];
        const imageErrors: string[] = [];
        const downloaded = new Map<string, string>();

        const localize = async (markdown: string | null): Promise<string | null> => {
            if (!markdown) {
                return markdown;
            }
            const regex = markdownImagePattern();
            const replacements = new Map<string, string | null>();
            const imageMatches: MarkdownImageParts[] = [];
            markdown.replace(regex, (whole: string) => {
                const parsed = parseMarkdownImage(whole);
                if (parsed) {
                    imageMatches.push(parsed);
                }
                return whole;
            });
            for (const { remoteUrl } of imageMatches) {
                const asset = task.ack_scope?.required_assets.find(item => stableImageIdentity(item.url) === stableImageIdentity(remoteUrl)
                    || item.original_url === remoteUrl
                    || apiAssetId(remoteUrl) === item.id);
                const external = sourceImageRequest(remoteUrl);
                if (!isManagedImageUrl(remoteUrl) && !asset && !external) {
                    continue;
                }
                if (replacements.has(remoteUrl)) {
                    continue;
                }

                try {
                    const identity = asset ? `asset:${asset.id}` : external?.url || stableImageIdentity(remoteUrl);
                    const cachedPath = downloaded.get(identity);
                    if (cachedPath) {
                        replacements.set(remoteUrl, this.relativeImageUrl(referenceFolder, cachedPath));
                        continue;
                    }
                    const downloadUrl = asset?.url || external?.url || remoteUrl;
                    const parsedDownload = new URL(downloadUrl, CLIP2MD_API_BASE_URL);
                    const isApiAsset = parsedDownload.origin === new URL(CLIP2MD_API_BASE_URL).origin
                        && parsedDownload.pathname.startsWith('/api/v1/assets/');
                    const response = await requestUrl({
                        url: parsedDownload.toString(),
                        method: 'GET',
                        headers: isApiAsset ? { 'X-API-Key': this.settings.apiKey } : sourceImageRequest(downloadUrl)?.headers || {},
                        throw: false,
                    });
                    if (response.status < 200 || response.status >= 300) {
                        pendingAssets = true;
                        imageErrors.push(`图片 ${remoteUrl} → ${imageFolder}：下载失败 (HTTP ${response.status})`);
                        replacements.set(remoteUrl, null);
                        continue;
                    }
                    const responseType = this.getResponseHeader(response.headers, 'content-type');
                    const bytes = response.arrayBuffer;
                    const extension = imageExtension(bytes);
                    const assetStatus = this.getResponseHeader(response.headers, 'x-asset-status')
                        || (extension || responseType.startsWith('image/') && !responseType.includes('svg') ? 'READY' : 'PENDING');
                    if (assetStatus === 'PENDING' || assetStatus === 'PROCESSING') {
                        pendingAssets = true;
                        imageErrors.push(`图片 ${remoteUrl} → ${imageFolder}：仍在处理中 (${assetStatus})`);
                        replacements.set(remoteUrl, null);
                        continue;
                    }
                    if (assetStatus === 'FAILED') {
                        failedAssets = true;
                        imageErrors.push(`图片 ${remoteUrl} → ${imageFolder}：服务端保存失败`);
                        replacements.set(remoteUrl, null);
                        continue;
                    }

                    if (!extension) {
                        pendingAssets = true;
                        imageErrors.push(`图片 ${remoteUrl} → ${imageFolder}：图片为空或格式无效`);
                        replacements.set(remoteUrl, null);
                        continue;
                    }
                    const baseStem = this.hash(identity);
                    const defaultPath = `${imageFolder}/${baseStem}.${extension}`;
                    if (!imageFolderReady) {
                        await this.ensureFolder(vault, imageFolder);
                        imageFolderReady = true;
                    }
                    const incomingHash = await sha256(bytes);
                    let path = defaultPath;
                    const existingImage = vault.getAbstractFileByPath(defaultPath);
                    if (existingImage && !(existingImage instanceof TFile)) {
                        throw new Error(`图片路径 ${defaultPath} 已被文件夹占用`);
                    }
                    if (!existingImage) {
                        await vault.createBinary(defaultPath, bytes);
                    } else {
                        // A filename alone is not identity proof, and the user may have
                        // edited/annotated the existing local attachment while the note
                        // itself may still skip on a local-edit conflict. Reuse only when
                        // bytes match; otherwise write to a distinct content-hashed sibling
                        // path and switch references only if the note write succeeds.
                        const existingHash = await sha256(await vault.readBinary(existingImage));
                        if (existingHash !== incomingHash) {
                            const suffix = incomingHash.slice(0, 8);
                            let candidate = `${imageFolder}/${baseStem}-${suffix}.${extension}`;
                            let attempt = 1;
                            while (true) {
                                const existingCandidate = vault.getAbstractFileByPath(candidate);
                                if (!existingCandidate) {
                                    await vault.createBinary(candidate, bytes);
                                    path = candidate;
                                    break;
                                }
                                if (!(existingCandidate instanceof TFile)) {
                                    candidate = `${imageFolder}/${baseStem}-${suffix}-${attempt++}.${extension}`;
                                    continue;
                                }
                                const candidateHash = await sha256(await vault.readBinary(existingCandidate));
                                if (candidateHash === incomingHash) {
                                    path = candidate;
                                    break;
                                }
                                candidate = `${imageFolder}/${baseStem}-${suffix}-${attempt++}.${extension}`;
                            }
                        }
                    }
                    localizedAssets.add(stableImageIdentity(remoteUrl));
                    downloaded.set(identity, path);
                    images.push({ url: remoteUrl, path, id: asset?.id });
                    replacements.set(remoteUrl, this.relativeImageUrl(referenceFolder, path));
                } catch (error) {
                    pendingAssets = true;
                    replacements.set(remoteUrl, null);
                    console.warn(`Clip2MD: 图片下载失败 ${remoteUrl}`, error);
                    this.logger?.log('sync.image_failed', { taskId: task.id, stage: 'image' }, 'error', this.operation, error);
                    imageErrors.push(`图片 ${remoteUrl} → ${imageFolder}：${String(error)}`);
                }
            }

            return markdown.replace(regex, (whole: string) => {
                const parsed = parseMarkdownImage(whole);
                if (!parsed) return whole;
                const { altText, remoteUrl, suffix } = parsed;
                if (!replacements.has(remoteUrl)) {
                    return whole;
                }
                const localUrl = replacements.get(remoteUrl);
                if (!localUrl) {
                    return '';
                }
                return `![${altText}](${localUrl}${suffix})`;
            });
        };

        return {
            task: {
                ...task,
                note_markdown_content: await localize(task.note_markdown_content),
                source_markdown_content: await localize(task.source_markdown_content),
            },
            pendingAssets,
            failedAssets,
            localizedAssetCount: localizedAssets.size,
            images, imageErrors,
        };
    }

    private stripImages(markdown: string | null): string | null {
        if (!markdown) {
            return markdown;
        }
        // Preserve image syntax used as code or an escaped example. Keeping
        // offsets lets us remove image nodes without rewriting other text.
        let masked = markdown.replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?^ {0,3}\1[ \t]*$/gm, match => match.replace(/[^\n]/g, ' '));
        masked = masked.replace(/(`+)[^\n]*?\1/g, match => ' '.repeat(match.length));
        const ranges: Array<[number, number]> = [];
        const labels = new Set<string>();
        const definitions = new Set([...masked.matchAll(/^ {0,3}\[([^\]]+)\]:[^\n]*/gm)].map(match => match[1].trim().toLowerCase()));
        for (const pattern of [markdownImagePattern(), /<img\b[^>]*>/gi, /!\[\[[^\]]*\]\]/g]) {
            for (const match of masked.matchAll(pattern)) {
                if (match.index > 0 && masked[match.index - 1] === '\\') continue;
                ranges.push([match.index, match.index + match[0].length]);
            }
        }
        for (const match of masked.matchAll(/!\[([^\]]*)\](?:\[([^\]]*)\])?/g)) {
            const label = (match[2] || match[1]).trim().toLowerCase();
            if (!definitions.has(label) || masked[match.index + match[0].length] === '(' || masked[match.index - 1] === '\\') continue;
            labels.add(label);
            ranges.push([match.index, match.index + match[0].length]);
        }
        let result = markdown;
        const merged: Array<[number, number]> = [];
        for (const range of ranges.sort((a, b) => a[0] - b[0])) {
            const previous = merged[merged.length - 1];
            if (previous && range[0] <= previous[1]) previous[1] = Math.max(previous[1], range[1]);
            else merged.push([...range]);
        }
        for (const [start, end] of merged.reverse()) result = result.slice(0, start) + result.slice(end);
        // Drop image-only definitions, retaining ones also used by text links.
        const withoutDefinitions = result.replace(/^ {0,3}\[([^\]]+)\]:[^\n]*/gm, '');
        return result.replace(/^ {0,3}\[([^\]]+)\]:[^\n]*(?:\n|$)/gm, (whole: string, label: string) =>
            labels.has(label.trim().toLowerCase()) && !withoutDefinitions.toLowerCase().includes(`[${label.trim().toLowerCase()}]`) ? '' : whole);
    }

    private async ensureFolder(vault: Vault, path: string): Promise<void> {
        const parts = path.split('/').filter(Boolean);
        let current = '';
        for (const part of parts) {
            current = current ? `${current}/${part}` : part;
            if (!vault.getAbstractFileByPath(current)) {
                await vault.createFolder(current);
            }
        }
    }

    private hash(value: string): string {
        let hash = 0;
        for (let i = 0; i < value.length; i++) {
            hash = ((hash << 5) - hash + value.charCodeAt(i)) | 0;
        }
        return Math.abs(hash).toString(16);
    }

    private getContentByMode(task: SyncTask): string {
        const mode: SyncContentMode = this.settings.syncContentMode;
        const noteContent = task.note_markdown_content || '';
        const sourceContent = task.source_markdown_content || '';

        if (mode === 'note') {
            return noteContent;
        }
        if (mode === 'source') {
            return sourceContent;
        }

        return this.combineContent(noteContent, sourceContent);
    }

    private combineContent(note: string, source: string): string {
        if (!note.trim()) return source.trim() ? source : '';
        if (!source.trim()) return note;
        return this.settings.syncContentOrder === 'source-first'
            ? `${source}\n\n# 智能笔记\n\n${note}`
            : `${note}\n\n# 原文\n\n${source}`;
    }

    private getSafeAiFolder(task: SyncTask): string {
        const raw = typeof task.ai_folder === 'string' ? task.ai_folder : '';
        const cleaned = this.normalizePathTemplate(raw.replace(/\\/g, '/'));
        return cleaned || 'Inbox';
    }

    private getCleanAiEntities(task: SyncTask): string[] {
        if (!Array.isArray(task.ai_entities)) return [];
        return task.ai_entities
            .map(item => (typeof item === 'string' ? item.trim() : ''))
            .filter(Boolean);
    }

    private generateFrontmatter(task: SyncTask, title: string): string {
        const template = this.settings.frontmatterTemplate;
        const createdAt = formatBeijingDateTime(task.created_at);
        const titleDetails = this.getNoteTitleDetails(task);
        const normalizedTags = this.getTaskTags(task);
        const tagsValue = normalizedTags.length > 0
            ? `[${normalizedTags.map(tag => JSON.stringify(tag)).join(', ')}]`
            : '[]';
        const aiEntities = this.getCleanAiEntities(task);
        const aiEntitiesValue = aiEntities.length > 0
            ? `[${aiEntities.map(entity => JSON.stringify(entity)).join(', ')}]`
            : '[]';
        const aiSummaryText = (task.ai_one_liner || task.summary || '').trim();
        const appendOptionalAiEntities = (renderedYaml: string): string => {
            if (!aiEntities.length || template.includes('{{ai_entities}}')) return renderedYaml;
            const match = /^(\uFEFF?---\r?\n)([\s\S]*?)(\r?\n---[ \t]*(?:\r?\n)?)$/.exec(renderedYaml);
            if (!match) return renderedYaml;
            const doc = parseDocument(match[2]);
            if (doc.errors.length || !isMap(doc.contents) || doc.contents.flow || doc.has('ai_entities')) return renderedYaml;
            return `${match[1]}${match[2].replace(/\r?\n$/, '')}\nai_entities: ${aiEntitiesValue}${match[3]}`;
        };
        const appendOriginalSourceTitle = (renderedYaml: string): string => {
            if (!titleDetails.changed || template.includes('{{source_title}}') || template.includes('{{original_title}}')) {
                return renderedYaml;
            }
            const match = /^(\uFEFF?---\r?\n)([\s\S]*?)(\r?\n---[ \t]*(?:\r?\n)?)$/.exec(renderedYaml);
            if (!match) return renderedYaml;
            const doc = parseDocument(match[2]);
            if (doc.errors.length || !isMap(doc.contents) || doc.contents.flow || doc.has('source_title')) {
                return renderedYaml;
            }
            return `${match[1]}${match[2].replace(/\r?\n$/, '')}\nsource_title: ${JSON.stringify(titleDetails.rawTitle)}${match[3]}`;
        };

        if (template && template.trim()) {
            const replacements = {
                '{{note_title}}': JSON.stringify(titleDetails.title).slice(1, -1),
                '{{title}}': JSON.stringify(title).slice(1, -1),
                '{{source_title}}': JSON.stringify(task.source_title || '').slice(1, -1),
                '{{source_title_or_title}}': JSON.stringify(task.source_title || task.title || `untitled-${task.id}`).slice(1, -1),
                '{{display_title}}': JSON.stringify(task.display_title || task.title || task.source_title || `untitled-${task.id}`).slice(1, -1),
                '{{source_date}}': JSON.stringify(task.source_date || '').slice(1, -1),
                '{{created_at}}': createdAt,
                '{{source}}': JSON.stringify(this.getSourceLabel(task)).slice(1, -1),
                '{{duration}}': JSON.stringify(task.duration_seconds ? this.formatDuration(task.duration_seconds) : '').slice(1, -1),
                '{{content_type}}': JSON.stringify(task.content_type || '').slice(1, -1),
                '{{task_id}}': String(task.id),
                '{{tags}}': tagsValue,
                '{{ai_folder}}': JSON.stringify(this.getSafeAiFolder(task)).slice(1, -1),
                '{{ai_entities}}': aiEntitiesValue,
                '{{ai_summary}}': JSON.stringify(aiSummaryText).slice(1, -1),
                '{{ai_one_liner}}': JSON.stringify((task.ai_one_liner || '').trim()).slice(1, -1),
                '{{url}}': JSON.stringify(task.url || '').slice(1, -1),
            };
            const rendered = renderLocalPropertyValues(
                template,
                task.local_values || {},
                masked => this.replaceTemplateVariables(masked, replacements),
            );
            return appendOriginalSourceTitle(appendOptionalAiEntities(rendered));
        }

        // 默认格式
        const lines: string[] = ['---'];
        lines.push(`title: ${JSON.stringify(titleDetails.title)}`);
        if (titleDetails.changed) {
            lines.push(`source_title: ${JSON.stringify(titleDetails.rawTitle)}`);
        }
        lines.push(`date: ${JSON.stringify(task.source_date || '')}`);
        lines.push(`created_at: "${createdAt}"`);
        if (task.duration_seconds) {
            lines.push(`duration: "${this.formatDuration(task.duration_seconds)}"`);
        }
        if (task.content_type) {
            lines.push(`content_type: ${JSON.stringify(task.content_type)}`);
        }
        lines.push(`tags: ${tagsValue}`);
        if (aiEntities.length > 0) {
            lines.push(`ai_entities: ${aiEntitiesValue}`);
        }
        lines.push(`url: ${JSON.stringify(task.url || '')}`);
        lines.push(`task_id: ${task.id}`);
        lines.push('---');
        return lines.join('\n');
    }

    private formatDuration(seconds: number): string {
        const h = Math.floor(seconds / 3600);
        const m = Math.floor((seconds % 3600) / 60);
        if (h > 0) {
            return `${h}h${m}m`;
        }
        return `${m}m`;
    }

    private getNoteTitleDetails(task: SyncTask): ResolvedNoteTitle {
        return resolveNoteTitleDetails(this.settings, task, this.getSourceLabel(task), this.formatDateForFilename(task.created_at));
    }

    private getNoteTitle(task: SyncTask): string {
        return this.getNoteTitleDetails(task).title;
    }

    private getTaskTags(task: SyncTask): string[] {
        const base = normalizeTaskTagNames(task.tags);
        if (!this.settings.stripDouyinTitleHashtags || !isDouyinTask(task)) {
            return base;
        }
        return mergeTaskTags(base, this.getNoteTitleDetails(task).hashtags);
    }

    private renderSingleTask(task: SyncTask, body: string, strict = false): string {
        const title = task.title || this.extractTitle(task.note_markdown_content || task.source_markdown_content || '');
        const frontmatter = this.generateFrontmatter(task, title);
        if (strict) {
            const check = validateRenderedFrontmatter(frontmatter, 'single', this.settings.frontmatterTemplate);
            if (!check.valid) throw new Error(check.message);
        }
        const marker = `<!-- biji-task-id:${task.id} -->`;
        const content = [frontmatter, marker, body].filter(Boolean).join('\n\n');
        return task.comment_source
            ? withCommentProperties(
                  content,
                  task.comment_source,
                  task.comment_local_link || null,
              )
            : content;
    }

    private renderBodyTemplate(template: string, task: SyncTask): string {
        const title = task.title || this.extractTitle(task.note_markdown_content || task.source_markdown_content || '');
        const noteContent = task.note_markdown_content || '';
        const sourceContent = task.source_markdown_content || '';
        const sourceContentHighlighted = renderSourceContentHighlighted(sourceContent, task.highlights);
        const highlightsMarkdown = renderHighlightsMarkdown(task.highlights);
        const content = this.getContentByMode(task);
        const tagsStr = this.getTaskTags(task).join(', ');
        const createdAt = formatBeijingDateTime(task.created_at);

        const replacements: Record<string,string> = {
            '{{note_title}}': this.getNoteTitle(task),
            '{{title}}': title,
            '{{source_title}}': task.source_title || '',
            '{{source_title_or_title}}': task.source_title || task.title || `untitled-${task.id}`,
            '{{display_title}}': task.display_title || task.title || task.source_title || `untitled-${task.id}`,
            '{{content}}': content,
            '{{note_content}}': noteContent,
            '{{source_content}}': sourceContent,
            '{{source_content_highlighted}}': sourceContentHighlighted,
            '{{highlights}}': highlightsMarkdown,
            '{{url}}': task.url,
            '{{date}}': task.source_date || '',
            '{{created_at}}': createdAt,
            '{{created_date}}': this.formatDateForFilename(task.created_at),
            '{{source}}': this.getSourceLabel(task),
            '{{duration}}': task.duration_seconds ? this.formatDuration(task.duration_seconds) : '',
            '{{content_type}}': task.content_type || '',
            '{{task_id}}': String(task.id),
            '{{tags}}': tagsStr,
            '{{ai_folder}}': this.getSafeAiFolder(task),
            '{{ai_entities}}': this.getCleanAiEntities(task).join(', '),
            '{{ai_summary}}': (task.ai_one_liner || task.summary || '').trim(),
            '{{ai_one_liner}}': (task.ai_one_liner || '').trim(),
        };
        for(const name of Object.keys(LOCAL_VARIABLES)) {
            const value = task.local_values?.[name];
            replacements[`{{${name}}}`] = value === undefined ? ''
                : ['local_cover', 'local_media', 'local_gallery'].includes(name) ? renderLocalMedia(name, value)
                : name === 'local_transcript' ? renderLocalTranscript(value, task.local_values?.local_media || [])
                : name === 'local_source_note' ? renderLocalSourceNote(value)
                : name === 'local_assets' && Array.isArray(value) ? value.map(file=>`[本地素材](/${encodeURI(file)})`).join('\n\n')
                : name === 'local_transcript_link' ? `[本地转写](/${encodeURI(String(value))})` : String(value);
        }
        if(task.desktop_input) {
            let index=0;
            return template.replace(/\{\{[a-z_]+\}\}/g,token=>{
                const occurrence=index++;
                if(token==='{{content}}') {
                    const ai=this.settings.syncContentMode==='source'||!noteContent.trim()?'':slot('ai',task.id,occurrence,noteContent);
                    const source=this.settings.syncContentMode==='note'||!sourceContent.trim()?'':slot('source',task.id,occurrence,sourceContent);
                    return this.combineContent(ai, source);
                }
                if(token==='{{note_content}}')return slot('ai',task.id,occurrence,noteContent);
                if(token==='{{source_content}}')return slot('source',task.id,occurrence,sourceContent);
                if(token==='{{source_content_highlighted}}')return slot('source',task.id,occurrence,sourceContentHighlighted);
                if(token==='{{title}}' || token==='{{note_title}}' && this.getNoteTitle(task)===task.ai_title)return slot('title',task.id,occurrence,task.ai_title||'');
                return replacements[token] ?? token;
            });
        }
        let occurrence=0;
        return template.replace(/\{\{([a-z_]+)\}\}/g,(token,name:string)=>{
            if (!(name in LOCAL_VARIABLES)) return replacements[token] ?? token;
            const value = replacements[token] || '';
            // Keep embeds outside HTML-comment blocks so Markdown renders them.
            return renderLocalToken(name, task.id, occurrence++, value && ['local_cover', 'local_media', 'local_gallery'].includes(name) ? `\n\n${value}\n\n` : value);
        });
    }

    private extractTitle(markdown: string): string {
        const match = markdown.match(/^#\s+(.+)$/m);
        if (match) {
            return match[1];
        }
        const firstLine = markdown.split('\n').find(line => line.trim());
        return firstLine ? firstLine.substring(0, 50) : '无标题';
    }

    private generateFilename(task: SyncTask): string {
        const resolved = this.replaceTaskVariables(this.settings.filenameTemplate || '{{created_date}}-{{title}}', task);
        const segments = resolved
            .split('/')
            .map(segment => segment.trim())
            .filter(segment => Boolean(segment) && segment !== '.' && segment !== '..');
        const rawFilename = segments.pop() || '';
        const withoutExt = rawFilename.replace(/\.md$/i, '');
        const fallbackTitle = `untitled-${task.id}`;
        const safeBase = this.sanitizeFilenameSegment(withoutExt || fallbackTitle) || fallbackTitle;
        return `${safeBase}.md`;
    }

    private isCommentTask(task: SyncTask): boolean {
        return !!task.comment_source || task.content_source === 'comment_supplement'
            || task.subscription_context?.kind === 'comment_supplement';
    }

    private resolveFolderPath(task: SyncTask, folderTemplate: string): string {
        const context = task.subscription_context;
        if (this.isCommentTask(task)) {
            const configured = this.settings.commentFolder?.trim();
            if (configured) {
                const resolved = this.normalizePathTemplate(this.replaceTaskVariables(configured, task));
                return resolved || 'Clip2MD';
            }
            const mainId = task.comment_source?.main_task_id || context?.original_task_id;
            if (mainId && this.taskFileMap[mainId]) {
                return this.taskFileMap[mainId].split('/').slice(0, -1).join('/');
            }
        }
        if (context) {
            const config = resolvedArchiveConfig(archiveConfig(this.settings.subscriptionAccounts?.[context.account_id]), this.settings.targetFolder);
            if (context.kind === 'daily_report') folderTemplate = config.reportFolder;
            else if (context.kind === 'comment_supplement' && context.original_task_id && this.taskFileMap[context.original_task_id]) {
                return this.taskFileMap[context.original_task_id].split('/').slice(0, -1).join('/');
            } else if (config.enabled) {
                folderTemplate = config.bloggers[String(context.subscription_id)]?.folder || config.folderTemplate;
                if (!config.bloggers[String(context.subscription_id)]?.folder && this.archiveCollisions.has(context.subscription_id!)) {
                    folderTemplate += '-{{subscription_id}}';
                }
            }
        }
        const resolved = this.replaceTaskVariables(folderTemplate || 'Clip2MD', task);
        const normalized = this.normalizePathTemplate(resolved);
        return normalized || 'Clip2MD';
    }

    private replaceTaskVariables(template: string, task: SyncTask): string {
        const title = task.title || this.extractTitle(task.note_markdown_content || task.source_markdown_content || '') || `untitled-${task.id}`;
        const createdAt = formatBeijingDateTime(task.created_at);
        const replacements: Record<string, string> = {
            '{{platform}}': task.subscription_context ? safeArchiveSegment(task.subscription_context.platform || '') : '',
            '{{blogger_name}}': task.subscription_context ? safeArchiveSegment(bloggerName(task.subscription_context)) : '',
            '{{blogger_id}}': task.subscription_context ? safeArchiveSegment(task.subscription_context.blogger_id || '') : '',
            '{{subscription_id}}': String(task.subscription_context?.subscription_id || ''),
            '{{note_title}}': this.sanitizeFilenameSegment(this.getNoteTitle(task)),
            '{{title}}': title || `untitled-${task.id}`,
            '{{source_title}}': this.sanitizeFilenameSegment(task.source_title || ''),
            '{{source_title_or_title}}': this.sanitizeFilenameSegment(task.source_title || task.title || '') || `untitled-${task.id}`,
            '{{display_title}}': this.sanitizeFilenameSegment(task.display_title || task.title || task.source_title || '') || `untitled-${task.id}`,
            '{{date}}': task.source_date || '',
            '{{created_at}}': createdAt,
            '{{created_date}}': this.formatDateForFilename(task.created_at),
            '{{source}}': this.getSourceLabel(task),
            '{{tags}}': this.getTaskTags(task).join(', '),
            '{{ai_folder}}': this.getSafeAiFolder(task),
            '{{ai_entities}}': this.getCleanAiEntities(task).map(e => this.sanitizeFilenameSegment(e)).join(', '),
            '{{ai_summary}}': this.sanitizeFilenameSegment((task.ai_one_liner || task.summary || '').trim()),
            '{{ai_one_liner}}': this.sanitizeFilenameSegment((task.ai_one_liner || '').trim()),
            '{{task_id}}': String(task.id),
            '{{content_type}}': task.content_type || '',
            '{{url}}': task.url,
        };

        return this.replaceTemplateVariables(template, replacements);
    }

    private replaceTemplateVariables(template: string, replacements: Record<string, string>): string {
        // Replace only the original template's tokens, keeping values literal.
        for (const name of desktopTokens(template)) if (!("{{"+name+"}}" in replacements)) replacements["{{"+name+"}}"] = "";
        return template.replace(/\{\{[a-z_]+\}\}/g, token => (
            Object.prototype.hasOwnProperty.call(replacements, token)
                ? replacements[token] : token
        ));
    }

    private formatDateForFilename(dateInput: string): string {
        const date = new Date(this.normalizeDateInput(dateInput));
        const year = String(date.getFullYear());
        const month = this.padNumber(date.getMonth() + 1);
        const day = this.padNumber(date.getDate());
        const hours = this.padNumber(date.getHours());
        const minutes = this.padNumber(date.getMinutes());

        return (this.settings.filenameDateFormat || 'yyyy-MM-dd')
            .replace(/yyyy/g, year)
            .replace(/MM/g, month)
            .replace(/dd/g, day)
            .replace(/HH/g, hours)
            .replace(/mm/g, minutes);
    }

    private normalizeDateInput(value: string): string {
        let dateStr = (value || '').trim();
        if (dateStr.includes(' ') && !dateStr.includes('T')) {
            dateStr = dateStr.replace(' ', 'T');
        }
        if (!dateStr.endsWith('Z') && !/[+-]\d{2}:\d{2}$/.test(dateStr)) {
            dateStr += 'Z';
        }
        return dateStr;
    }

    private padNumber(value: number): string {
        return value < 10 ? `0${value}` : String(value);
    }

    private getSourceLabel(task: SyncTask): string {
        const source = (task.content_source || '').toLowerCase();
        if (source.includes('wechat')) return '微信公众号';
        if (source.includes('qq')) return 'QQ';
        if (source.includes('email')) return '邮件';
        if (source.includes('zhihu')) return '知乎';
        return task.content_source || '未知来源';
    }

    private sanitizeFilenameSegment(value: string): string {
        return sanitizePathSegment(value);
    }

    private normalizePathTemplate(path: string): string {
        const segments = path
            .split('/')
            .map(segment => segment.trim())
            .filter(Boolean)
            .map(segment => this.sanitizeFilenameSegment(segment))
            .filter(segment => segment && segment !== '.' && segment !== '..');
        return segments.join('/');
    }

    private relativeImageUrl(noteFolder: string, imagePath: string): string {
        const noteParts = noteFolder.split('/').filter(Boolean);
        const imageParts = imagePath.split('/').filter(Boolean);
        while (noteParts.length && imageParts.length && noteParts[0] === imageParts[0]) {
            noteParts.shift();
            imageParts.shift();
        }
        const relativeParts = [
            ...noteParts.map(() => '..'),
            ...imageParts.map(part => encodeURIComponent(part).replace(/[()]/g, char => char === '(' ? '%28' : '%29')),
        ];
        const relativePath = relativeParts.join('/');
        return relativeParts[0] === '..' ? relativePath : `./${relativePath}`;
    }

    private hasTaskMarker(content: string, taskId: number): boolean {
        return hasTaskId(content, taskId);
    }

    private hasMappedTaskMarker(content: string, taskId: number): boolean {
        // A daily note contains markers for many tasks. Its own task block must
        // still be intact, even if another task's marker remains in the file.
        if (/<!-- clip2md-task-(?:start|end):\d+ -->/.test(content)) {
            return this.hasMergeBlock(content, taskId);
        }
        return this.hasTaskMarker(content, taskId);
    }

    private buildRequestError(status: number): Error {
        const msg = status === 401
            ? 'API Key 无效，请在 clip2md 网站中重新获取'
            : status === 403
                ? '无权限访问，请检查 API Key'
                : status === 404
                    ? '同步接口不存在'
                    : status === 503
                        ? '服务维护中，稍后会自动重试'
                        : `服务返回错误 (${status})`;
        return new SyncRequestError(msg, status);
    }

    private normalizeRequestError(error: unknown): Error {
        if (error instanceof Error) {
            if (error.message.includes('fetch') || error.message.includes('network')) {
                return new Error('无法连接 Clip2MD 官方服务，请检查网络');
            }
            return error;
        }
        return new Error(String(error));
    }

    private getResponseHeader(headers: Record<string, string> | undefined, name: string): string {
        if (!headers) {
            return '';
        }
        const expected = name.toLowerCase();
        for (const key of Object.keys(headers)) {
            if (key.toLowerCase() === expected) {
                return headers[key];
            }
        }
        return '';
    }
}
