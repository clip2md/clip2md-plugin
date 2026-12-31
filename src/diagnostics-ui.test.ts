import { beforeEach, describe, expect, it, vi } from "vitest";
import { webcrypto } from "node:crypto";
import type { App } from "obsidian";

const { request, notices, modals, FakeModal, FakeSetting, FakeNotice } = vi.hoisted(() => {
  interface FakeElement {
    tag: string;
    text: string;
    attrs: Record<string, string>;
    children: FakeElement[];
    setText: (value: string) => void;
    createEl: (tag: string, options?: { text?: string; attr?: Record<string, string> }) => FakeElement;
  }

  function makeEl(tag: string, text = "", attrs: Record<string, string> = {}): FakeElement {
    const el: FakeElement = {
      tag,
      text,
      attrs,
      children: [],
      setText(value: string) {
        el.text = value;
      },
      createEl(childTag, options) {
        const child = makeEl(childTag, options?.text ?? "", options?.attr ?? {});
        el.children.push(child);
        return child;
      },
    };
    return el;
  }

  class FakeButton {
    text = "";
    disabled = false;
    cta = false;
    clickHandler?: () => void;
    setButtonText(value: string) {
      this.text = value;
      return this;
    }
    setDisabled(value: boolean) {
      this.disabled = value;
      return this;
    }
    setCta() {
      this.cta = true;
      return this;
    }
    removeCta() {
      this.cta = false;
      return this;
    }
    setDestructive() {
      return this;
    }
    onClick(cb: () => void) {
      this.clickHandler = cb;
      return this;
    }
    click() {
      this.clickHandler?.();
    }
  }

  class FakeTextArea {
    value = "";
    disabled = false;
    changeHandler?: (value: string) => void;
    setPlaceholder() {
      return this;
    }
    setDisabled(value: boolean) {
      this.disabled = value;
      return this;
    }
    onChange(cb: (value: string) => void) {
      this.changeHandler = cb;
      return this;
    }
    input(value: string) {
      this.value = value;
      this.changeHandler?.(value);
    }
  }

  class FakeToggle {
    value = false;
    disabled = false;
    changeHandler?: (value: boolean) => void;
    setValue(value: boolean) {
      this.value = value;
      return this;
    }
    setDisabled(value: boolean) {
      this.disabled = value;
      return this;
    }
    onChange(cb: (value: boolean) => void) {
      this.changeHandler = cb;
      return this;
    }
    toggle(value: boolean) {
      this.value = value;
      this.changeHandler?.(value);
    }
  }

  const hoistedModals: FakeModal[] = [];
  const hoistedNotices: string[] = [];

  class FakeModal {
    titleEl = makeEl("div");
    contentEl = makeEl("div");
    opened = false;
    closed = false;
    buttons: FakeButton[] = [];
    textAreas: FakeTextArea[] = [];
    toggles: FakeToggle[] = [];
    constructor(public app: App) {
      hoistedModals.push(this);
    }
    onClose() {}
    open() {
      this.opened = true;
    }
    close() {
      if (this.closed) return;
      this.closed = true;
      this.onClose();
    }
  }

  class FakeSetting {
    private readonly modal?: FakeModal;
    constructor(containerEl: FakeElement) {
      this.modal = hoistedModals.find((m) => m.contentEl === containerEl);
    }
    setName() {
      return this;
    }
    setDesc() {
      return this;
    }
    addTextArea(cb: (t: FakeTextArea) => void) {
      const area = new FakeTextArea();
      this.modal?.textAreas.push(area);
      cb(area);
      return this;
    }
    addToggle(cb: (t: FakeToggle) => void) {
      const toggle = new FakeToggle();
      this.modal?.toggles.push(toggle);
      cb(toggle);
      return this;
    }
    addButton(cb: (b: FakeButton) => void) {
      const button = new FakeButton();
      this.modal?.buttons.push(button);
      cb(button);
      return this;
    }
  }

  class FakeNotice {
    constructor(message: string) {
      hoistedNotices.push(message);
    }
  }

  return {
    request: vi.fn(),
    notices: hoistedNotices,
    modals: hoistedModals,
    FakeModal,
    FakeSetting,
    FakeNotice,
  };
});

