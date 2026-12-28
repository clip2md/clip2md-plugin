export type ConflictDiffLineKind = "equal" | "removed" | "added" | "changed";

export interface ConflictDiffRow {
  leftLineNo?: number;
  rightLineNo?: number;
  leftText: string;
  rightText: string;
  kind: ConflictDiffLineKind;
  hunkIndex?: number;
}

export interface ConflictDiffHunk {
  index: number;
  startRow: number;
  endRow: number;
  leftStartLine: number;
  rightStartLine: number;
}

export interface ConflictDiffStats {
  added: number;
  removed: number;
  changed: number;
  totalHunks: number;
}

export interface ConflictDiffResult {
  rows: ConflictDiffRow[];
  hunks: ConflictDiffHunk[];
  stats: ConflictDiffStats;
}

const MAX_DP_CELLS = 250_000;

function splitLines(text: string): string[] {
  if (!text) return [];
  return text.replace(/\r\n/g, "\n").split("\n");
}

interface RawOp {
  type: "equal" | "removed" | "added";
  leftIndex?: number;
  rightIndex?: number;
  text: string;
}

function diffSlice(left: string[], right: string[], leftOffset: number, rightOffset: number): RawOp[] {
  const n = left.length;
  const m = right.length;
  if (n === 0 && m === 0) return [];
  if (n === 0) {
    return right.map((text, j) => ({ type: "added", rightIndex: rightOffset + j, text }));
  }
  if (m === 0) {
    return left.map((text, i) => ({ type: "removed", leftIndex: leftOffset + i, text }));
  }

  // Fallback for very large notes so the Obsidian UI thread never stalls.
  if (n * m > MAX_DP_CELLS) {
    const ops: RawOp[] = [];
    const maxLen = Math.max(n, m);
    for (let i = 0; i < maxLen; i++) {
      const hasL = i < n;
      const hasR = i < m;
      if (hasL && hasR && left[i] === right[i]) {
        ops.push({ type: "equal", leftIndex: leftOffset + i, rightIndex: rightOffset + i, text: left[i] });
      } else {
        if (hasL) ops.push({ type: "removed", leftIndex: leftOffset + i, text: left[i] });
        if (hasR) ops.push({ type: "added", rightIndex: rightOffset + i, text: right[i] });
      }
    }
    return ops;
  }

  const stride = m + 1;
  const dp = new Uint32Array((n + 1) * stride);
  for (let i = n - 1; i >= 0; i--) {
    const rowOff = i * stride;
    const nextRowOff = (i + 1) * stride;
    const leftLine = left[i];
    for (let j = m - 1; j >= 0; j--) {
      if (leftLine === right[j]) {
        dp[rowOff + j] = dp[nextRowOff + j + 1] + 1;
      } else {
        const down = dp[nextRowOff + j];
        const rightVal = dp[rowOff + j + 1];
        dp[rowOff + j] = down >= rightVal ? down : rightVal;
      }
    }
  }

  const ops: RawOp[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (left[i] === right[j]) {
      ops.push({ type: "equal", leftIndex: leftOffset + i, rightIndex: rightOffset + j, text: left[i] });
      i++;
      j++;
    } else if (dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)]) {
      ops.push({ type: "removed", leftIndex: leftOffset + i, text: left[i] });
      i++;
    } else {
      ops.push({ type: "added", rightIndex: rightOffset + j, text: right[j] });
      j++;
    }
  }
  while (i < n) {
    ops.push({ type: "removed", leftIndex: leftOffset + i, text: left[i] });
    i++;
  }
  while (j < m) {
    ops.push({ type: "added", rightIndex: rightOffset + j, text: right[j] });
    j++;
  }
  return ops;
}

