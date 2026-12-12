import type { App } from 'obsidian';
import { parsePendingSyncAcks, type PendingSyncAck } from './sync-ack';
import type { SyncRunSummary } from './settings';
import { isSubscriptionDeviceState, positiveId, newSubscriptionState, type SubscriptionDeviceState } from './subscriptions';

export const LOCAL_STATE_KEY = 'clip2md-device-state-v1';
export const LOCAL_STATE_RECOVERY_KEY = 'clip2md-device-state-recovery-v1';
export const API_SECRET_ID = 'clip2md-api-key';
export const PENDING_SECRET_ID = 'clip2md-pending-api-key';

export interface PendingBinding {
    deviceCode: string;
    userCode: string;
    expiresAt: number;
    interval: number;
    phase: 'polling' | 'prepared' | 'completed';
    credentialName?: string;
}

export interface LocalDeviceState {
    subscriptions?: SubscriptionDeviceState;
    version: 1;
    installationId: string;
    credentialId?: number;
    credentialName?: string;
    cursor: string | null;
    taskFileMap: Record<number, string>;
    noteContentProofs?: Record<number, { filepath: string; contentHash: string }>;
    pendingTaskIds: number[];
    ignoredTaskIds: number[];
    pendingAcks: PendingSyncAck[];
    restoreMissingMappedTasksOnNextSync: boolean;
    lastSyncSummary?: SyncRunSummary;
    unresolvedTaskIds: number[];
    legacyKeyMigrated: boolean;
    credentialInvalid?: boolean;
    pendingBinding?: PendingBinding;
    subsetDeleteConsent?: { credentialFingerprint: string; modes: Array<'note' | 'source'> };
    imageOmissionDeleteConsent?: { credentialFingerprint: string; modes: Array<'full' | 'note' | 'source'> };
}

export function readLocalDeviceState(app: App): LocalDeviceState | null {
    const data: unknown = app.loadLocalStorage(LOCAL_STATE_KEY);
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    const state = data as Partial<LocalDeviceState>;
    if (state.version !== 1 || typeof state.installationId !== 'string') return null;
    if ((state.cursor !== null && typeof state.cursor !== 'string')
        || !state.taskFileMap || typeof state.taskFileMap !== 'object' || Array.isArray(state.taskFileMap)
        || Object.keys(state.taskFileMap).some(id => !positiveId(Number(id)))
        || Object.values(state.taskFileMap).some(path => typeof path !== 'string')
        || !Array.isArray(state.pendingTaskIds) || !state.pendingTaskIds.every(positiveId)
        || !Array.isArray(state.ignoredTaskIds) || !state.ignoredTaskIds.every(positiveId)
        || !Array.isArray(state.pendingAcks) || parsePendingSyncAcks(state.pendingAcks).length !== state.pendingAcks.length
        || !Array.isArray(state.unresolvedTaskIds) || !state.unresolvedTaskIds.every(positiveId)
        || (state.credentialInvalid !== undefined && typeof state.credentialInvalid !== 'boolean')) {
        throw new Error('本机同步状态损坏，已暂停同步以避免遗漏任务或误发删除回执');
    }
    if (state.pendingBinding && (typeof state.pendingBinding.deviceCode !== 'string'
        || typeof state.pendingBinding.expiresAt !== 'number'
        || !['polling', 'prepared', 'completed'].includes(state.pendingBinding.phase))) {
        throw new Error('本机绑定状态损坏，已暂停自动领取 Key');
    }
    if (state.subsetDeleteConsent && (typeof state.subsetDeleteConsent.credentialFingerprint !== 'string'
        || !Array.isArray(state.subsetDeleteConsent.modes)
        || state.subsetDeleteConsent.modes.some(mode => mode !== 'source' && mode !== 'note'))) {
        throw new Error('本机同步删除确认状态损坏，已暂停同步');
    }
    if (state.imageOmissionDeleteConsent && (typeof state.imageOmissionDeleteConsent.credentialFingerprint !== 'string'
        || !Array.isArray(state.imageOmissionDeleteConsent.modes)
        || state.imageOmissionDeleteConsent.modes.some(mode => !['full', 'note', 'source'].includes(mode)))) {
        throw new Error('本机忽略图片删除确认状态损坏，已暂停同步');
    }
    if (state.noteContentProofs !== undefined) {
        const proofs = state.noteContentProofs;
        if (!proofs || typeof proofs !== 'object' || Array.isArray(proofs)
            || Object.entries(proofs).some(([id, proof]) => !positiveId(Number(id))
                || !proof || typeof proof !== 'object' || Array.isArray(proof)
                || typeof proof.filepath !== 'string' || typeof proof.contentHash !== 'string')) {
            throw new Error('本机笔记内容校验状态损坏，已暂停同步以避免误覆盖本地编辑');
        }
    }
    const subscriptions = state.subscriptions;
    if (subscriptions !== undefined && !isSubscriptionDeviceState(subscriptions)) {
        // Preserve each distinct damaged state; an older backup is not proof that
        // the current state is recoverable. Keep the first backup for compatibility.
        const previous: unknown = app.loadLocalStorage(LOCAL_STATE_RECOVERY_KEY);
        const original = JSON.stringify(data);
        const backupKey = !previous || JSON.stringify(previous) === original ? LOCAL_STATE_RECOVERY_KEY
            : `${LOCAL_STATE_RECOVERY_KEY}-${Date.now()}-${crypto.randomUUID()}`;
        app.saveLocalStorage(backupKey, data);
        if (JSON.stringify(app.loadLocalStorage(backupKey)) !== original) {
            throw new Error('本机订阅状态备份失败，已停止加载以保留原始数据');
        }
        console.warn('Clip2MD: 本机订阅状态无效，原始状态已备份；订阅同步等待账号重新验证');
        return { ...state, subscriptions: { ...newSubscriptionState(), unverified: true } } as LocalDeviceState;
    }
    return state as LocalDeviceState;
}

export function saveLocalDeviceState(app: App, state: LocalDeviceState): void {
    app.saveLocalStorage(LOCAL_STATE_KEY, state);
    const readBack = readLocalDeviceState(app);
    if (!readBack || JSON.stringify(readBack) !== JSON.stringify(state)) {
        throw new Error('本机同步状态保存失败，已停止提交同步回执');
    }
}

export function setLocalSecret(app: App, id: string, value: string): void {
    app.secretStorage.setSecret(id, value);
    if (app.secretStorage.getSecret(id) !== value) {
        throw new Error('本机 API Key 保存失败');
    }
}
