import type { AiTagSyncMode, BijiSyncSettings } from './settings';
import type { SyncTask } from './sync';

export const DEFAULT_AI_TAG_PREFIX = 'AI';

export interface TagFormatOptions {
    sanitizeObsidianTags?: boolean;
    aiTagSyncMode?: AiTagSyncMode;
    aiTagPrefix?: string;
}

export type LocalSyncFilterSettings = Pick<
    BijiSyncSettings,
    'localFilterOnlyStarred' | 'localFilterIncludeTags' | 'localFilterExcludeTags'
> & TagFormatOptions;

export type LocalFilterableTask = Pick<SyncTask, 'is_starred' | 'tags'>;

export function normalizeTagName(raw: string): string {
    return raw
        .split(/\/+/)
        .map(segment => segment.trim())
        .filter(Boolean)
        .join('/');
}

/**
 * Format a tag to satisfy Obsidian's native YAML/Tag-tree rules without
 * stripping meaningful symbols like `C#`, `C++`, or `.NET`:
 * 1. Strip leading `#` / `＃` on each `/` segment (preserving trailing `#` as in `C#`).
 * 2. Replace internal whitespace (half/full-width spaces & tabs) with `_`.
 * 3. Collapse redundant slashes and strip empty segments.
 * 4. Reject pure-numeric tags (e.g. `2026`), while keeping nested tags like `AI/2026`.
 */
