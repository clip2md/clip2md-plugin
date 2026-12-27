function positiveTaskId(value: unknown): number | null {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value;
    if (typeof value === 'string' && /^\d+$/.test(value)) {
        const id = Number(value);
        if (Number.isSafeInteger(id) && id > 0) return id;
    }
    return null;
}

/**
 * Strip fenced code blocks and inline code spans so example task markers inside
 * documentation or checklists are never mistaken for real synced notes.
 */
export function stripCodeForTaskMarkers(content: string): string {
    if (!content.includes('`') && !content.includes('~')) {
        return content;
    }
    const lines = content.split(/\r?\n/);
    const kept: string[] = [];
    let activeFenceChar = '';
    let activeFenceLen = 0;
    for (const line of lines) {
        if (!activeFenceChar) {
            const open = /^ {0,3}(`{3,}|~{3,})/.exec(line);
            if (open) {
                const fence = open[1];
                // A backtick info string cannot contain backticks in CommonMark.
                if (fence[0] === '~' || !line.slice(open[0].length).includes('`')) {
                    activeFenceChar = fence[0];
                    activeFenceLen = fence.length;
                    continue;
                }
            }
            kept.push(line.replace(/(`+)[^\n]*?\1/g, ''));
        } else {
            const close = new RegExp(`^ {0,3}${activeFenceChar}{${activeFenceLen},}[ \\t]*$`);
            if (close.test(line)) {
                activeFenceChar = '';
                activeFenceLen = 0;
            }
        }
    }
    return kept.join('\n');
}

export function hasTaskId(content: string, taskId: number): boolean {
    const searchable = stripCodeForTaskMarkers(content);
    return new RegExp(`<!-- biji-task-id:${taskId}\\s*-->`).test(searchable)
        || new RegExp(`<!-- clip2md-task-start:${taskId}\\s*-->`).test(searchable);
}

export function taskIdsInContent(content: string): number[] {
    const searchable = stripCodeForTaskMarkers(content);
    const ids = new Set<number>();
    for (const match of searchable.matchAll(/<!-- biji-task-id:(\d+)\s*-->/g)) {
        const id = positiveTaskId(match[1]);
        if (id) ids.add(id);
    }
    for (const match of searchable.matchAll(/<!-- clip2md-task-start:(\d+)\s*-->/g)) {
        const id = positiveTaskId(match[1]);
        if (id) ids.add(id);
    }
    return [...ids];
}
