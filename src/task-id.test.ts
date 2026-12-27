import { describe, expect, it } from 'vitest';
import { hasTaskId, taskIdsInContent } from './task-id';

describe('task identity formats', () => {
    it('identifies tasks only by single-note and daily HTML markers', () => {
        const properties = '---\ntask_id: 99\n---\n正文';
        const content = `${properties}\n<!-- biji-task-id:42 -->\n<!-- clip2md-task-start:77 -->\n<!-- biji-task-id:42 -->`;
        expect(hasTaskId(properties, 99)).toBe(false);
        expect(hasTaskId(content, 42)).toBe(true);
        expect(hasTaskId(content, 77)).toBe(true);
        expect(hasTaskId(content, 4)).toBe(false);
        expect(taskIdsInContent(content)).toEqual([42, 77]);
    });

    it('ignores example task markers inside fenced code blocks and inline code spans (#27527)', () => {
        const docWithExamples = [
            '# 历史说明清单',
            '',
            '下面是一段示例模板：',
            '```markdown',
            '<!-- biji-task-id:27527 -->',
            '<!-- clip2md-task-start:27528 -->',
            '```',
            '',
            '~~~html',
            '<!-- biji-task-id:27529 -->',
            '~~~',
            '',
            '行内代码 `<!-- biji-task-id:27530 -->` 也不应匹配。',
        ].join('\n');
        expect(hasTaskId(docWithExamples, 27527)).toBe(false);
        expect(hasTaskId(docWithExamples, 27528)).toBe(false);
        expect(hasTaskId(docWithExamples, 27529)).toBe(false);
        expect(hasTaskId(docWithExamples, 27530)).toBe(false);
        expect(taskIdsInContent(docWithExamples)).toEqual([]);

        const realNoteWithCodeExample = `${docWithExamples}\n\n<!-- biji-task-id:66133 -->\n`;
        expect(hasTaskId(realNoteWithCodeExample, 27527)).toBe(false);
        expect(hasTaskId(realNoteWithCodeExample, 66133)).toBe(true);
        expect(taskIdsInContent(realNoteWithCodeExample)).toEqual([66133]);
    });
});