export function sanitizeObsidianTagName(raw: string): string {
    const joined = raw
        .trim()
        .replace(/^[#＃]+/, '')
        .split(/\/+/)
        .map(segment =>
            segment
                .trim()
                .replace(/^[#＃]+/, '')
                .trim()
                .replace(/[\s\u3000]+/g, '_'),
        )
        .filter(Boolean)
        .join('/');
    if (!joined || /^\d+$/.test(joined)) return '';
    return joined;
}

export function formatObsidianTagName(raw: string, sanitize = false): string {
    return sanitize ? sanitizeObsidianTagName(raw) : normalizeTagName(raw);
}

export function resolveAiTagPrefix(rawPrefix?: string | null, sanitize = false): string {
    const candidate = typeof rawPrefix === 'string' && rawPrefix.trim()
        ? rawPrefix.trim()
        : DEFAULT_AI_TAG_PREFIX;
    const formatted = formatObsidianTagName(candidate.replace(/^#+|^＃+/, ''), sanitize);
    return formatted || DEFAULT_AI_TAG_PREFIX;
}

export function normalizeTaskTagNames(tags?: Array<{ name: string }> | null): string[] {
    return resolveTaskTagNames(tags);
}

export function resolveTaskTagNames(
    tags?: Array<{ name: string; source?: string }> | null,
    options?: TagFormatOptions,
): string[] {
    if (!Array.isArray(tags)) return [];
    const sanitize = options?.sanitizeObsidianTags === true;
    const mode: AiTagSyncMode =
        options?.aiTagSyncMode === 'user-only' || options?.aiTagSyncMode === 'prefix'
            ? options.aiTagSyncMode
            : 'all';
    const prefix = mode === 'prefix' ? resolveAiTagPrefix(options?.aiTagPrefix, sanitize) : '';
    const prefixLower = prefix.toLowerCase();
    const caseInsensitiveDedup = sanitize || mode !== 'all';

    const seen = new Set<string>();
    const resolved: string[] = [];
    for (const tag of tags) {
        if (!tag || typeof tag.name !== 'string') continue;
        const isAiTag = typeof tag.source === 'string' && tag.source.toUpperCase() === 'AI';
        if (mode === 'user-only' && isAiTag) continue;

        let clean = formatObsidianTagName(tag.name, sanitize);
        if (!clean) continue;

        if (mode === 'prefix' && isAiTag) {
            const cleanLower = clean.toLowerCase();
            if (cleanLower !== prefixLower && !cleanLower.startsWith(`${prefixLower}/`)) {
                clean = `${prefix}/${clean}`;
            }
        }

        const dedupKey = caseInsensitiveDedup ? clean.toLowerCase() : clean;
        if (seen.has(dedupKey)) continue;
        seen.add(dedupKey);
        resolved.push(clean);
    }
    return resolved;
}

export function parseTagFilterPrefixes(raw?: string | null, sanitize = false): string[] {
    if (typeof raw !== 'string' || !raw.trim()) return [];
    const seen = new Set<string>();
    const prefixes: string[] = [];
    for (const item of raw.split(/[,，]+/)) {
        const clean = formatObsidianTagName(item.trim().replace(/^[#＃]+/, ''), sanitize);
        if (!clean) continue;
        const key = clean.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        prefixes.push(clean);
    }
    return prefixes;
}

export function tagMatchesPrefix(tagName: string, prefix: string, sanitize = false): boolean {
    const normalizedTag = formatObsidianTagName(tagName, sanitize).toLowerCase();
    const normalizedPrefix = formatObsidianTagName(prefix.trim().replace(/^[#＃]+/, ''), sanitize).toLowerCase();
    if (!normalizedTag || !normalizedPrefix) return false;
    return normalizedTag === normalizedPrefix || normalizedTag.startsWith(`${normalizedPrefix}/`);
}

export function getLocalSyncFilterSkipReason(
    task: LocalFilterableTask,
    settings: LocalSyncFilterSettings,
): string | null {
    if (settings.localFilterOnlyStarred && task.is_starred !== true) {
        return '任务未标星，已按当前知识库过滤规则跳过';
    }
    const sanitize = settings.sanitizeObsidianTags === true;
    const taskTags = resolveTaskTagNames(task.tags, settings);
    const includePrefixes = parseTagFilterPrefixes(settings.localFilterIncludeTags, sanitize);
    if (includePrefixes.length > 0) {
        const matchedInclude = taskTags.some(tag => includePrefixes.some(prefix => tagMatchesPrefix(tag, prefix, sanitize)));
        if (!matchedInclude) {
            return '任务标签未命中包含过滤规则，已按当前知识库设置跳过';
        }
    }
    const excludePrefixes = parseTagFilterPrefixes(settings.localFilterExcludeTags, sanitize);
    if (excludePrefixes.length > 0) {
        const matchedExclude = taskTags.some(tag => excludePrefixes.some(prefix => tagMatchesPrefix(tag, prefix, sanitize)));
        if (matchedExclude) {
            return '任务标签命中排除过滤规则，已按当前知识库设置跳过';
        }
    }
    return null;
}

export function matchesLocalSyncFilters(
    task: LocalFilterableTask,
    settings: LocalSyncFilterSettings,
): boolean {
    return getLocalSyncFilterSkipReason(task, settings) === null;
}

export function localFilterSignature(settings: LocalSyncFilterSettings): string {
    const sanitize = settings.sanitizeObsidianTags === true;
    const include = parseTagFilterPrefixes(settings.localFilterIncludeTags, sanitize).map(item => item.toLowerCase());
    const exclude = parseTagFilterPrefixes(settings.localFilterExcludeTags, sanitize).map(item => item.toLowerCase());
    const hasTagFilters = include.length > 0 || exclude.length > 0;
    const mode: AiTagSyncMode =
        settings.aiTagSyncMode === 'user-only' || settings.aiTagSyncMode === 'prefix'
            ? settings.aiTagSyncMode
            : 'all';
    if (hasTagFilters && (sanitize || mode !== 'all')) {
        const policy = {
            ...(sanitize ? { sanitize: true } : {}),
            ...(mode !== 'all'
                ? {
                    mode,
                    ...(mode === 'prefix' ? { prefix: resolveAiTagPrefix(settings.aiTagPrefix, sanitize).toLowerCase() } : {}),
                }
                : {}),
        };
        return JSON.stringify([Boolean(settings.localFilterOnlyStarred), include, exclude, policy]);
    }
    return JSON.stringify([
        Boolean(settings.localFilterOnlyStarred),
        include,
        exclude,
    ]);
}
