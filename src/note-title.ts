import type { SyncTask } from './sync';
import type { BijiSyncSettings } from './settings';
import { extractDouyinTitleHashtags, isDouyinTask, mergeTaskTags } from './douyin-title';

export type TitleMode = 'website' | 'source' | 'task' | 'custom';
export interface ResolvedNoteTitle {
    title: string;
    rawTitle: string;
    hashtags: string[];
    changed: boolean;
}
const TITLE_VARIABLES = new Set(['title', 'source_title', 'source_title_or_title', 'display_title', 'source', 'date', 'source_date', 'created_at', 'created_date', 'task_id']);
export function validateCustomTitle(template: string): string {
    if (/[\r\n]/.test(template)) return '标题模板只能填写一行。';
    const invalid = [...template.matchAll(/\{\{([^{}]+)\}\}/g)].find(match => !TITLE_VARIABLES.has(match[1]));
    return invalid ? `标题模板不支持 {{${invalid[1]}}}，请使用标题、来源、日期或任务 ID 变量。` : '';
}
function resolveRawNoteTitle(settings: BijiSyncSettings, task: SyncTask, source: string, createdDate: string): string {
    const taskTitle = task.title?.trim() || '';
    const original = task.source_title?.trim() || '';
    const website = task.display_title?.trim() || taskTitle || original || `untitled-${task.id}`;
    if (settings.titleMode === 'source') return original || taskTitle || website;
    if (settings.titleMode === 'task') return taskTitle || original || website;
    if (settings.titleMode !== 'custom') return website;
    const template = settings.customTitleTemplate || '';
    if (validateCustomTitle(template)) return website;
    const values: Record<string, string> = {
        title: taskTitle, source_title: original, source_title_or_title: original || taskTitle,
        display_title: website, source, date: task.source_date || '', source_date: task.source_date || '',
        created_at: task.created_at, created_date: createdDate, task_id: String(task.id),
    };
    return template.replace(/\{\{([a-z_]+)\}\}/g, (token, name: string) => values[name] ?? token).trim() || website;
}
export function resolveNoteTitleDetails(settings: BijiSyncSettings, task: SyncTask, source: string, createdDate: string): ResolvedNoteTitle {
    const rawTitle = resolveRawNoteTitle(settings, task, source, createdDate);
    if (settings.stripDouyinTitleHashtags && isDouyinTask(task)) {
        const extracted = extractDouyinTitleHashtags(rawTitle);
        if (extracted.allHashtags && settings.titleMode !== 'source' && settings.titleMode !== 'custom') {
            const aiCandidate = task.title?.trim() || '';
            if (aiCandidate && aiCandidate !== rawTitle.trim()) {
                const aiExtracted = extractDouyinTitleHashtags(aiCandidate);
                if (!aiExtracted.allHashtags && aiExtracted.cleanTitle) {
                    return {
                        title: aiExtracted.cleanTitle,
                        rawTitle: rawTitle.trim(),
                        hashtags: mergeTaskTags(extracted.hashtags, aiExtracted.hashtags),
                        changed: true,
                    };
                }
            }
        }
        return {
            title: extracted.cleanTitle,
            rawTitle: rawTitle.trim(),
            hashtags: extracted.hashtags,
            changed: extracted.changed,
        };
    }
    return { title: rawTitle, rawTitle, hashtags: [], changed: false };
}
export function resolveNoteTitle(settings: BijiSyncSettings, task: SyncTask, source: string, createdDate: string): string {
    return resolveNoteTitleDetails(settings, task, source, createdDate).title;
}
