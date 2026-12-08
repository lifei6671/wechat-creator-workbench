// @vitest-environment jsdom
import { Theme } from "@radix-ui/themes";
import { act } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { WorkspaceToast } from "./WorkspaceToast";

it("retains operation errors until explicitly dismissed", () => {
  vi.useFakeTimers();
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const notice = { type: "error" as const, text: "无法读取文件，请重试" };
  const dismiss = vi.fn();
  try {
    flushSync(() => root.render(<Theme><WorkspaceToast notice={notice} onDismiss={dismiss} /></Theme>));
    flushSync(() => vi.advanceTimersByTime(60_000));
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(notice.text);
    expect(container.querySelector('[data-leaving]')).toBeNull();
    expect(dismiss).not.toHaveBeenCalled();
    flushSync(() => container.querySelector<HTMLButtonElement>('[aria-label="关闭通知"]')!.click());
    flushSync(() => vi.advanceTimersByTime(180));
    expect(dismiss).toHaveBeenCalledExactlyOnceWith(notice);
  } finally {
    flushSync(() => root.unmount()); container.remove(); vi.useRealTimers();
  }
});

it("dismisses feedback after its display time and exit transition", () => {
  vi.useFakeTimers();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const notice = { type: "info" as const, text: "已复制" };
  const dismiss = vi.fn(() => root.render(null));
  try {
    flushSync(() => root.render(<Theme><WorkspaceToast notice={notice} onDismiss={dismiss} /></Theme>));
    expect(container.querySelector('[role="status"]')?.textContent).toBe(notice.text);
    flushSync(() => vi.advanceTimersByTime(3999));
    expect(container.querySelector("[data-leaving]")).toBeNull();
    flushSync(() => vi.advanceTimersByTime(1));
    expect(container.querySelector("[data-leaving]")).not.toBeNull();
    expect(dismiss).not.toHaveBeenCalled();
    flushSync(() => vi.advanceTimersByTime(180));
    expect(dismiss).toHaveBeenCalledExactlyOnceWith(notice);
    expect(container.querySelector('[role="status"]')).toBeNull();
  } finally {
    flushSync(() => root.unmount());
    container.remove();
    vi.useRealTimers();
  }
});

it("waits for file reveal, prevents duplicate clicks and retains its result for one second", async () => {
  vi.useFakeTimers();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const notice = { type: "success" as const, text: "Markdown 已导出", path: "C:\\导出目录\\文章.md" };
  let finish!: () => void;
  const reveal = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
  const dismiss = vi.fn();
  try {
    flushSync(() => root.render(<Theme><WorkspaceToast notice={notice} onDismiss={dismiss} onReveal={reveal} /></Theme>));
    const button = container.querySelector<HTMLButtonElement>('[aria-label="在文件夹中显示"]')!;
    expect(container.querySelector(".action-error-slot")).toBeNull();
    expect(container.querySelector(".toast-reveal-error")).toBeNull();
    flushSync(() => { button.click(); button.click(); });
    expect(reveal).toHaveBeenCalledExactlyOnceWith(notice.path);
    expect(button.disabled).toBe(true);
    expect(button.getAttribute("aria-busy")).toBe("true");
    flushSync(() => vi.advanceTimersByTime(10000));
    expect(container.querySelector("[data-leaving]")).toBeNull();
    await act(async () => finish());
    flushSync(() => vi.advanceTimersByTime(0));
    expect(button.getAttribute("data-feedback-state")).toBe("success");
    flushSync(() => vi.advanceTimersByTime(999));
    expect(button.disabled).toBe(true);
    flushSync(() => vi.advanceTimersByTime(1));
    expect(button.disabled).toBe(false);
    expect(dismiss).not.toHaveBeenCalled();
  } finally {
    flushSync(() => root.unmount()); container.remove(); vi.useRealTimers();
  }
});

it("keeps reveal errors beside the button until retry succeeds", async () => {
  vi.useFakeTimers();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const notice = { type: "success" as const, text: "Markdown 已导出", path: "/Users/test/导出目录/文章.md" };
  const reveal = vi.fn().mockRejectedValueOnce(new Error("文件不存在，请重新导出")).mockResolvedValue(undefined);
  const dismiss = vi.fn();
  try {
    flushSync(() => root.render(<Theme><WorkspaceToast notice={notice} onDismiss={dismiss} onReveal={reveal} /></Theme>));
    const button = container.querySelector<HTMLButtonElement>('[aria-label="在文件夹中显示"]')!;
    flushSync(() => button.click());
    await act(async () => {});
    flushSync(() => vi.advanceTimersByTime(1000));
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("文件不存在，请重新导出");
    expect(container.querySelector('[role="alert"]')?.getAttribute("tabindex")).toBe("0");
    expect(container.querySelector('[role="status"]')).toBeNull();
    flushSync(() => vi.advanceTimersByTime(10000));
    expect(dismiss).not.toHaveBeenCalled();
    flushSync(() => button.click());
    await act(async () => {});
    flushSync(() => vi.advanceTimersByTime(0));
    expect(reveal).toHaveBeenLastCalledWith(notice.path);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelector('[role="status"]')?.textContent).toBe(notice.text);
  } finally {
    flushSync(() => root.unmount()); container.remove(); vi.useRealTimers();
  }
});
