// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import {
  computeLineDiff,
  CONFLICT_CLOSE_CONSEQUENCE_HINT,
  formatConflictSummaryText,
  renderConflictDiffView,
} from "./conflict-diff";

function patchObsidianCreateEl(root: HTMLElement): void {
  const attach = (el: HTMLElement) => {
    const target = el as HTMLElement & {
      createEl?: (tag: string, opts?: { cls?: string; text?: string; attr?: Record<string, string> }) => HTMLElement;
      createDiv?: (opts?: { cls?: string; text?: string; attr?: Record<string, string> }) => HTMLDivElement;
      createSpan?: (opts?: { cls?: string; text?: string; attr?: Record<string, string> }) => HTMLSpanElement;
    };
    if (typeof target.createEl !== "function") {
      target.createEl = (tag, opts) => {
        const child = document.createElement(tag);
        if (opts?.cls) child.className = opts.cls;
        if (opts?.text !== undefined) child.textContent = opts.text;
        if (opts?.attr) {
          for (const [k, v] of Object.entries(opts.attr)) child.setAttribute(k, v);
        }
        el.appendChild(child);
        attach(child);
        return child;
      };
      target.createDiv = (opts) => target.createEl!("div", opts) as HTMLDivElement;
      target.createSpan = (opts) => target.createEl!("span", opts) as HTMLSpanElement;
    }
  };
  attach(root);
}

describe("local edit conflict diff modal (#1)", () => {
  it("computes aligned line diff hunks and summary statistics accurately", () => {
    const before = [
      "---",
      "title: 笔记标题",
      "---",
      "第一段不变",
      "用户本地修改的第二段",
      "用户新增的批注",
      "第三段不变",
      "旧尾部",
    ].join("\n");
    const proposed = [
      "---",
      "title: 笔记标题",
      "---",
      "第一段不变",
      "云端更新的第二段",
      "第三段不变",
      "新尾部一",
      "新尾部二",
    ].join("\n");

    const diff = computeLineDiff(before, proposed);
    expect(diff.hunks).toHaveLength(2);
    expect(diff.stats.changed).toBe(2);
    expect(diff.stats.removed).toBe(1);
    expect(diff.stats.added).toBe(1);
    expect(diff.stats.totalHunks).toBe(2);
    expect(formatConflictSummaryText(3, diff.stats)).toContain("当前待处理本地冲突：共 3 篇");
    expect(formatConflictSummaryText(3, diff.stats)).toContain("共 2 处差异");
  });

  it("renders diff highlighting, close-window consequence hint, hunk jumping, and dual-pane scroll sync", () => {
    const modalEl = document.createElement("div");
    const contentEl = document.createElement("div");
    patchObsidianCreateEl(contentEl);

    const diff = renderConflictDiffView(
      { modalEl, contentEl } as never,
      {
        before: "行一\n本地行二\n行三\n本地行四",
        proposed: "行一\n云端行二\n行三\n云端行四\n云端新增行五",
        pendingConflictCount: 4,
      },
    );

    expect(diff.hunks).toHaveLength(2);
    expect(modalEl.classList.contains("clip2md-conflict-modal")).toBe(true);
    expect(contentEl.querySelector(".clip2md-conflict-summary")?.textContent).toContain("共 4 篇");
    expect(contentEl.querySelector(".clip2md-conflict-close-hint")?.textContent).toBe(
      CONFLICT_CLOSE_CONSEQUENCE_HINT,
    );

    const panes = contentEl.querySelectorAll<HTMLElement>(".clip2md-conflict-pane");
    expect(panes).toHaveLength(2);
    const [leftPane, rightPane] = Array.from(panes);

    // Mock scrollIntoView on line rows to assert jump-to-next-diff navigation
    const scrollSpies: Array<ReturnType<typeof vi.fn>> = [];
    for (const line of Array.from(contentEl.querySelectorAll<HTMLElement>(".clip2md-conflict-line"))) {
      const spy = vi.fn();
      line.scrollIntoView = spy;
      scrollSpies.push(spy);
    }

    const buttons = Array.from(contentEl.querySelectorAll<HTMLButtonElement>(".clip2md-conflict-nav-btn"));
    const [prevBtn, nextBtn] = buttons;
    expect(nextBtn.textContent).toBe("跳到下一处差异 (0/2)");

    // Jump to hunk 1, then hunk 2, then wrap to hunk 1
    nextBtn.click();
    expect(nextBtn.textContent).toBe("跳到下一处差异 (1/2)");
    expect(contentEl.querySelectorAll(".clip2md-conflict-line.is-active-hunk").length).toBeGreaterThan(0);
    expect(scrollSpies.some((spy) => spy.mock.calls.length > 0)).toBe(true);

    nextBtn.click();
    expect(nextBtn.textContent).toBe("跳到下一处差异 (2/2)");

    prevBtn.click();
    expect(nextBtn.textContent).toBe("跳到下一处差异 (1/2)");

    // Verify proportional scroll sync between left and right panes
    Object.defineProperty(leftPane, "scrollHeight", { value: 1000, configurable: true });
    Object.defineProperty(leftPane, "clientHeight", { value: 200, configurable: true });
    Object.defineProperty(rightPane, "scrollHeight", { value: 1800, configurable: true });
    Object.defineProperty(rightPane, "clientHeight", { value: 200, configurable: true });

    leftPane.scrollTop = 400; // 50% of 800 scrollable range
    leftPane.dispatchEvent(new Event("scroll"));
    expect(rightPane.scrollTop).toBe(800); // 50% of 1600 scrollable range

    // Disabling sync stops mirroring scrollTop
    const toggle = contentEl.querySelector<HTMLInputElement>(".clip2md-conflict-sync-toggle input")!;
    toggle.checked = false;
    toggle.dispatchEvent(new Event("change"));
    leftPane.scrollTop = 100;
    leftPane.dispatchEvent(new Event("scroll"));
    expect(rightPane.scrollTop).toBe(800);
  });
});