/** Compute lightweight aligned side-by-side line diff rows and navigable hunks. */
export function computeLineDiff(before: string, proposed: string): ConflictDiffResult {
  const left = splitLines(before);
  const right = splitLines(proposed);

  let prefix = 0;
  while (prefix < left.length && prefix < right.length && left[prefix] === right[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < left.length - prefix &&
    suffix < right.length - prefix &&
    left[left.length - 1 - suffix] === right[right.length - 1 - suffix]
  ) {
    suffix++;
  }

  const ops: RawOp[] = [];
  for (let i = 0; i < prefix; i++) {
    ops.push({ type: "equal", leftIndex: i, rightIndex: i, text: left[i] });
  }
  ops.push(
    ...diffSlice(
      left.slice(prefix, left.length - suffix),
      right.slice(prefix, right.length - suffix),
      prefix,
      prefix,
    ),
  );
  for (let k = 0; k < suffix; k++) {
    const li = left.length - suffix + k;
    const ri = right.length - suffix + k;
    ops.push({ type: "equal", leftIndex: li, rightIndex: ri, text: left[li] });
  }

  const rows: ConflictDiffRow[] = [];
  const hunks: ConflictDiffHunk[] = [];
  const stats: ConflictDiffStats = { added: 0, removed: 0, changed: 0, totalHunks: 0 };

  let idx = 0;
  while (idx < ops.length) {
    const op = ops[idx];
    if (op.type === "equal") {
      rows.push({
        leftLineNo: (op.leftIndex ?? 0) + 1,
        rightLineNo: (op.rightIndex ?? 0) + 1,
        leftText: op.text,
        rightText: op.text,
        kind: "equal",
      });
      idx++;
      continue;
    }

    const removedBatch: RawOp[] = [];
    const addedBatch: RawOp[] = [];
    while (idx < ops.length && ops[idx].type !== "equal") {
      if (ops[idx].type === "removed") removedBatch.push(ops[idx]);
      else addedBatch.push(ops[idx]);
      idx++;
    }

    const hunkIndex = hunks.length;
    const startRow = rows.length;
    const pairCount = Math.min(removedBatch.length, addedBatch.length);
    for (let k = 0; k < pairCount; k++) {
      rows.push({
        leftLineNo: (removedBatch[k].leftIndex ?? 0) + 1,
        rightLineNo: (addedBatch[k].rightIndex ?? 0) + 1,
        leftText: removedBatch[k].text,
        rightText: addedBatch[k].text,
        kind: "changed",
        hunkIndex,
      });
      stats.changed++;
    }
    for (let k = pairCount; k < removedBatch.length; k++) {
      rows.push({
        leftLineNo: (removedBatch[k].leftIndex ?? 0) + 1,
        leftText: removedBatch[k].text,
        rightText: "",
        kind: "removed",
        hunkIndex,
      });
      stats.removed++;
    }
    for (let k = pairCount; k < addedBatch.length; k++) {
      rows.push({
        rightLineNo: (addedBatch[k].rightIndex ?? 0) + 1,
        leftText: "",
        rightText: addedBatch[k].text,
        kind: "added",
        hunkIndex,
      });
      stats.added++;
    }
    const endRow = rows.length - 1;
    hunks.push({
      index: hunkIndex,
      startRow,
      endRow,
      leftStartLine: rows[startRow]?.leftLineNo ?? (removedBatch[0]?.leftIndex ?? 0) + 1,
      rightStartLine: rows[startRow]?.rightLineNo ?? (addedBatch[0]?.rightIndex ?? 0) + 1,
    });
  }

  stats.totalHunks = hunks.length;
  return { rows, hunks, stats };
}

export function formatConflictSummaryText(
  pendingCount: number,
  stats: ConflictDiffStats,
): string {
  const safePending = Math.max(1, pendingCount);
  if (stats.totalHunks === 0) {
    return `当前待处理本地冲突：共 ${safePending} 篇 · 未检测到可见行级差异（可能为换行或空白变化）`;
  }
  return `当前待处理本地冲突：共 ${safePending} 篇 · 共 ${stats.totalHunks} 处差异（修改 ${stats.changed} 行 · 新增 ${stats.added} 行 · 删除 ${stats.removed} 行）`;
}

export const CONFLICT_CLOSE_CONSEQUENCE_HINT =
  "直接关闭本窗口将暂不覆盖本地笔记，该任务会保留在待处理队列中；下次同步或手动重试时可继续决定保留本地或应用云端更新。";

interface ConflictModalLike {
  modalEl?: HTMLElement;
  contentEl: HTMLElement;
}

/**
 * Render an interactive side-by-side line-diff comparison into an Obsidian Modal.
 * Gracefully tolerates minimal test doubles whose elements implement `createEl`/`createDiv`/`createSpan`.
 */
export function renderConflictDiffView(
  modal: ConflictModalLike,
  options: {
    before: string;
    proposed: string;
    pendingConflictCount: number;
  },
): ConflictDiffResult {
  const diff = computeLineDiff(options.before, options.proposed);
  modal.modalEl?.classList?.add("clip2md-conflict-modal");

  const content = modal.contentEl;
  content.createDiv({
    cls: "clip2md-conflict-summary",
    text: formatConflictSummaryText(options.pendingConflictCount, diff.stats),
  });
  content.createEl("p", {
    cls: "clip2md-conflict-close-hint",
    text: CONFLICT_CLOSE_CONSEQUENCE_HINT,
  });

  const toolbar = content.createDiv({ cls: "clip2md-conflict-toolbar" });
  const navGroup = toolbar.createDiv({ cls: "clip2md-conflict-nav" });
  const prevBtn = navGroup.createEl("button", {
    cls: "clip2md-conflict-nav-btn",
    text: "上一处差异",
    attr: { type: "button" },
  });
  const nextBtn = navGroup.createEl("button", {
    cls: "clip2md-conflict-nav-btn",
    text: diff.hunks.length > 0 ? `跳到下一处差异 (0/${diff.hunks.length})` : "无可见差异",
    attr: { type: "button" },
  });
  const hunkStatus = navGroup.createSpan({
    cls: "clip2md-conflict-hunk-status",
    text: diff.hunks.length > 0 ? `共 ${diff.hunks.length} 处差异` : "内容一致",
  });

  const syncLabel = toolbar.createEl("label", {
    cls: "clip2md-conflict-sync-toggle",
  });
  const syncCheckbox = syncLabel.createEl("input", {
    attr: { type: "checkbox" },
  });
  syncCheckbox.type = "checkbox";
  syncCheckbox.checked = true;
  syncLabel.createSpan({ text: "双栏同步滚动" });

  const grid = content.createDiv({ cls: "clip2md-conflict-grid" });
  const leftCol = grid.createDiv({ cls: "clip2md-conflict-col" });
  const rightCol = grid.createDiv({ cls: "clip2md-conflict-col" });

  leftCol.createEl("h3", { cls: "clip2md-conflict-pane-title", text: "本地当前内容" });
  rightCol.createEl("h3", { cls: "clip2md-conflict-pane-title", text: "云端待同步内容" });

  const leftPane = leftCol.createDiv({ cls: "clip2md-conflict-pane" });
  const rightPane = rightCol.createDiv({ cls: "clip2md-conflict-pane" });

  const leftRowEls: HTMLElement[] = [];
  const rightRowEls: HTMLElement[] = [];

  for (let rowIndex = 0; rowIndex < diff.rows.length; rowIndex++) {
    const row = diff.rows[rowIndex];
    const leftKindCls =
      row.kind === "removed"
        ? "is-removed"
        : row.kind === "changed"
          ? "is-changed"
          : row.kind === "added"
            ? "is-placeholder"
            : "is-equal";
    const rightKindCls =
      row.kind === "added"
        ? "is-added"
        : row.kind === "changed"
          ? "is-changed"
          : row.kind === "removed"
            ? "is-placeholder"
            : "is-equal";

    const leftLine = leftPane.createDiv({
      cls: `clip2md-conflict-line ${leftKindCls}`,
      attr: row.hunkIndex !== undefined ? { "data-hunk": String(row.hunkIndex) } : undefined,
    });
    leftLine.createSpan({
      cls: "clip2md-conflict-lineno",
      text: row.leftLineNo !== undefined ? String(row.leftLineNo) : "",
    });
    leftLine.createSpan({
      cls: "clip2md-conflict-marker",
      text: row.kind === "removed" ? "-" : row.kind === "changed" ? "~" : " ",
    });
    leftLine.createSpan({
      cls: "clip2md-conflict-code",
      text: row.leftText,
    });
    leftRowEls.push(leftLine);

    const rightLine = rightPane.createDiv({
      cls: `clip2md-conflict-line ${rightKindCls}`,
      attr: row.hunkIndex !== undefined ? { "data-hunk": String(row.hunkIndex) } : undefined,
    });
    rightLine.createSpan({
      cls: "clip2md-conflict-lineno",
      text: row.rightLineNo !== undefined ? String(row.rightLineNo) : "",
    });
    rightLine.createSpan({
      cls: "clip2md-conflict-marker",
      text: row.kind === "added" ? "+" : row.kind === "changed" ? "~" : " ",
    });
    rightLine.createSpan({
      cls: "clip2md-conflict-code",
      text: row.rightText,
    });
    rightRowEls.push(rightLine);
  }

  let syncEnabled = true;
  let syncingScroll = false;
  const syncScrollFrom = (source: HTMLElement, target: HTMLElement) => {
    if (!syncEnabled || syncingScroll) return;
    const sourceMax = Math.max(0, (source.scrollHeight || 0) - (source.clientHeight || 0));
    const targetMax = Math.max(0, (target.scrollHeight || 0) - (target.clientHeight || 0));
    syncingScroll = true;
    try {
      if (sourceMax > 0 && targetMax > 0) {
        target.scrollTop = Math.round((source.scrollTop / sourceMax) * targetMax);
      } else {
        target.scrollTop = source.scrollTop;
      }
      target.scrollLeft = source.scrollLeft;
    } finally {
      syncingScroll = false;
    }
  };

  if (typeof leftPane.addEventListener === "function" && typeof rightPane.addEventListener === "function") {
    leftPane.addEventListener("scroll", () => syncScrollFrom(leftPane, rightPane));
    rightPane.addEventListener("scroll", () => syncScrollFrom(rightPane, leftPane));
  }
  if (typeof syncCheckbox?.addEventListener === "function") {
    syncCheckbox.addEventListener("change", () => {
      syncEnabled = Boolean(syncCheckbox.checked);
    });
  }

  let currentHunk = -1;
  const clearActiveHunk = () => {
    for (const el of leftRowEls) el.classList?.remove?.("is-active-hunk");
    for (const el of rightRowEls) el.classList?.remove?.("is-active-hunk");
  };
  const jumpToHunk = (targetIndex: number) => {
    if (!diff.hunks.length) return;
    const wrapped = ((targetIndex % diff.hunks.length) + diff.hunks.length) % diff.hunks.length;
    currentHunk = wrapped;
    const hunk = diff.hunks[wrapped];
    clearActiveHunk();
    for (let r = hunk.startRow; r <= hunk.endRow; r++) {
      leftRowEls[r]?.classList?.add?.("is-active-hunk");
      rightRowEls[r]?.classList?.add?.("is-active-hunk");
    }
    const leftAnchor = leftRowEls[hunk.startRow];
    const rightAnchor = rightRowEls[hunk.startRow];
    if (typeof leftAnchor?.scrollIntoView === "function") {
      leftAnchor.scrollIntoView({ block: "center" });
    }
    if (typeof rightAnchor?.scrollIntoView === "function") {
      rightAnchor.scrollIntoView({ block: "center" });
    }
    if (nextBtn) {
      nextBtn.textContent = `跳到下一处差异 (${wrapped + 1}/${diff.hunks.length})`;
    }
    if (hunkStatus) {
      hunkStatus.textContent = `第 ${wrapped + 1}/${diff.hunks.length} 处（本地第 ${hunk.leftStartLine} 行 ↔ 云端第 ${hunk.rightStartLine} 行）`;
    }
  };

  if (diff.hunks.length === 0) {
    if (prevBtn) prevBtn.disabled = true;
    if (nextBtn) nextBtn.disabled = true;
  } else {
    if (typeof prevBtn?.addEventListener === "function") {
      prevBtn.addEventListener("click", () => {
        jumpToHunk(currentHunk <= 0 ? diff.hunks.length - 1 : currentHunk - 1);
      });
    }
    if (typeof nextBtn?.addEventListener === "function") {
      nextBtn.addEventListener("click", () => {
        jumpToHunk(currentHunk + 1);
      });
    }
  }

  return diff;
}
