// @vitest-environment jsdom
import { act, Activity, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { afterEach, expect, it, vi } from "vitest";
import { ActionError, useButtonFeedback } from "./button-feedback";

afterEach(() => vi.useRealTimers());

function mount() {
  let feedback!: ReturnType<typeof useButtonFeedback>;
  let visible = true;
  function Harness() {
    feedback = useButtonFeedback();
    return <><button {...feedback.props("copy")}>{feedback.icon("copy", <svg />)}{feedback.label("copy", "复制", "已复制")}</button>
      <ActionError error={feedback.error("copy")} /></>;
  }
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const render = () => flushSync(() => root.render(<StrictMode><Activity mode={visible ? "visible" : "hidden"}><Harness /></Activity></StrictMode>));
  render();
  return { get feedback() { return feedback; }, container, rerender: render,
    show(value: boolean) { visible = value; render(); }, close() { flushSync(() => root.unmount()); container.remove(); } };
}

it.each(["success", "error", "cancel"])("settles a %s result completed while its page is hidden", async outcome => {
  vi.useFakeTimers();
  const view = mount();
  let resolve!: (value?: boolean) => void;
  let reject!: (error: Error) => void;
  const request = new Promise<boolean | undefined>((done, failed) => { resolve = done; reject = failed; });
  let task!: Promise<unknown>;
  try {
    flushSync(() => { task = view.feedback.run("copy", () => request); });
    view.show(false);
    await act(async () => {
      if (outcome === "error") reject(new Error("隐藏期间操作失败"));
      else resolve(outcome === "cancel" ? false : true);
      await task;
    });
    flushSync(() => vi.advanceTimersByTime(1200));
    view.show(true);
    expect(view.container.querySelector("button")?.hasAttribute("aria-busy")).toBe(false);
    expect(view.container.querySelector("button")?.disabled).toBe(false);
    expect(view.feedback.status("copy")).toBeUndefined();
    expect(view.feedback.error("copy")).toBe(outcome === "error" ? "隐藏期间操作失败" : "");
  } finally { view.close(); }
});

it("keeps a real pending request locked after hiding and revealing its page", async () => {
  const view = mount();
  let resolve!: () => void;
  const request = new Promise<void>(done => { resolve = done; });
  let task!: Promise<unknown>;
  try {
    flushSync(() => { task = view.feedback.run("copy", () => request); });
    view.show(false);
    view.show(true);
    expect(view.container.querySelector("button")?.getAttribute("aria-busy")).toBe("true");
    expect(view.container.querySelector("button")?.disabled).toBe(true);
    await act(async () => { resolve(); await task; });
    expect(view.feedback.status("copy")).toBe("success");
  } finally { view.close(); }
});

it("uses the remaining feedback deadline when revealing a recently completed operation", async () => {
  vi.useFakeTimers();
  const view = mount();
  let resolve!: () => void;
  const request = new Promise<void>(done => { resolve = done; });
  let task!: Promise<unknown>;
  try {
    flushSync(() => { task = view.feedback.run("copy", () => request); });
    view.show(false);
    await act(async () => { resolve(); await task; });
    flushSync(() => vi.advanceTimersByTime(100));
    view.show(true);
    expect(view.feedback.status("copy")).toBe("success");
    flushSync(() => vi.advanceTimersByTime(899));
    expect(view.feedback.isLocked("copy")).toBe(true);
    flushSync(() => vi.advanceTimersByTime(1));
    expect(view.feedback.status("copy")).toBeUndefined();
  } finally { view.close(); }
});

it("locks duplicate entry points synchronously through the real request and one second result", async () => {
  vi.useFakeTimers();
  const view = mount();
  let resolve!: () => void;
  const request = new Promise<void>(done => { resolve = done; });
  const operation = vi.fn(() => request);
  let task!: Promise<unknown>;
  try {
    flushSync(() => { task = view.feedback.run("copy", operation); void view.feedback.run("copy", operation); });
    expect(operation).toHaveBeenCalledTimes(1);
    expect(view.container.querySelector("button")?.disabled).toBe(true);
    flushSync(() => vi.advanceTimersByTime(5000));
    expect(view.feedback.status("copy")).toBe("pending");
    await act(async () => { resolve(); await task; });
    flushSync(() => vi.advanceTimersByTime(999));
    expect(view.feedback.isLocked("copy")).toBe(true);
    await view.feedback.run("copy", operation);
    expect(operation).toHaveBeenCalledTimes(1);
    flushSync(() => vi.advanceTimersByTime(1));
    expect(view.feedback.isLocked("copy")).toBe(false);
  } finally { view.close(); }
});

it("reserves the error area and keeps failure details after button feedback expires", async () => {
  vi.useFakeTimers();
  const view = mount();
  try {
    expect(view.container.querySelector(".action-error-slot")).not.toBeNull();
    await act(async () => { await view.feedback.run("copy", () => { throw new Error("剪贴板不可用，请重试"); }); });
    flushSync(() => vi.advanceTimersByTime(1000));
    expect(view.feedback.isLocked("copy")).toBe(false);
    expect(view.feedback.error("copy")).toBe("剪贴板不可用，请重试");
    expect(view.container.querySelector('[role="alert"]')?.textContent).toBe("剪贴板不可用，请重试");
  } finally { view.close(); }
});

it("treats cancellation as idle and leaves unrelated actions available", async () => {
  const view = mount();
  try {
    flushSync(() => { expect(view.feedback.start("export")).toBe(true); expect(view.feedback.start("copy")).toBe(true); });
    flushSync(() => view.feedback.finish("copy", undefined));
    expect(view.feedback.isLocked("copy")).toBe(false);
    expect(view.feedback.status("copy")).toBeUndefined();
    expect(view.feedback.isLocked("export")).toBe(true);
    expect(view.feedback.error("copy")).toBe("");
  } finally { view.close(); }
});


it("keeps the feedback API stable across unrelated parent renders", () => {
  const view = mount();
  try {
    const previous = view.feedback;
    view.rerender();
    expect(view.feedback).toBe(previous);
  } finally { view.close(); }
});
