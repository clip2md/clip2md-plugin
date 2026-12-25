export const MAX_SEGMENT_CHARS = 120;
export const MAX_SEGMENT_UTF8_BYTES = 200;
export const MAX_FILENAME_UTF8_BYTES = 255;

const FORBIDDEN_FILENAME_CHARS = '<>:"/\\|?*^';
const OBSIDIAN_BRACKET_MAP: Record<string, string> = {
    '[': '【',
    ']': '】',
};
const WORD_CHAR_PATTERN = /[\p{L}\p{N}]/u;
const DELIMITER_CHAR_PATTERN = /[\s\p{P}\p{S}]/u;
const WINDOWS_RESERVED_BASENAME = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

function stripObsidianHashChars(value: string): string {
    if (!value.includes('#')) return value;
    const chars = Array.from(value);
    let out = '';
    let i = 0;
    while (i < chars.length) {
        if (chars[i] !== '#') {
            out += chars[i];
            i += 1;
            continue;
        }
        const prev = i > 0 ? chars[i - 1] : '';
        while (i < chars.length && chars[i] === '#') {
            i += 1;
        }
        const next = i < chars.length ? chars[i] : '';
        if (prev && next && WORD_CHAR_PATTERN.test(prev) && WORD_CHAR_PATTERN.test(next)) {
            out += ' ';
        } else if ((!prev || DELIMITER_CHAR_PATTERN.test(prev)) && (next === ' ' || next === '\t')) {
            while (i < chars.length && (chars[i] === ' ' || chars[i] === '\t')) {
                i += 1;
            }
        }
    }
    return out.replace(/[ \t]{2,}/g, ' ');
}

function codePointUtf8Bytes(codePoint: number): number {
    if (codePoint <= 0x7f) return 1;
    if (codePoint <= 0x7ff) return 2;
    if (codePoint <= 0xffff) return 3;
    return 4;
}

export function utf8ByteLength(value: string): number {
    let bytes = 0;
    for (const char of value) {
        bytes += codePointUtf8Bytes(char.codePointAt(0)!);
    }
    return bytes;
}

function isForbiddenFilenameCodePoint(char: string, codePoint: number): boolean {
    return FORBIDDEN_FILENAME_CHARS.includes(char)
        || codePoint < 0x20
        || (codePoint >= 0x7f && codePoint <= 0x9f)
        || (codePoint >= 0xd800 && codePoint <= 0xdfff);
}

export function truncateByCodePointsAndUtf8(
    value: string,
    maxBytes: number,
    maxChars = MAX_SEGMENT_CHARS,
): string {
    let result = '';
    let chars = 0;
    let bytes = 0;
    for (const char of value) {
        const charBytes = codePointUtf8Bytes(char.codePointAt(0)!);
        if (chars + char.length > maxChars || bytes + charBytes > maxBytes) {
            break;
        }
        result += char;
        chars += char.length;
        bytes += charBytes;
    }
    return result;
}

/**
 * Sanitize one path or filename segment (without file extension) so that it is
 * safe across Android/Linux/macOS/iOS (255 UTF-8 byte NAME_MAX), Windows,
 * and Obsidian wikilinks (`# ^ [ ] |`).
 */
export function sanitizePathSegment(
    value: string,
    maxBytes = MAX_SEGMENT_UTF8_BYTES,
    maxChars = MAX_SEGMENT_CHARS,
): string {
    const normalized = stripObsidianHashChars(value);
    const cleaned = Array.from(normalized, char => {
        const bracket = OBSIDIAN_BRACKET_MAP[char];
        if (bracket) return bracket;
        const codePoint = char.codePointAt(0)!;
        return isForbiddenFilenameCodePoint(char, codePoint) ? '_' : char;
    }).join('').trim();

    const truncated = truncateByCodePointsAndUtf8(cleaned, maxBytes, maxChars)
        .replace(/[\s.]+$/g, '')
        .trim();

    if (!truncated || truncated === '.' || truncated === '..') {
        return '';
    }
    if (WINDOWS_RESERVED_BASENAME.test(truncated)) {
        const candidate = `${truncated}_`;
        return utf8ByteLength(candidate) <= maxBytes ? candidate : truncated.slice(0, -1) + '_';
    }
    return truncated;
}

/**
 * Append a collision/numbering suffix before `.md` while guaranteeing the final
 * filename segment stays within the 255-byte UTF-8 filesystem limit.
 */
export function appendMarkdownSuffix(
    filepath: string,
    suffix: string,
    maxBytes = MAX_FILENAME_UTF8_BYTES,
): string {
    const slash = filepath.lastIndexOf('/');
    const folder = slash >= 0 ? filepath.slice(0, slash) : '';
    const filename = slash >= 0 ? filepath.slice(slash + 1) : filepath;
    const hasMdExt = /\.md$/i.test(filename);
    const ext = hasMdExt ? filename.slice(-3) : '.md';
    const base = hasMdExt ? filename.slice(0, -3) : filename;
    const suffixBytes = utf8ByteLength(suffix) + utf8ByteLength(ext);
    const allowedBaseBytes = Math.max(1, maxBytes - suffixBytes);
    const safeBase = utf8ByteLength(base) <= allowedBaseBytes
        ? base
        : truncateByCodePointsAndUtf8(base, allowedBaseBytes, base.length)
            .replace(/[\s.]+$/g, '')
            .trim() || 'untitled';
    const nextFilename = `${safeBase}${suffix}${ext}`;
    return folder ? `${folder}/${nextFilename}` : nextFilename;
}
