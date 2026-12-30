import { describe, expect, it } from 'vitest';
import { checkManagedSlotPreservation, parseManagedLocalSlots } from './managed-local-slots';

function slot(taskId: number, name: string, index: number, body: string): string {
    return `<!-- clip2md-local-variable:v1:${taskId}:${name}:${index} -->${body}<!-- /clip2md-local-variable:${taskId}:${name}:${index} -->`;
}

describe('managed-local-slots guard', () => {
    it('parses valid empty and non-empty slots and rejects malformed, duplicate, or cross-task markers', () => {
        const valid = `正文\n${slot(101, 'local_media', 0, '\n\n![[a.mp4]]\n\n')}\n${slot(101, 'local_cover', 1, '')}`;
        const parsed = parseManagedLocalSlots(valid, 101);
        expect(parsed.ok).toBe(true);
        expect(parsed.slots.size).toBe(2);
        expect(parsed.slots.get('local_media:0')?.body).toBe('\n\n![[a.mp4]]\n\n');

        const crossTask = `正文\n${slot(202, 'local_media', 0, '![[a.mp4]]')}`;
        expect(parseManagedLocalSlots(crossTask, 101)).toMatchObject({ ok: false, reason: 'cross_task_marker' });

        const duplicate = `${slot(101, 'local_media', 0, '![[a.mp4]]')}\n${slot(101, 'local_media', 0, '![[b.mp4]]')}`;
        expect(parseManagedLocalSlots(duplicate, 101)).toMatchObject({ ok: false, reason: 'duplicate_marker' });

        const malformed = `<!-- clip2md-local-variable:v1:101:local_media:2 -->![[a.mp4]]<!-- /clip2md-local-variable:101:local_media:0 -->`;
        expect(parseManagedLocalSlots(malformed, 101)).toMatchObject({ ok: false, reason: 'malformed_marker' });
    });

    it('allows filling empty slots and preserving identical non-empty slots while blocking replacement or removal', () => {
        const emptyBefore = `旧正文\n${slot(101, 'local_media', 0, '')}`;
        const filledAfter = `新正文\n${slot(101, 'local_media', 0, '\n\n![[orig.mp4]]\n\n')}`;
        expect(checkManagedSlotPreservation(emptyBefore, filledAfter, 101)).toEqual({ ok: true, changedSlots: [] });

        const sameSlotAfter = `更新正文\n${slot(101, 'local_media', 0, '\n\n![[orig.mp4]]\n\n')}`;
        expect(checkManagedSlotPreservation(filledAfter, sameSlotAfter, 101)).toEqual({ ok: true, changedSlots: [] });

        const replacedAfter = `更新正文\n${slot(101, 'local_media', 0, '\n\n![[cloud-new.mp4]]\n\n')}`;
        expect(checkManagedSlotPreservation(filledAfter, replacedAfter, 101)).toMatchObject({
            ok: false,
            reason: 'nonempty_slot_changed',
            changedSlots: [{ key: 'local_media:0', name: 'local_media', index: 0, change: 'modified' }],
        });

        const removedAfter = '更新正文（无媒体槽）';
        expect(checkManagedSlotPreservation(filledAfter, removedAfter, 101)).toMatchObject({
            ok: false,
            reason: 'nonempty_slot_changed',
            changedSlots: [{ key: 'local_media:0', name: 'local_media', index: 0, change: 'removed' }],
        });
    });
});
