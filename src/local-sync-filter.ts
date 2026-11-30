import type { BijiSyncSettings } from './settings';
import type { SyncTask } from './sync';

export type LocalSyncFilterSettings = Pick<
    BijiSyncSettings,
    'localFilterOnlyStarred' | 'localFilterIncludeTags' | 'localFilterExcludeTags'
>;

export type LocalFilterableTask = Pick<SyncTask, 'is_starred' | 'tags'>;

export function normalizeTagName(raw: string): string {
    return raw
        .split(/\/+/)
        .map(segment => segment.trim())
        .filter(Boolean)
        .join('/');
}

export function normalizeTaskTagNames(tags?: Array<{ name: string }> | null): string[] {
    if (!Array.isArray(tags)) return [];
    const seen = new Set<string>();
    const normalized: string[] = [];
    for (const tag of tags) {
        if (!tag || typeof tag.name !== 'string') continue;
        const clean = normalizeTagName(tag.name);
        if (!clean || seen.has(clean)) continue;
        seen.add(clean);
        normalized.push(clean);
    }
    return normalized;
}

export function parseTagFilterPrefixes(raw?: string | null): string[] {
    if (typeof raw !== 'string' || !raw.trim()) return [];
    const seen = new Set<string>();
    const prefixes: string[] = [];
    for (const item of raw.split(/[,，]+/)) {
        const clean = normalizeTagName(item.trim().replace(/^#+/, ''));
        if (!clean) continue;
        const key = clean.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        prefixes.push(clean);
    }
    return prefixes;
}

export function tagMatchesPrefix(tagName: string, prefix: string): boolean {
    const normalizedTag = normalizeTagName(tagName).toLowerCase();
    const normalizedPrefix = normalizeTagName(prefix.trim().replace(/^#+/, '')).toLowerCase();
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
    const taskTags = normalizeTaskTagNames(task.tags);
    const includePrefixes = parseTagFilterPrefixes(settings.localFilterIncludeTags);
    if (includePrefixes.length > 0) {
        const matchedInclude = taskTags.some(tag => includePrefixes.some(prefix => tagMatchesPrefix(tag, prefix)));
        if (!matchedInclude) {
            return '任务标签未命中包含过滤规则，已按当前知识库设置跳过';
        }
    }
    const excludePrefixes = parseTagFilterPrefixes(settings.localFilterExcludeTags);
    if (excludePrefixes.length > 0) {
        const matchedExclude = taskTags.some(tag => excludePrefixes.some(prefix => tagMatchesPrefix(tag, prefix)));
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
    return JSON.stringify([
        Boolean(settings.localFilterOnlyStarred),
        parseTagFilterPrefixes(settings.localFilterIncludeTags).map(item => item.toLowerCase()),
        parseTagFilterPrefixes(settings.localFilterExcludeTags).map(item => item.toLowerCase()),
    ]);
}