vi.mock("obsidian", async (importOriginal) => ({
  ...(await importOriginal<typeof import("obsidian")>()),
  requestUrl: request,
  Modal: FakeModal,
  Setting: FakeSetting,
  Notice: FakeNotice,
}));
import { DiagnosticsUI } from "./diagnostics-ui";
import type { LocalLogger } from "./local-diagnostics";
beforeEach(() => {
  vi.stubGlobal("crypto", webcrypto);
  request.mockReset();
  notices.length = 0;
  modals.length = 0;
});
function fixture() {
  const disk = new Map<string, string>();
  const folders = new Set<string>();
  const io = {
    exists: async (p: string) => disk.has(p) || folders.has(p),
    read: async (p: string) => {
      if (!disk.has(p)) throw new Error("missing");
      return disk.get(p)!;
    },
    write: async (p: string, value: string) => {
      disk.set(p, value);
    },
    mkdir: async (p: string) => {
      folders.add(p);
    },
    rename: async (from: string, to: string) => {
      if (disk.has(to)) throw new Error("target exists");
      disk.set(to, disk.get(from)!);
      disk.delete(from);
    },
    remove: async (p: string) => {
      disk.delete(p);
    },
  };
  const state = new Map<string, unknown>();
  let key = "first-key";
  const app = {
    vault: { configDir: ".custom", adapter: io },
    loadLocalStorage: (k: string) => state.get(k),
    saveLocalStorage: (k: string, v: unknown) => state.set(k, v),
  } as unknown as App;
  const options = {
    app,
    logger: { device: "device", log: vi.fn() } as unknown as LocalLogger,
    apiBase: "https://api.example/api",
    website: "https://example",
    key: () => key,
    enabled: () => ({}),
  };
  const ui = new DiagnosticsUI(options);
  vi.spyOn(ui, "report").mockResolvedValue({ schema: 1, logs: [] } as any);
  return {
    ui,
    state,
    disk,
    reboot: () => new DiagnosticsUI(options),
    setKey: (value: string) => {
      key = value;
    },
  };
}
describe("manual feedback diagnostics", () => {
  it("creates one ticket and only retries its failed attachment", async () => {
    const f = fixture();
    request
      .mockResolvedValueOnce({ status: 200, json: { id: 7 } })
      .mockResolvedValueOnce({ status: 500 });
    expect(await f.ui.submit("同步出现了问题", true)).toContain("附件尚未上传");
    expect(JSON.stringify([...f.state])).not.toContain("first-key");
    request.mockResolvedValueOnce({ status: 200 });
    expect(await f.ui.retry()).toBe("附件已补传");
    expect(request.mock.calls.map((c) => c[0].url)).toEqual([
      "https://api.example/api/feedback",
      "https://api.example/api/feedback/7/attachments",
      "https://api.example/api/feedback/7/attachments",
    ]);
  });
  it("never submits an old pending report with a different credential", async () => {
    const f = fixture();
    request
      .mockResolvedValueOnce({ status: 200, json: { id: 7 } })
      .mockResolvedValueOnce({ status: 500 });
    await f.ui.submit("同步出现了问题", true);
    f.setKey("second-key");
    expect(await f.ui.retry()).toContain("没有待补传");
    expect(request).toHaveBeenCalledTimes(2);
    f.setKey("first-key");
    request.mockResolvedValueOnce({ status: 200 });
    expect(await f.ui.retry()).toBe("附件已补传");
  });
  it("stops further network calls if the account changes during ticket creation", async () => {
    const f = fixture();
    request.mockImplementationOnce(async () => {
      f.setKey("other");
      return { status: 200, json: { id: 7 } };
    });
    await expect(f.ui.submit("同步出现了问题", true)).rejects.toThrow(
      "账号已变化",
    );
    expect(request).toHaveBeenCalledOnce();
  });
  it("allows a feedback without logs and does not collect or upload diagnostics", async () => {
    const f = fixture();
    request.mockResolvedValue({ status: 200, json: { id: 8 } });
    expect(await f.ui.submit("希望改进这个功能", false)).toContain("未附日志");
    expect(f.ui.report).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledOnce();
  });
  it("keeps a large attachment outside limited localStorage and resumes after plugin restart", async () => {
    const f = fixture();
    vi.mocked(f.ui.report).mockResolvedValue({
      schema: 1,
      logs: ["x".repeat(6 * 1024 * 1024)],
    } as any);
    request
      .mockResolvedValueOnce({ status: 200, json: { id: 9 } })
      .mockResolvedValueOnce({ status: 500 });
    await f.ui.submit("大日志附件上传失败", true);
    expect(f.state.size).toBe(0);
    expect(
      [...f.disk.values()].some((text) => text.length > 6 * 1024 * 1024),
    ).toBe(true);
    request.mockResolvedValueOnce({ status: 200 });
    expect(await f.reboot().retry()).toBe("附件已补传");
    expect(
      request.mock.calls.filter((c) => c[0].url.endsWith("/feedback")),
    ).toHaveLength(1);
  });
  it("blocks duplicate submissions of the same feedback within the cooldown window while allowing edited content", async () => {
    const f = fixture();
    request
      .mockResolvedValueOnce({ status: 200, json: { id: 21 } })
      .mockResolvedValueOnce({ status: 200 })
      .mockResolvedValueOnce({ status: 200, json: { id: 22 } })
      .mockResolvedValueOnce({ status: 200 });
    expect(await f.ui.submit("手机端同步一直卡住", true)).toBe(
      "反馈 #21 与诊断附件已提交",
    );
    expect(await f.ui.submit("  手机端同步一直卡住  ", true)).toBe(
      "反馈 #21 已提交，无需重复提交",
    );
    expect(
      request.mock.calls.filter((c) => c[0].url.endsWith("/feedback")),
    ).toHaveLength(1);
    expect(await f.ui.submit("补充一下：只有超长标题失败", true)).toBe(
      "反馈 #22 与诊断附件已提交",
    );
    expect(
      request.mock.calls.filter((c) => c[0].url.endsWith("/feedback")),
    ).toHaveLength(2);
  });
  it("defaults diagnostic report attachment toggle to unchecked (opt-in) and only attaches when explicitly toggled on", async () => {
    const f = fixture();
    request.mockResolvedValueOnce({ status: 200, json: { id: 29 } });

    f.ui.open();
    const modal = modals[0];
    expect(modal.toggles).toHaveLength(1);
    expect(modal.toggles[0].value).toBe(false);

    modal.textAreas[0].input("默认不附诊断报告的反馈测试");
    const submitBtn = modal.buttons.find((b) => b.text === "提交反馈")!;
    submitBtn.click();

    await vi.waitFor(() => expect(modal.closed).toBe(true));
    expect(f.ui.report).not.toHaveBeenCalled();
    expect(request.mock.calls.map((c) => c[0].url)).toEqual([
      "https://api.example/api/feedback",
    ]);
    expect(notices).toContain("反馈 #29 已提交，未附日志");

    // Opting in via the toggle attaches the diagnostic report.
    request
      .mockResolvedValueOnce({ status: 200, json: { id: 30 } })
      .mockResolvedValueOnce({ status: 200 });
    f.ui.open();
    const optInModal = modals[1];
    expect(optInModal.toggles[0].value).toBe(false);
    optInModal.toggles[0].toggle(true);
    optInModal.textAreas[0].input("手动勾选附加诊断报告测试");
    optInModal.buttons.find((b) => b.text === "提交反馈")!.click();

    await vi.waitFor(() => expect(optInModal.closed).toBe(true));
    expect(f.ui.report).toHaveBeenCalledOnce();
    expect(request.mock.calls.map((c) => c[0].url)).toEqual([
      "https://api.example/api/feedback",
      "https://api.example/api/feedback",
      "https://api.example/api/feedback/30/attachments",
    ]);
    expect(notices).toContain("反馈 #30 与诊断附件已提交");
  });
  it("disables feedback buttons while submitting, prevents rapid double-clicks, and closes with a notice on success", async () => {
    const f = fixture();
    let resolveTicket!: (value: { status: number; json: { id: number } }) => void;
    request
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveTicket = resolve;
          }),
      )
      .mockResolvedValueOnce({ status: 200 });

    f.ui.open();
    f.ui.open();
    expect(modals).toHaveLength(1);
    const modal = modals[0];
    expect(modal.toggles[0].value).toBe(false);
    modal.toggles[0].toggle(true);
    modal.textAreas[0].input("连续点击测试问题描述");
    const submitBtn = modal.buttons.find((b) => b.text === "提交反馈")!;
    const retryBtn = modal.buttons.find((b) => b.text === "仅重试附件")!;

    submitBtn.click();
    expect(submitBtn.disabled).toBe(true);
    expect(submitBtn.text).toBe("提交中...");
    expect(retryBtn.disabled).toBe(true);
    expect(modal.textAreas[0].disabled).toBe(true);

    // Rapid repeated clicks while in-flight must be ignored.
    submitBtn.click();
    submitBtn.click();

    await vi.waitFor(() => expect(resolveTicket).toBeTypeOf("function"));
    resolveTicket({ status: 200, json: { id: 31 } });
    await vi.waitFor(() => expect(modal.closed).toBe(true));

    // Clicking again even if invoked directly after completion must never resubmit.
    submitBtn.click();
    expect(submitBtn.disabled).toBe(true);
    expect(submitBtn.text).toBe("已提交");
    expect(
      request.mock.calls.filter((c) => c[0].url.endsWith("/feedback")),
    ).toHaveLength(1);
    expect(notices).toContain("反馈 #31 与诊断附件已提交");

    // Can open a fresh modal once the previous one is closed.
    f.ui.open();
    expect(modals).toHaveLength(2);
  });
  it("keeps the modal open and shifts CTA to attachment retry when upload fails, then closes once uploaded", async () => {
    const f = fixture();
    request
      .mockResolvedValueOnce({ status: 200, json: { id: 41 } })
      .mockResolvedValueOnce({ status: 500 })
      .mockResolvedValueOnce({ status: 200 });

    f.ui.open();
    const modal = modals[0];
    expect(modal.toggles[0].value).toBe(false);
    modal.toggles[0].toggle(true);
    modal.textAreas[0].input("附件上传失败场景测试");
    const submitBtn = modal.buttons.find((b) => b.text === "提交反馈")!;
    const retryBtn = modal.buttons.find((b) => b.text === "仅重试附件")!;

    submitBtn.click();
    await vi.waitFor(() => expect(submitBtn.text).toBe("请先补传附件"));

    expect(modal.closed).toBe(false);
    expect(submitBtn.disabled).toBe(true);
    expect(submitBtn.cta).toBe(false);
    expect(retryBtn.disabled).toBe(false);
    expect(retryBtn.cta).toBe(true);

    // Clicking submit again must not create a second ticket.
    submitBtn.click();
    expect(
      request.mock.calls.filter((c) => c[0].url.endsWith("/feedback")),
    ).toHaveLength(1);

    retryBtn.click();
    await vi.waitFor(() => expect(modal.closed).toBe(true));
    expect(notices).toContain("附件已补传");
  });
});
