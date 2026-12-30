export interface ManagedLocalSlot {
    key: string;
    name: string;
    index: number;
    body: string;
    raw: string;
}

export type ManagedSlotFailureReason =
    | 'malformed_marker'
    | 'duplicate_marker'
    | 'cross_task_marker'
    | 'nonempty_slot_changed';

export interface ManagedSlotParseResult {
    ok: boolean;
    reason?: Exclude<ManagedSlotFailureReason, 'nonempty_slot_changed'>;
    slots: Map<string, ManagedLocalSlot>;
}

export interface ManagedSlotChange {
    key: string;
    name: string;
    index: number;
    change: 'modified' | 'removed';
}

export interface ManagedSlotPreservationResult {
    ok: boolean;
    reason?: ManagedSlotFailureReason;
    changedSlots: ManagedSlotChange[];
}

const OPEN_MARKER_PREFIX = '<!-- clip2md-local-variable:';
const CLOSE_MARKER_PREFIX = '<!-- /clip2md-local-variable:';
const FULL_SLOT_PATTERN =
    /<!-- clip2md-local-variable:v1:(\d+):([a-z_]+):(\d+) -->([\s\S]*?)<!-- \/clip2md-local-variable:\1:\2:\3 -->/g;

function countOccurrences(text: string, needle: string): number {
    let count = 0;
    let index = 0;
    while ((index = text.indexOf(needle, index)) !== -1) {
        count++;
        index += needle.length;
    }
    return count;
}

/**
 * Parse and validate all managed local-variable slots inside a note or daily task block.
 * Fails closed on unbalanced, nested, duplicate, or cross-task markers.
 */
export function parseManagedLocalSlots(content: string, taskId: number): ManagedSlotParseResult {
    const openCount = countOccurrences(content, OPEN_MARKER_PREFIX);
    const closeCount = countOccurrences(content, CLOSE_MARKER_PREFIX);
    const slots = new Map<string, ManagedLocalSlot>();

    if (openCount === 0 && closeCount === 0) {
        return { ok: true, slots };
    }

    for (const match of content.matchAll(FULL_SLOT_PATTERN)) {
        const matchedTaskId = Number(match[1]);
        const name = match[2];
        const index = Number(match[3]);
        const body = match[4];
        if (!Number.isSafeInteger(matchedTaskId) || matchedTaskId !== taskId) {
            return { ok: false, reason: 'cross_task_marker', slots: new Map() };
        }
        if (body.includes(OPEN_MARKER_PREFIX) || body.includes(CLOSE_MARKER_PREFIX)) {
            return { ok: false, reason: 'malformed_marker', slots: new Map() };
        }
        const key = `${name}:${index}`;
        if (slots.has(key)) {
            return { ok: false, reason: 'duplicate_marker', slots: new Map() };
        }
        slots.set(key, {
            key,
            name,
            index,
            body,
            raw: match[0],
        });
    }

    if (openCount !== slots.size || closeCount !== slots.size) {
        return { ok: false, reason: 'malformed_marker', slots: new Map() };
    }

    return { ok: true, slots };
}

/**
 * Verify that an update preserves every existing non-empty managed local slot
 * verbatim (no silent replacement or removal) and that marker structure is intact.
 */
export function checkManagedSlotPreservation(
    before: string,
    after: string,
    taskId: number,
): ManagedSlotPreservationResult {
    const prev = parseManagedLocalSlots(before, taskId);
    if (!prev.ok) {
        return { ok: false, reason: prev.reason, changedSlots: [] };
    }
    const next = parseManagedLocalSlots(after, taskId);
    if (!next.ok) {
        return { ok: false, reason: next.reason, changedSlots: [] };
    }
    const changedSlots: ManagedSlotChange[] = [];
    for (const [key, prevSlot] of prev.slots.entries()) {
        if (!prevSlot.body.trim()) {
            continue;
        }
        const nextSlot = next.slots.get(key);
        if (!nextSlot) {
            changedSlots.push({
                key,
                name: prevSlot.name,
                index: prevSlot.index,
                change: 'removed',
            });
        } else if (nextSlot.body !== prevSlot.body) {
            changedSlots.push({
                key,
                name: prevSlot.name,
                index: prevSlot.index,
                change: 'modified',
            });
        }
    }
    if (changedSlots.length > 0) {
        return { ok: false, reason: 'nonempty_slot_changed', changedSlots };
    }
    return { ok: true, changedSlots: [] };
}
