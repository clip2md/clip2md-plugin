export interface DouyinTitleTarget {
    content_source?: string | null;
    url?: string | null;
    resolved_url?: string | null;
}

export interface DouyinHashtagExtraction {
    cleanTitle: string;
    hashtags: string[];
    changed: boolean;
    allHashtags: boolean;
}

const URL_PATTERN = /https?:\/\/[^\s"'<>)\]]+/gi;
const HASHTAG_PATTERN = /# ?([\p{L}\p{N}_-]+)/gu;
const PRECEDING_BOUNDARY = /[\s\p{P}\p{S}]/u;
const LEADING_SEPARATORS = /^[\s|｜\-–—·/,:：，、]+/;
const TRAILING_SEPARATORS = /[\s|｜\-–—·/,:：，、]+$/;

function isDouyinHost(rawUrl?: string | null): boolean {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
    try {
        const parsed = new URL(rawUrl.trim());
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
        const host = parsed.hostname.toLowerCase();
        return (
            host === 'douyin.com' ||
            host.endsWith('.douyin.com') ||
            host === 'iesdouyin.com' ||
            host.endsWith('.iesdouyin.com')
        );
    } catch {
        return false;
    }
}

export function isDouyinTask(task: DouyinTitleTarget): boolean {
    const source = typeof task.content_source === 'string' ? task.content_source.trim().toLowerCase() : '';
    if (source.includes('douyin') || source.includes('抖音')) return true;
    return isDouyinHost(task.url) || isDouyinHost(task.resolved_url);
}

export function extractDouyinTitleHashtags(rawTitle: string): DouyinHashtagExtraction {
    const trimmed = typeof rawTitle === 'string' ? rawTitle.trim() : '';
    if (!trimmed) {
        return { cleanTitle: '', hashtags: [], changed: false, allHashtags: false };
    }

    const urlRanges: Array<[number, number]> = [];
    for (const match of trimmed.matchAll(URL_PATTERN)) {
        if (match.index !== undefined) {
            urlRanges.push([match.index, match.index + match[0].length]);
        }
    }
    const insideUrl = (pos: number): boolean =>
        urlRanges.some(([start, end]) => pos >= start && pos < end);

    const spans: Array<[number, number]> = [];
    const hashtags: string[] = [];
    const seen = new Set<string>();
    let lastMatchedEnd = -1;

    for (const match of trimmed.matchAll(HASHTAG_PATTERN)) {
        if (match.index === undefined) continue;
        const start = match.index;
        const end = start + match[0].length;
        const tag = match[1];
        if (insideUrl(start)) continue;
        if (/^\d+$/.test(tag) || /^[-_]+$/.test(tag)) continue;

        const prevChar = start > 0 ? trimmed[start - 1] : '';
        const validBoundary =
            start === 0 ||
            start === lastMatchedEnd ||
            PRECEDING_BOUNDARY.test(prevChar);
        if (!validBoundary) continue;

        spans.push([start, end]);
        lastMatchedEnd = end;
        if (!seen.has(tag)) {
            seen.add(tag);
            hashtags.push(tag);
        }
    }

    if (spans.length === 0) {
        return { cleanTitle: trimmed, hashtags: [], changed: false, allHashtags: false };
    }

    let stripped = '';
    let cursor = 0;
    for (const [start, end] of spans) {
        stripped += trimmed.slice(cursor, start) + ' ';
        cursor = end;
    }
    stripped += trimmed.slice(cursor);

    const cleanTitle = stripped
        .replace(/[ \t\r\n]+/g, ' ')
        .trim()
        .replace(LEADING_SEPARATORS, '')
        .replace(TRAILING_SEPARATORS, '')
        .trim();

    if (!cleanTitle) {
        const fallbackTitle = hashtags.join(' ');
        return {
            cleanTitle: fallbackTitle || trimmed,
            hashtags,
            changed: Boolean(fallbackTitle) && fallbackTitle !== trimmed,
            allHashtags: hashtags.length > 0,
        };
    }

    return {
        cleanTitle,
        hashtags,
        changed: cleanTitle !== trimmed,
        allHashtags: false,
    };
}

export function mergeTaskTags(existingTags: string[], extraTags: string[]): string[] {
    const seen = new Set<string>();
    const merged: string[] = [];
    for (const raw of [...existingTags, ...extraTags]) {
        if (typeof raw !== 'string') continue;
        const clean = raw.trim().replace(/^#+/, '').trim();
        if (!clean || /^\d+$/.test(clean) || seen.has(clean)) continue;
        seen.add(clean);
        merged.push(clean);
    }
    return merged;
}
