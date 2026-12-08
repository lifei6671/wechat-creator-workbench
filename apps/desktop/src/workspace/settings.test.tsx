// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { Theme } from "@radix-ui/themes";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { desktop, type AiSettings } from "../desktop";
import { BackupPanel } from "./Backup";
import { ModelSettings } from "./AiSettings";
import { MigrationPanel } from "./Migration";
import { McpSettings, S3Fields, SettingsDialog, TrashRetentionSetting, ViewShortcutSetting } from "./Settings";
import { SyncSettings } from "./SyncSettings";

it("saves a changed sync address, retains drafts during status refresh and keeps the old connection on failure", async () => {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const binding = { url: "https://old.example.test/", deviceId: "local", instanceId: "instance", epoch: "epoch", paused: false };
  const status = vi.spyOn(desktop, "syncStatus").mockResolvedValue(binding);
  vi.spyOn(desktop, "syncDevices").mockResolvedValue({ currentDeviceId: "local", devices: [] });
  let refresh!: () => void;
  vi.mocked(desktop.onSyncStatusChanged).mockImplementation(async listener => { refresh = listener; return () => {}; });
  let finish!: (saved: typeof binding) => void;
  const save = vi.spyOn(desktop, "syncChangeUrl").mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const sync = vi.fn();
  const busyChanged = vi.fn();
  function edit(value: string) {
    const input = container.querySelector<HTMLInputElement>("#sync-bound-url")!;
    flushSync(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  try {
    flushSync(() => root.render(<Theme><SyncSettings onSync={sync} onResolve={vi.fn()} onRebuild={vi.fn()} onBusyChange={busyChanged} /></Theme>));
    await vi.waitFor(() => expect(container.querySelector<HTMLInputElement>("#sync-bound-url")?.value).toBe(binding.url));
    const input = container.querySelector<HTMLInputElement>("#sync-bound-url")!;
    const form = input.closest("form")!;
    const button = form.querySelector<HTMLButtonElement>("button")!;
    expect(input.readOnly).toBe(false);
    expect(button.disabled).toBe(true);
    edit("https://new.example.test");
    flushSync(() => refresh());
    await vi.waitFor(() => expect(status).toHaveBeenCalledTimes(2));
    expect(input.value).toBe("https://new.example.test");
    flushSync(() => form.requestSubmit());
    expect(save).toHaveBeenCalledWith("https://new.example.test");
    expect(input.disabled).toBe(true);
    expect(button.disabled).toBe(true);
    expect(button.querySelector(".rt-Spinner")).not.toBeNull();
    flushSync(() => form.requestSubmit());
    expect(save).toHaveBeenCalledTimes(1);
    finish({ ...binding, url: "https://new.example.test/" });
    await vi.waitFor(() => expect(button.textContent).toBe("已保存"));
    expect(input.value).toBe("https://new.example.test/");
    expect(busyChanged).toHaveBeenLastCalledWith(false);
    expect(sync).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(button.textContent).toBe("保存"), { timeout: 2000 });
    save.mockRejectedValueOnce({ code: "SYNC_ADDRESS_IDENTITY", message: "新地址不属于当前同步服务，未修改服务地址" });
    edit("https://another.example.test/");
    flushSync(() => form.requestSubmit());
    await vi.waitFor(() => expect(button.textContent).toBe("保存失败"));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("新地址不属于当前同步服务");
    expect(input.value).toBe("https://another.example.test/");
    expect(container.textContent).toContain("立即同步");
  } finally { flushSync(() => root.unmount()); container.remove(); }
});

it("suspends sync reads during migration, ignores late shutdown failures and resumes genuine error reporting afterward", async () => {
  const binding = { url: "https://sync.example.test/", deviceId: "local", instanceId: "instance", epoch: "epoch", paused: false };
  const status = vi.spyOn(desktop, "syncStatus").mockResolvedValue(binding);
  vi.mocked(desktop.syncActivity).mockResolvedValue({ phase: "idle", error: null, lastExchangeAt: 1, hasLocalContent: true, initialized: true, pending: false, incoming: false, issues: 0 });
  vi.spyOn(desktop, "syncDevices").mockResolvedValue({ currentDeviceId: "local", devices: [] });
  let changed!: () => void;
  vi.mocked(desktop.onSyncStatusChanged).mockImplementation(async callback => { changed = callback; return () => {}; });
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const render = (suspended: boolean) => flushSync(() => root.render(<Theme><SyncSettings suspended={suspended}
    onSync={vi.fn()} onResolve={vi.fn()} onRebuild={vi.fn()} /></Theme>));
  try {
    render(false);
    await vi.waitFor(() => expect(container.querySelector(".sync-state")?.textContent).toBe("已同步"));
    let reject!: (reason: unknown) => void;
    status.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
    changed();
    render(true);
    const readsAtSuspension = status.mock.calls.length;
    await act(async () => {
      reject({ code: "EXIT_PENDING", message: "数据库已关闭，应用正在重启" });
      changed();
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(status).toHaveBeenCalledTimes(readsAtSuspension);
    expect(container.querySelector(".sync-state")?.textContent).toBe("等待同步");
    expect(container.querySelector(".sync-state")?.getAttribute("title")).toBe("等待同步");
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect([...container.querySelectorAll<HTMLButtonElement>("button")].filter(button => button.textContent === "立即同步").every(button => button.disabled)).toBe(true);

    render(false);
    await vi.waitFor(() => expect(container.querySelector(".sync-state")?.textContent).toBe("已同步"));
    expect(status.mock.calls.length).toBeGreaterThan(readsAtSuspension);
    status.mockRejectedValueOnce(new Error("同步服务不可用，请稍后重试"));
    changed();
    await vi.waitFor(() => expect(container.querySelector(".sync-state")?.textContent).toBe("同步失败"));
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("同步服务不可用，请稍后重试");
  } finally { flushSync(() => root.unmount()); container.remove(); }
});

it("shows seven-day trash retention and persists changes including disabling automatic cleanup", async () => {
  const preference = vi.spyOn(desktop, "trashRetention").mockImplementation(async days => days ?? 7);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    flushSync(() => root.render(<Theme><form><TrashRetentionSetting /></form></Theme>));
    await vi.waitFor(() => expect(container.querySelector("#trash-retention")?.textContent).toContain("7 天"));
    expect(container.querySelector("#trash-retention")?.getAttribute("aria-describedby")).toBe("trash-retention-hint");
    for (const days of [30, 0]) {
      const select = container.querySelector("select")!;
      flushSync(() => { select.value = String(days); select.dispatchEvent(new Event("change", { bubbles: true })); });
      await vi.waitFor(() => expect(preference).toHaveBeenLastCalledWith(days));
      await vi.waitFor(() => expect(container.querySelector("#trash-retention")?.textContent).toContain(days ? "30 天" : "不自动清理"));
    }
  } finally { flushSync(() => root.unmount()); container.remove(); }
});
it("keeps trash retention failures inside the description and restores the hint after retry", async () => {
  vi.spyOn(desktop, "trashRetention").mockResolvedValueOnce(7)
    .mockRejectedValueOnce(new Error("无法保存回收站保留时间，请重试"))
    .mockResolvedValueOnce(30);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    flushSync(() => root.render(<Theme><form><TrashRetentionSetting /></form></Theme>));
    const trigger = container.querySelector("#trash-retention")!;
    await vi.waitFor(() => expect(trigger.textContent).toContain("7 天"));
    const description = trigger.closest(".setting-row")!.querySelector(".setting-description")!;
    const errorSlot = description.querySelector(".action-error-slot")!;
    const select = container.querySelector("select")!;
    flushSync(() => { select.value = "30"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await vi.waitFor(() => expect(errorSlot.textContent).toContain("无法保存回收站保留时间，请重试"));
    expect(description.querySelector(".setting-hint")?.getAttribute("aria-hidden")).toBe("true");
    expect(document.getElementById(trigger.getAttribute("aria-describedby")!)).toBe(errorSlot);
    expect(errorSlot.querySelector('[role="alert"]')).not.toBeNull();
    expect(errorSlot.getAttribute("tabindex")).toBe("0");
    await vi.waitFor(() => expect(trigger.hasAttribute("disabled")).toBe(false));
    flushSync(() => { select.value = "30"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await vi.waitFor(() => expect(trigger.textContent).toContain("30 天"));
    expect(description.querySelector(".action-error-slot")).toBe(errorSlot);
    expect(errorSlot.querySelector('[role="alert"]')).toBeNull();
    expect(errorSlot.getAttribute("tabindex")).toBe("-1");
    expect(document.getElementById(trigger.getAttribute("aria-describedby")!)?.textContent).toContain("按移入回收站的时间计算");
  } finally { flushSync(() => root.unmount()); container.remove(); }
});

beforeEach(() => {
  vi.spyOn(desktop, "onSyncStatusChanged").mockResolvedValue(() => {});
  vi.spyOn(desktop, "syncActivity").mockResolvedValue(null);
  vi.spyOn(desktop, "syncConflicts").mockResolvedValue([]);
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("explains what to enter in every first-time sync setting", async () => {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  vi.spyOn(desktop, "syncStatus").mockResolvedValue(null);
  vi.spyOn(desktop, "syncDefaultDeviceName").mockResolvedValue("办公电脑");
  try {
    flushSync(() => root.render(<Theme><SyncSettings onSync={vi.fn()} onResolve={vi.fn()} onRebuild={vi.fn()} /></Theme>));
    await vi.waitFor(() => expect(container.querySelector<HTMLInputElement>("#sync-name")?.value).toBe("办公电脑"));
    for (const [id, context] of [
      ["sync-url", "HTTPS 根地址"], ["sync-name", "设备列表"],
      ["sync-code", "SETUP_SECRET"],
    ]) {
      const description = container.querySelector(`#${id}`)?.getAttribute("aria-describedby");
      expect(description).toBe(`${id}-hint`);
      expect(document.getElementById(description!)?.textContent).toContain(context);
    }
    expect(container.querySelector("#sync-method")).toBeNull();
    expect(container.querySelector<HTMLInputElement>("#sync-code")?.type).toBe("text");
    expect(container.querySelector("#sync-url-hint")?.textContent).toContain("不是 R2/S3 存储端点");
  } finally {
    flushSync(() => root.unmount());
    container.remove();
  }
});

it("shows pending and blocked initialization counts using the existing sync action", async () => {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  vi.spyOn(desktop, "syncStatus").mockResolvedValue({ url: "https://sync.example.test/", deviceId: "local", instanceId: "instance", epoch: "epoch", paused: false });
  vi.spyOn(desktop, "syncDevices").mockResolvedValue({ currentDeviceId: "local", devices: [] });
  vi.mocked(desktop.syncActivity).mockResolvedValue({ hasLocalContent: true, initialized: false, pending: true, incoming: false,
    issues: 1, pendingCount: 3, rejectedCount: 1, phase: "idle", error: { code: "SYNC_INITIALIZATION_BLOCKED", message: "素材 image-1 缺失" }, lastExchangeAt: 1 });
  try {
    flushSync(() => root.render(<Theme><SyncSettings onSync={vi.fn()} onResolve={vi.fn()} onRebuild={vi.fn()} /></Theme>));
    await vi.waitFor(() => expect(container.textContent).toContain("待上传 3 项"));
    expect(container.textContent).toContain("需处理 1 项");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("image-1");
    expect([...container.querySelectorAll("button")].filter(button => button.textContent === "立即同步")).toHaveLength(1);
  } finally { flushSync(() => root.unmount()); container.remove(); }
});

it("does not replace a device name edited before the computer name arrives", async () => {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  let resolveName!: (name: string) => void;
  const suggested = new Promise<string>(resolve => { resolveName = resolve; });
  vi.spyOn(desktop, "syncStatus").mockResolvedValue(null);
  vi.spyOn(desktop, "syncDefaultDeviceName").mockReturnValue(suggested);
  try {
    flushSync(() => root.render(<Theme><SyncSettings onSync={vi.fn()} onResolve={vi.fn()} onRebuild={vi.fn()} /></Theme>));
    const input = await vi.waitFor(() => {
      const field = container.querySelector<HTMLInputElement>("#sync-name");
      expect(field).not.toBeNull();
      return field!;
    });
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "写作用电脑");
    flushSync(() => input.dispatchEvent(new Event("input", { bubbles: true })));
    resolveName("系统电脑名");
    await new Promise(requestAnimationFrame);
    expect(input.value).toBe("写作用电脑");
  } finally {
    flushSync(() => root.unmount());
    container.remove();
  }
});

it("copies saved connection information without rotating its key and keeps secrets out of the settings view", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const accessKey = "f".repeat(64);
  const recoveryKey = "e".repeat(64);
  vi.spyOn(desktop, "syncStatus").mockResolvedValue({
    url: "https://sync.example.test/", deviceId: "previous", instanceId: "instance", epoch: "epoch", paused: false,
  });
  vi.spyOn(desktop, "syncDevices").mockResolvedValue({
    currentDeviceId: "local",
    devices: [{ deviceId: "local", name: "工作电脑", createdAt: 0, revokedAt: null }],
  });
  vi.spyOn(desktop, "syncCreateAccessKey").mockResolvedValue(accessKey);
  vi.spyOn(desktop, "syncConnectionInfo").mockResolvedValue({ url: "https://sync.example.test/", accessKey });
  vi.spyOn(desktop, "syncCreateRecoveryKey").mockResolvedValue(recoveryKey);
  vi.spyOn(desktop, "syncConflicts").mockResolvedValue([]);
  const copy = vi.spyOn(desktop, "copyText").mockResolvedValue(undefined);
  let finishCopy!: () => void;
  copy.mockImplementationOnce(() => new Promise<void>(resolve => { finishCopy = resolve; }));
  try {
    flushSync(() => root.render(<Theme><SyncSettings onSync={vi.fn()} onResolve={vi.fn()} onRebuild={vi.fn()}
      automaticError="后台同步超时" /></Theme>));
    await vi.waitFor(() => expect(container.textContent).toContain("工作电脑"));
    expect(container.textContent).toContain("同步失败");
    expect(container.textContent).toContain("当前设备");
    const button = [...container.querySelectorAll("button")].find(item => item.textContent === "复制连接信息")!;
    const actions = button.closest(".settings-footer")!;
    flushSync(() => button.click());
    await vi.waitFor(() => expect(copy).toHaveBeenCalledWith(`服务地址：https://sync.example.test/\n连接密钥：${accessKey}`));
    expect(button.disabled).toBe(true);
    expect(button.querySelector(".rt-Spinner")).not.toBeNull();
    finishCopy();
    await vi.waitFor(() => expect(button.textContent).toBe("复制成功"));
    expect(actions.querySelector(':scope > [role="status"]')).toBeNull();
    expect(container.textContent).not.toContain("连接信息已复制");
    expect(actions.querySelector('[role="alert"]')?.getAttribute("data-error")).toBe("true");
    expect([...container.querySelectorAll(".sync-feedback")].every(item => actions.contains(item))).toBe(true);
    expect(desktop.syncCreateAccessKey).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("后台同步超时");
    expect(container.textContent).not.toContain(accessKey);
    await vi.waitFor(() => expect(button.disabled).toBe(false), { timeout: 2000 });
    copy.mockRejectedValueOnce(new Error("剪贴板写入失败"));
    flushSync(() => button.click());
    await vi.waitFor(() => expect(actions.querySelector('[role="alert"]')?.textContent).toBe("剪贴板写入失败"));
    expect(actions.querySelector(':scope > [role="status"]')).toBeNull();
    flushSync(() => container.querySelector<HTMLDetailsElement>(".sync-advanced")!.open = true);
    const recovery = container.querySelector<HTMLButtonElement>("#sync-recovery-key")!;
    flushSync(() => recovery.click());
    await vi.waitFor(() => expect(copy).toHaveBeenLastCalledWith(recoveryKey));
    await vi.waitFor(() => expect(recovery.textContent).toBe("复制成功"));
    expect(container.textContent).not.toContain("恢复密钥已复制");
    expect(container.textContent).not.toContain(recoveryKey);
  } finally {
    flushSync(() => root.unmount());
    container.remove();
  }
});

it("holds each sync button result for one second without extending the operation or leaving stale timers", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(desktop, "syncStatus").mockResolvedValue({
    url: "https://sync.example.test/", deviceId: "local", instanceId: "instance", epoch: "epoch", paused: false,
  });
  vi.spyOn(desktop, "syncDevices").mockResolvedValue({ currentDeviceId: "local", devices: [] });
  vi.spyOn(desktop, "syncConnectionInfo").mockResolvedValue({ url: "https://sync.example.test/", accessKey: "a".repeat(64) });
  vi.spyOn(desktop, "syncCreateRecoveryKey").mockResolvedValue("b".repeat(64));
  let finishCopy!: () => void;
  const copyText = vi.spyOn(desktop, "copyText").mockResolvedValue(undefined);
  copyText.mockImplementationOnce(() => new Promise<void>(resolve => { finishCopy = resolve; }));
  const busyChanged = vi.fn();
  const sync = vi.fn().mockResolvedValue(undefined);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    await act(async () => root.render(<Theme><SyncSettings onSync={sync} onResolve={vi.fn()}
      onRebuild={vi.fn()} onBusyChange={busyChanged} /></Theme>));
    const buttons = [...container.querySelectorAll("button")];
    const copy = buttons.find(button => button.textContent === "复制连接信息")!;
    const synchronize = buttons.find(button => button.textContent === "立即同步")!;
    await act(async () => copy.click());
    expect(copy.querySelector(".rt-Spinner")).not.toBeNull();
    expect(busyChanged).toHaveBeenLastCalledWith(true);
    await act(async () => finishCopy());
    expect(copy.textContent).toBe("复制成功");
    expect(copy.querySelector('[data-result="success"]')).not.toBeNull();
    expect(copy.disabled).toBe(true);
    expect(busyChanged).toHaveBeenLastCalledWith(false);
    await act(async () => { vi.advanceTimersByTime(999); });
    expect(copy.textContent).toBe("复制成功");
    await act(async () => { vi.advanceTimersByTime(1); });
    expect(copy.textContent).toBe("复制连接信息");

    copyText.mockRejectedValueOnce(new Error("剪贴板写入失败"));
    await act(async () => copy.click());
    expect(copy.textContent).toBe("复制失败");
    expect(copy.querySelector('[data-result="error"]')).not.toBeNull();
    await act(async () => { vi.advanceTimersByTime(500); });
    await act(async () => synchronize.click());
    expect(sync).toHaveBeenCalledOnce();
    expect(synchronize.textContent).toBe("检查完成");
    expect(synchronize.querySelector('[data-result="success"]')).not.toBeNull();
    expect(copy.textContent).toBe("复制失败");
    await act(async () => { vi.advanceTimersByTime(500); });
    expect(copy.textContent).toBe("复制连接信息");
    expect(synchronize.textContent).toBe("检查完成");
    await act(async () => { vi.advanceTimersByTime(500); });
    expect(synchronize.textContent).toBe("立即同步");

    await act(async () => copy.click());
    await act(async () => { vi.advanceTimersByTime(600); });
    const callsBeforeRepeatedClick = copyText.mock.calls.length;
    await act(async () => copy.click());
    expect(copyText).toHaveBeenCalledTimes(callsBeforeRepeatedClick);
    await act(async () => { vi.advanceTimersByTime(400); });
    expect(copy.textContent).toBe("复制连接信息");
    await act(async () => { vi.advanceTimersByTime(600); });
    expect(copy.textContent).toBe("复制连接信息");

    const recovery = container.querySelector<HTMLButtonElement>("#sync-recovery-key")!;
    await act(async () => { container.querySelector<HTMLDetailsElement>(".sync-advanced")!.open = true; recovery.click(); });
    expect(recovery.textContent).toBe("复制成功");
    expect(recovery.querySelector('[data-result="success"]')).not.toBeNull();
    expect(copyText).toHaveBeenLastCalledWith("b".repeat(64));
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.advanceTimersByTime(0);
    const timers = vi.getTimerCount();
    vi.useRealTimers();
    expect(timers).toBe(0);
  }
});

it("retries unified connection and applies a first merge once without using its archive as a scheduling signal", async () => {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const url = "https://sync.example.test";
  const setupSecret = "a".repeat(64);
  const accessCode = "b".repeat(64);
  const synchronize = vi.fn().mockResolvedValueOnce("sync-recovery/workspace-merge.zip").mockResolvedValueOnce(undefined);
  vi.spyOn(desktop, "syncStatus").mockResolvedValue(null);
  vi.spyOn(desktop, "syncDefaultDeviceName").mockResolvedValue("新电脑");
  vi.spyOn(desktop, "syncConflicts").mockResolvedValue([]);
  vi.spyOn(desktop, "syncDevices").mockResolvedValue({ currentDeviceId: "new", devices: [] });
  const connect = vi.spyOn(desktop, "syncConnect")
    .mockRejectedValueOnce({ code: "SYNC_CODE", message: "连接密钥无效" })
    .mockResolvedValueOnce({ url, deviceId: "new", instanceId: "instance", epoch: "epoch", paused: false });
  try {
    flushSync(() => root.render(<Theme><SyncSettings onSync={synchronize} onResolve={vi.fn()} onRebuild={vi.fn()} /></Theme>));
    await vi.waitFor(() => expect(container.querySelector<HTMLInputElement>("#sync-name")?.value).toBe("新电脑"));
    const form = container.querySelector("form")!;

    const fill = (id: string, value: string) => {
      const input = form.querySelector(`#${id}`)!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      flushSync(() => input.dispatchEvent(new Event("input", { bubbles: true })));
    };
    const submit = () => flushSync(() => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    fill("sync-url", url);
    fill("sync-code", setupSecret);
    submit();
    await vi.waitFor(() => expect(form.querySelector(".sync-connect-footer [role=alert]")?.textContent).toContain("连接密钥无效"));
    expect(form.querySelector("#sync-method")).toBeNull();
    expect(form.querySelector("#sync-code-hint")?.textContent).toContain("连接密钥");
    expect(form.querySelector<HTMLInputElement>("#sync-code")?.value).toBe(setupSecret);
    expect(form.querySelector<HTMLInputElement>("#sync-url")?.value).toBe(url);

    await vi.waitFor(() => expect(form.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(false), { timeout: 1600 });
    fill("sync-code", accessCode);
    submit();
    await vi.waitFor(() => expect(container.querySelector(".sync-connect-footer")).toBeNull());
    expect(container.querySelector(".sync-action-feedback [role=status]")).toBeNull();
    await vi.waitFor(() => expect(container.textContent).toContain("打开恢复副本位置"));
    expect(synchronize).toHaveBeenCalledTimes(1);
    expect(connect).toHaveBeenNthCalledWith(1, url, "新电脑", setupSecret);
    expect(connect).toHaveBeenNthCalledWith(2, url, "新电脑", accessCode);
  } finally {
    flushSync(() => root.unmount());
    container.remove();
  }
});

it("offers reconnecting against the saved instance when its device credential was revoked", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  vi.spyOn(desktop, "syncStatus").mockResolvedValue({
    url: "https://sync.example.test/", deviceId: "revoked", instanceId: "instance", epoch: "epoch", paused: false,
  });
  vi.spyOn(desktop, "syncDevices").mockRejectedValue({ code: "SYNC_CREDENTIAL", message: "同步设备凭据已失效" });
  vi.spyOn(desktop, "syncConflicts").mockResolvedValue([]);
  try {
    flushSync(() => root.render(<Theme><SyncSettings onSync={vi.fn()} onResolve={vi.fn()} onRebuild={vi.fn()} /></Theme>));
    await vi.waitFor(() => expect(container.textContent).toContain("需要重新连接"));
    expect(container.querySelector<HTMLInputElement>("#sync-bound-url")?.readOnly).toBe(false);
    expect(container.querySelector('label[for="sync-code"]')?.textContent).toBe("连接密钥");
    expect(container.querySelector("#sync-code")?.getAttribute("aria-describedby")).toBe("sync-code-hint");
    expect(container.querySelector("#sync-code-hint")?.textContent).toContain("连接密钥");
    expect([...container.querySelectorAll("button")].some(button => button.textContent === "生成并复制接入密钥")).toBe(false);
  } finally {
    flushSync(() => root.unmount());
    container.remove();
  }
});

it.each(["local", "cloud", "copy"] as const)("shows and resolves directory-only differences with %s", async choice => {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  let finish!: () => void;
  const resolve = vi.fn(() => new Promise<void>(done => { finish = done; }));
  vi.spyOn(desktop, "syncStatus").mockResolvedValue({ url: "https://sync.example.test/", deviceId: "local", instanceId: "instance", epoch: "epoch", paused: false });
  vi.spyOn(desktop, "syncDevices").mockResolvedValue({ currentDeviceId: "local", devices: [] });
  vi.mocked(desktop.syncConflicts).mockResolvedValueOnce([{
    entityType: "entry", entityId: "draft", reason: "目录归属不同，请选择要保留的目录",
    local: { title: "同一文稿", contentMd: "相同正文" }, remote: { title: "同一文稿", contentMd: "相同正文" },
    remoteDeleted: false, resolvable: true, canKeepLocal: false, remoteRevision: 3, localGeneration: 8,
    directoryDifference: { localPath: "本地目录（本机） / 子目录", remotePath: "云端目录 / 子目录", onlyDifference: true },
  }]).mockResolvedValue([]);
  try {
    flushSync(() => root.render(<Theme><SyncSettings onSync={vi.fn()} onResolve={resolve} onRebuild={vi.fn()} /></Theme>));
    await vi.waitFor(() => expect(container.querySelector(".sync-conflict > summary")?.textContent).toBe("选择目录归属"));
    expect([...container.querySelectorAll(".sync-conflict-directories dd")].map(item => item.textContent))
      .toEqual(["本地目录（本机） / 子目录", "云端目录 / 子目录"]);
    expect(container.querySelector(".sync-conflict-versions")).toBeNull();
    const label = { local: "保留本地目录", cloud: "采用云端目录", copy: "另存本地稿" }[choice];
    const button = [...container.querySelectorAll("button")].find(item => item.textContent === label)!;
    flushSync(() => button.click());
    expect(resolve).toHaveBeenCalledExactlyOnceWith("entry", "draft", choice, 3, 8);
    expect(button.disabled).toBe(true);
    flushSync(() => button.click());
    expect(resolve).toHaveBeenCalledOnce();
    finish();
    await vi.waitFor(() => expect(container.querySelector(".sync-conflict")).toBeNull());
    expect(container.querySelector(".sync-action-feedback [role=status]")).toBeNull();
  } finally { flushSync(() => root.unmount()); container.remove(); }
});

it("shows both directory paths and body versions when both differ", async () => {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  vi.spyOn(desktop, "syncStatus").mockResolvedValue({ url: "https://sync.example.test/", deviceId: "local", instanceId: "instance", epoch: "epoch", paused: false });
  vi.spyOn(desktop, "syncDevices").mockResolvedValue({ currentDeviceId: "local", devices: [] });
  vi.mocked(desktop.syncConflicts).mockResolvedValue([{
    entityType: "entry", entityId: "draft", reason: "首次合并发现两个版本，请选择要保留的内容",
    local: { title: "文稿", contentMd: "本地正文" }, remote: { title: "文稿", contentMd: "云端正文" },
    remoteDeleted: false, resolvable: true, canKeepLocal: false, remoteRevision: 4, localGeneration: 9,
    directoryDifference: { localPath: "本地目录", remotePath: "未分类", onlyDifference: false },
  }]);
  try {
    flushSync(() => root.render(<Theme><SyncSettings onSync={vi.fn()} onResolve={vi.fn()} onRebuild={vi.fn()} /></Theme>));
    await vi.waitFor(() => expect(container.querySelector(".sync-conflict > summary")?.textContent).toBe("查看冲突内容"));
    expect([...container.querySelectorAll(".sync-conflict-directories dd")].map(item => item.textContent)).toEqual(["本地目录", "未分类"]);
    expect(container.querySelector<HTMLTextAreaElement>('[aria-label="本地稿"]')?.value).toBe("本地正文");
    expect(container.querySelector<HTMLTextAreaElement>('[aria-label="云端稿"]')?.value).toBe("云端正文");
    expect([...container.querySelectorAll("button")].some(button => button.textContent === "保留本地稿")).toBe(true);
  } finally { flushSync(() => root.unmount()); container.remove(); }
});

it.each(["local", "cloud", "copy"] as const)("resolves a canvas edit with %s using the displayed versions", async choice => {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const resolve = vi.fn().mockResolvedValue(undefined);
  vi.spyOn(desktop, "syncStatus").mockResolvedValue({
    url: "https://sync.example.test/", deviceId: "local", instanceId: "instance", epoch: "epoch", paused: false,
  });
  vi.spyOn(desktop, "syncDevices").mockResolvedValue({ currentDeviceId: "local", devices: [] });
  vi.spyOn(desktop, "syncConflicts").mockResolvedValueOnce([{
    entityType: "collection_node", entityId: "note", reason: "两端修改了同一张卡片",
    local: { kind: "text", contentMd: "本地", x: 10, y: 20, width: 300, height: 200 },
    remote: { kind: "text", contentMd: "云端", x: 30, y: 40, width: 400, height: 200 },
    remoteDeleted: false, resolvable: true, canKeepLocal: true, remoteRevision: 3, localGeneration: 8,
  }]).mockResolvedValue([]);
  try {
    flushSync(() => root.render(<Theme><SyncSettings onSync={vi.fn()} onResolve={resolve} onRebuild={vi.fn()} /></Theme>));
    const keep = await vi.waitFor(() => {
      const label = { local: "保留本地版本", cloud: "采用云端版本", copy: "另存副本" }[choice];
      const button = [...container.querySelectorAll("button")].find(item => item.textContent === label);
      expect(button).toBeDefined();
      return button!;
    });
    expect(container.querySelector<HTMLTextAreaElement>('[aria-label="本地版本"]')?.value).toContain("本地");
    expect(container.querySelector<HTMLTextAreaElement>('[aria-label="云端版本"]')?.value).toContain("位置：30, 40");
    expect(container.textContent).toContain("完整复制本地白板");
    flushSync(() => keep.click());
    await vi.waitFor(() => expect(resolve).toHaveBeenCalledExactlyOnceWith("collection_node", "note", choice, 3, 8));
    await vi.waitFor(() => expect(container.querySelector(".sync-conflict")).toBeNull());
    expect(container.querySelector(".sync-action-feedback [role=status]")).toBeNull();
  } finally {
    flushSync(() => root.unmount());
    container.remove();
  }
});

it.each(["collection", "collection_edge"] as const)("shows both %s versions and offers all choices", async entityType => {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  vi.spyOn(desktop, "syncStatus").mockResolvedValue({ url: "https://sync.example.test/", deviceId: "device", instanceId: "i", epoch: "e", paused: false });
  vi.spyOn(desktop, "syncDevices").mockResolvedValue({ currentDeviceId: "device", devices: [] });
  vi.mocked(desktop.syncConflicts).mockResolvedValue([{
    entityType, entityId: "item", reason: "版本不同", local: { title: "本地白板", description: "本地说明", label: "本地连线", sourceNodeId: "a", targetNodeId: "b" },
    remote: { title: "云端白板", description: "云端说明", label: "云端连线", sourceNodeId: "b", targetNodeId: "c" },
    contentNames: { a: "选题笔记", b: "参考文章", c: "发布计划" },
    remoteDeleted: false, resolvable: true, canKeepLocal: true, remoteRevision: 2, localGeneration: 1,
  }]);
  try {
    flushSync(() => root.render(<Theme><SyncSettings onSync={vi.fn()} onResolve={vi.fn()} onRebuild={vi.fn()} /></Theme>));
    await vi.waitFor(() => expect(container.querySelector('[aria-label="云端版本"]')).not.toBeNull());
    const local = container.querySelector<HTMLTextAreaElement>('[aria-label="本地版本"]')!;
    const remote = container.querySelector<HTMLTextAreaElement>('[aria-label="云端版本"]')!;
    expect(local.value).toContain(entityType === "collection" ? "本地说明" : "本地连线");
    expect(remote.value).toContain(entityType === "collection" ? "云端说明" : "终点：发布计划");
    if (entityType === "collection_edge") {
      expect(local.value).toContain("起点：选题笔记");
      expect(container.querySelector(".sync-conflict-technical")?.textContent).toContain('"sourceNodeId": "a"');
    }
    expect(local.readOnly && remote.readOnly).toBe(true);
    for (const text of ["保留本地版本", "采用云端版本", "另存副本"]) {
      expect([...container.querySelectorAll("button")].find(button => button.textContent === text)?.disabled).toBe(false);
    }
  } finally { flushSync(() => root.unmount()); container.remove(); }
});

it.each([true, false])("explains deleted canvas versions (cloud deleted: %s)", async remoteDeleted => {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  vi.spyOn(desktop, "syncStatus").mockResolvedValue({ url: "https://sync.example.test/", deviceId: "device", instanceId: "i", epoch: "e", paused: false });
  vi.spyOn(desktop, "syncDevices").mockResolvedValue({ currentDeviceId: "device", devices: [] });
  vi.mocked(desktop.syncConflicts).mockResolvedValue([{
    entityType: "collection", entityId: "topic", reason: "修改与删除冲突", local: remoteDeleted ? { title: "本地白板", description: "说明" } : null,
    remote: remoteDeleted ? {} : { title: "云端白板", description: "说明" }, remoteDeleted,
    resolvable: true, canKeepLocal: !remoteDeleted, remoteRevision: 2, localGeneration: 1,
  }]);
  try {
    flushSync(() => root.render(<Theme><SyncSettings onSync={vi.fn()} onResolve={vi.fn()} onRebuild={vi.fn()} /></Theme>));
    await vi.waitFor(() => expect(container.querySelector('[aria-label="云端版本"]')).not.toBeNull());
    expect(container.querySelector<HTMLTextAreaElement>(`[aria-label="${remoteDeleted ? "云端" : "本地"}版本"]`)?.value).toBe("此项已删除");
    const button = (text: string) => [...container.querySelectorAll("button")].find(item => item.textContent === text)!;
    expect(button("采用云端版本").disabled).toBe(false);
    expect(button("保留本地版本").disabled).toBe(remoteDeleted);
    expect(button("另存副本").disabled).toBe(!remoteDeleted);
  } finally { flushSync(() => root.unmount()); container.remove(); }
});

it("refreshes a visible settings page after native authentication failure and keeps blocked work out of the synced state", async () => {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  let changed!: () => void;
  vi.mocked(desktop.onSyncStatusChanged).mockImplementation(async callback => { changed = callback; return () => {}; });
  vi.spyOn(desktop, "syncStatus").mockResolvedValue({
    url: "https://sync.example.test/", deviceId: "local", instanceId: "instance", epoch: "epoch", paused: false,
  });
  vi.spyOn(desktop, "syncDevices").mockResolvedValue({ currentDeviceId: "local", devices: [] });
  vi.spyOn(desktop, "syncDefaultDeviceName").mockResolvedValue("本机");
  const state = { hasLocalContent: true, initialized: true, pending: false, incoming: false, issues: 1, phase: "idle" as const, error: null, lastExchangeAt: 1 };
  vi.mocked(desktop.syncActivity).mockResolvedValue(state);
  try {
    flushSync(() => root.render(<Theme><SyncSettings onSync={vi.fn()} onResolve={vi.fn()} onRebuild={vi.fn()} /></Theme>));
    await vi.waitFor(() => expect(container.textContent).toContain("有内容需要处理"));
    expect(container.textContent).not.toContain("已同步");
    vi.mocked(desktop.syncActivity).mockResolvedValue({ ...state, error: { code: "SYNC_CREDENTIAL", message: "同步设备已撤销" } });
    flushSync(changed);
    await vi.waitFor(() => expect(container.textContent).toContain("需要重新连接"));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("同步设备已撤销");
    expect(container.querySelector("#sync-code")).not.toBeNull();
  } finally {
    flushSync(() => root.unmount());
    container.remove();
  }
});

it("refreshes local status when a hidden settings page becomes visible again", async () => {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  vi.spyOn(desktop, "syncStatus").mockResolvedValue({
    url: "https://sync.example.test/", deviceId: "local", instanceId: "instance", epoch: "epoch", paused: false,
  });
  vi.spyOn(desktop, "syncDevices").mockResolvedValue({ currentDeviceId: "local", devices: [] });
  try {
    flushSync(() => root.render(<Theme><SyncSettings onSync={vi.fn()} onResolve={vi.fn()} onRebuild={vi.fn()} /></Theme>));
    await vi.waitFor(() => expect(container.textContent).toContain("等待检查"));
    vi.mocked(desktop.syncActivity).mockResolvedValue({ hasLocalContent: true, initialized: true, pending: false, incoming: true, issues: 0, phase: "idle", error: null, lastExchangeAt: 1 });
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.waitFor(() => expect(container.textContent).toContain("已下载，准备应用"));
  } finally {
    flushSync(() => root.unmount());
    container.remove();
  }
});

it("shows live sync progress and reports completion only inside the button", async () => {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  let changed!: () => void;
  vi.mocked(desktop.onSyncStatusChanged).mockImplementation(async callback => { changed = callback; return () => {}; });
  vi.spyOn(desktop, "syncStatus").mockResolvedValue({
    url: "https://sync.example.test", deviceId: "local", instanceId: "instance", epoch: "epoch", paused: false,
  });
  vi.spyOn(desktop, "syncDevices").mockResolvedValue({ currentDeviceId: "local", devices: [] });
  const state = { hasLocalContent: true, initialized: true, pending: false, incoming: false, issues: 0,
    phase: "idle" as const, error: null, lastExchangeAt: 1 };
  vi.mocked(desktop.syncActivity).mockResolvedValue(state);
  let finish!: (archive: string) => void;
  try {
    flushSync(() => root.render(<Theme><SyncSettings onSync={() => new Promise(resolve => { finish = resolve; })}
      onResolve={vi.fn()} onRebuild={vi.fn()} /></Theme>));
    await vi.waitFor(() => expect(container.textContent).toContain("已同步"));
    const sync = [...container.querySelectorAll("button")].find(button => button.textContent === "立即同步")!;
    flushSync(() => sync.click());
    for (const phase of ["connecting", "downloading", "merging"] as const) {
      vi.mocked(desktop.syncActivity).mockResolvedValue({ ...state, phase });
      flushSync(changed);
      await vi.waitFor(() => expect(container.querySelector('.sync-state[data-tone="busy"]')).not.toBeNull());
    }
    vi.mocked(desktop.syncActivity).mockResolvedValue(state);
    finish("C:/recovery.zip");
    await vi.waitFor(() => expect(sync.textContent).toBe("检查完成"));
    expect(container.querySelector(".sync-feedback")).toBeNull();
    expect(container.textContent).not.toContain("已合并本地与云端内容");
    expect(container.textContent).toContain("打开恢复副本位置");
    expect(container.querySelector(".sync-advanced > summary svg")).not.toBeNull();
  } finally {
    flushSync(() => root.unmount());
    container.remove();
  }
});

it.each([
  { hasLocalContent: true, initialized: false, bound: false, visible: true },
  { hasLocalContent: false, initialized: false, bound: false, visible: false },
  { hasLocalContent: true, initialized: false, bound: true, visible: true },
  { hasLocalContent: true, initialized: true, bound: true, visible: false },
])("shows the accessible merge notice only for first nonempty connection: %j", async state => {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  vi.spyOn(desktop, "syncStatus").mockResolvedValue(state.bound ? {
    url: "https://sync.example.test/", deviceId: "local", instanceId: "instance", epoch: "epoch", paused: false,
  } : null);
  vi.spyOn(desktop, "syncDefaultDeviceName").mockResolvedValue("本机");
  vi.mocked(desktop.syncActivity).mockResolvedValue({ hasLocalContent: state.hasLocalContent, initialized: state.initialized,
    pending: false, incoming: false, issues: 0, phase: "idle", lastExchangeAt: null,
    error: state.bound ? { code: "SYNC_CREDENTIAL", message: "设备凭据已失效" } : null });
  try {
    flushSync(() => root.render(<Theme><SyncSettings onSync={vi.fn()} onResolve={vi.fn()} onRebuild={vi.fn()} /></Theme>));
    await vi.waitFor(() => expect(container.querySelector("#sync-name")).not.toBeNull());
    const notice = container.querySelector("#sync-merge-hint");
    const form = container.querySelector("#sync-name")!.closest("form")!;
    const connect = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(Boolean(notice)).toBe(state.visible);
    if (state.visible) {
      expect(notice!.textContent).toBe("连接后将合并本地与云端内容；同一内容存在不同修改时，会保留双方版本供你处理。");
      expect(connect.getAttribute("aria-describedby")).toBe(notice!.id);
      expect(notice!.classList.contains("setting-hint")).toBe(true);
      expect(notice!.closest(".sync-feedback")).toBeNull();
      expect(notice!.getAttribute("role")).toBeNull();
    } else expect(connect.hasAttribute("aria-describedby")).toBe(false);
    expect(connect.textContent).toBe("连接");
    expect(form.querySelectorAll('button[type="submit"]')).toHaveLength(1);
    if (state.bound) expect(form.querySelector('[role="alert"]')?.textContent).toContain("设备凭据已失效");
  } finally {
    flushSync(() => root.unmount());
    container.remove();
  }
});

it("associates visible help and warnings with the settings controls they describe", () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  flushSync(() => root.render(<Theme>
    <McpSettings status={{ config: { enabled: false, port: 8787, permission: "read" }, running: false, error: null }}
      loadError="" onStatus={() => {}} />
    <S3Fields scope="backup" initial={null} hasKey={false} />
    <MigrationPanel busy={false} working={null} feedback={null} prepared
      onTransfer={async () => undefined} onConfirmRestore={() => {}} onDiscardRestore={() => {}} />
  </Theme>));
  try {
    const help = (control: Element) => {
      const id = control.getAttribute("aria-describedby");
      expect(id).toBeTruthy();
      return document.getElementById(id!)!;
    };
    expect(help(container.querySelector("#backup-endpoint")!).textContent).toBe("用于连接存储服务的 API 地址。");
    const permission = help(container.querySelector("#mcp-permission")!);
    expect(permission.textContent).toContain("只读权限允许客户端查阅工作区内容");
    expect(permission.querySelector(".setting-warning")?.textContent).toContain("客户端可以通过 MCP 修改工作区内容");
    const reset = [...container.querySelectorAll("button")].find(button => button.textContent === "重置令牌")!;
    const restore = container.querySelector("#migration-restore-trigger")!;
    expect(help(reset).querySelector(".setting-warning")?.textContent).toContain("旧令牌的客户端");
    expect(help(restore).querySelector(".setting-warning")?.textContent).toContain("替换当前工作区的数据");
    expect(help(reset).id).not.toBe(help(restore).id);
  } finally {
    flushSync(() => root.unmount());
    container.remove();
  }
});

it("filters settings by field names and retains entered values while switching categories", () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const buttons = () => [...document.querySelectorAll<HTMLButtonElement>(".settings-nav-item")];
  const change = (input: HTMLInputElement, value: string) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    flushSync(() => input.dispatchEvent(new Event("input", { bubbles: true })));
  };
  flushSync(() => root.render(<SettingsDialog initialPage="model" onClose={() => {}}
    renderPage={page => page === "model" ? <input aria-label="模型输入" /> : null} />));
  try {
    const draft = document.querySelector<HTMLInputElement>('input[aria-label="模型输入"]')!;
    change(draft, "未保存的接口配置");
    const search = document.querySelector<HTMLInputElement>('input[aria-label="搜索设置"]')!;
    change(search, "每页笔记数");
    expect(buttons().map(button => button.textContent)).toEqual(["通用"]);
    change(search, "访问密钥 ID");
    expect(buttons().map(button => button.textContent)).toEqual(["S3 图床", "数据库备份"]);
    change(search, "令牌权限");
    expect(buttons().map(button => button.textContent)).toEqual(["MCP 服务"]);
    flushSync(() => search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(buttons()[0].getAttribute("aria-current")).toBe("location");
    expect(document.activeElement?.id).toBe("settings-mcp");
    expect(draft.closest("section")?.hidden).toBe(true);
    change(search, "");
    flushSync(() => buttons().find(button => button.textContent === "AI 代理")!.click());
    expect(draft.closest("section")?.hidden).toBe(false);
    expect(draft.value).toBe("未保存的接口配置");
  } finally {
    flushSync(() => root.unmount());
    container.remove();
  }
});

it("opens one settings category at a time, loads on selection and retains each category's scroll position", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const active = () => document.querySelector('.settings-nav-item[aria-current="location"]')?.textContent;
  const renderPage = vi.fn((page: string) => <span>{page}</span>);
  flushSync(() => root.render(<SettingsDialog initialPage="model" renderPage={renderPage} onClose={() => {}} />));
  try {
    const viewport = document.querySelector<HTMLElement>(".settings-pages")!;
    expect(viewport.scrollTop).toBe(0);
    expect(active()).toBe("AI 代理");
    expect(document.activeElement?.id).toBe("settings-model");
    expect(renderPage).not.toHaveBeenCalledWith("backups");
    expect(renderPage).not.toHaveBeenCalledWith("sync");
    viewport.scrollTop = 310;

    const backupAnchor = document.querySelector<HTMLButtonElement>('[aria-controls="settings-section-backups"]')!;
    flushSync(() => backupAnchor.click());
    expect(viewport.scrollTop).toBe(0);
    expect(active()).toBe("数据库备份");
    expect(document.activeElement?.id).toBe("settings-backups");
    expect(renderPage).toHaveBeenCalledWith("backups");
    expect(document.getElementById("settings-section-model")!.hidden).toBe(true);
    viewport.scrollTop = 120;
    viewport.dispatchEvent(new Event("scroll"));
    expect(active()).toBe("数据库备份");
    flushSync(() => document.querySelector<HTMLButtonElement>('[aria-controls="settings-section-model"]')!.click());
    expect(viewport.scrollTop).toBe(310);
    expect(active()).toBe("AI 代理");
    flushSync(() => backupAnchor.click());
    expect(viewport.scrollTop).toBe(120);
    expect([...document.querySelectorAll<HTMLElement>(".settings-page")].filter(section => !section.hidden).map(section => section.id))
      .toEqual(["settings-section-backups"]);
  } finally {
    flushSync(() => root.unmount());
    container.remove();
  }
});

it("keeps settings open on backdrop clicks and allows explicit dismissal", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const close = vi.fn();
  flushSync(() => root.render(<SettingsDialog initialPage="appearance" onClose={close} renderPage={() => null} />));
  try {
    // Radix installs its document pointer listener on the next tick.
    await new Promise(resolve => setTimeout(resolve, 0));
    const backdrop = document.querySelector(".rt-DialogOverlay")!;
    backdrop.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" }));
    backdrop.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(close).not.toHaveBeenCalled();

    flushSync(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
    expect(document.querySelector('[aria-label="关闭设置"]')).toBeNull();
    flushSync(() => root.render(<SettingsDialog key="reopened" initialPage="appearance" onClose={close} renderPage={() => null} />));
    flushSync(() => document.querySelector<HTMLButtonElement>('[aria-label="关闭设置"]')!.click());
    await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(2));
  } finally {
    flushSync(() => root.unmount());
    container.remove();
  }
});

it.each(["local", "custom"] as const)("removes a saved %s model with one click", async kind => {
  const initial: AiSettings = {
    preferences: { enabled: true, defaultTarget: { kind: "model", id: "saved-model" } },
    agents: [],
    models: [{ id: "saved-model", kind, name: "试用模型", endpoint: "http://localhost:11434/v1/chat/completions",
      model: "llama3.2", timeoutSeconds: 60 }],
  };
  vi.spyOn(desktop, "aiAgentVersions").mockResolvedValue([]);
  const deleteModel = vi.spyOn(desktop, "deleteAiModel").mockResolvedValue({
    ...initial, preferences: { ...initial.preferences, defaultTarget: null }, models: [],
  });
  function Harness() {
    const [settings, setSettings] = useState(initial);
    return <Theme><ModelSettings settings={settings} loadError="" onSave={async save => setSettings(await save())} /></Theme>;
  }
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  flushSync(() => root.render(<Harness />));
  try {
    const tab = container.querySelector(`[role="tab"][aria-controls$="-content-${kind}"]`)!;
    flushSync(() => tab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })));
    const remove = container.querySelector<HTMLButtonElement>('[data-state="active"] button[aria-label="移除 试用模型"]')!;
    flushSync(() => remove.click());
    expect(deleteModel).toHaveBeenCalledOnce();
    expect(deleteModel).toHaveBeenCalledWith("saved-model");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await vi.waitFor(() => {
      expect(container.querySelector('[aria-label="移除 试用模型"]')).toBeNull();
      expect(container.querySelector("#ai-default")?.textContent).toBe("未选择");
    });
  } finally {
    flushSync(() => root.unmount());
    container.remove();
  }
});


it("records shortcuts through the inline input and preserves bindings on cancellation", async () => {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const changed = vi.fn();
  function Setting() {
    const [value, setValue] = useState<import("./view-shortcut").ViewShortcut>("none");
    return <ViewShortcutSetting value={value} hintId="shortcut-hint" onChange={value => { setValue(value); changed(value); }} />;
  }
  try {
    flushSync(() => root.render(<Theme><Setting /></Theme>));
    const trigger = () => container.querySelector<HTMLButtonElement>("button#view-shortcuts")!;
    const clear = () => container.querySelector<HTMLButtonElement>('button[aria-label="删除切换编辑视图快捷键"]')!;
    const press = (init: KeyboardEventInit) => flushSync(() => container.querySelector<HTMLInputElement>("input#view-shortcuts")!
      .dispatchEvent(new KeyboardEvent("keydown", { ...init, bubbles: true, cancelable: true })));
    expect(trigger().textContent).toBe("点击设置");
    expect(trigger().querySelector(".shortcut-empty-icon svg")).not.toBeNull();
    expect(clear().disabled).toBe(true);
    flushSync(() => trigger().click());
    const input = container.querySelector<HTMLInputElement>('input[placeholder="按下快捷键"]')!;
    expect(input).not.toBeNull();
    expect(input.readOnly).toBe(true);
    expect(document.activeElement).toBe(input);
    expect(container.querySelector('[aria-label="取消快捷键设置"]')?.textContent).toBe("ESC 取消");
    press({ key: "Control", code: "ControlLeft", ctrlKey: true });
    expect(changed).not.toHaveBeenCalled();
    for (const binding of [
      { key: "s", code: "KeyS" }, { key: "e", code: "KeyE" }, { key: "[", code: "BracketLeft" },
      { key: "1", code: "Digit1", altKey: true }, { key: "c", code: "KeyC", altKey: true }, { key: "x", code: "KeyX", altKey: true },
    ]) {
      press({ ...binding, ctrlKey: true });
      expect(container.querySelector('[role="alert"]')?.textContent).toContain("已被其他操作占用");
      expect(changed).not.toHaveBeenCalled();
    }
    press({ key: "j", ctrlKey: true, altKey: true });
    expect(changed).toHaveBeenCalledExactlyOnceWith({ code: "KeyJ", ctrlKey: true, altKey: true, metaKey: false, shiftKey: false });
    expect(trigger().querySelector("kbd")?.textContent).toBe("Ctrl+Alt+J");
    expect(trigger().dataset.configured).toBe("true");
    expect(clear().disabled).toBe(false);
    await vi.waitFor(() => expect(document.activeElement).toBe(trigger()));

    flushSync(() => trigger().click());
    flushSync(() => container.querySelector<HTMLButtonElement>('[aria-label="取消快捷键设置"]')!.click());
    expect(trigger().textContent).toBe("Ctrl+Alt+J");
    expect(changed).toHaveBeenCalledOnce();
    flushSync(() => trigger().click());
    press({ key: "e", code: "KeyE", ctrlKey: true });
    press({ key: "Escape", code: "Escape" });
    expect(trigger().textContent).toBe("Ctrl+Alt+J");
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(changed).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(document.activeElement).toBe(trigger()));

    flushSync(() => trigger().click());
    flushSync(() => clear().click());
    expect(changed).toHaveBeenLastCalledWith("none");
    expect(trigger().textContent).toBe("点击设置");
    expect(container.querySelector("input#view-shortcuts")).toBeNull();
    expect(clear().disabled).toBe(true);
  } finally { flushSync(() => root.unmount()); container.remove(); }
});

it.each(["input", "cancel"])("cancels shortcut recording with Escape from %s without closing settings", async focus => {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const closed = vi.fn();
  const changed = vi.fn();
  try {
    flushSync(() => root.render(<Theme><SettingsDialog initialPage="shortcuts" onClose={closed}
      renderPage={page => page === "shortcuts" ? <ViewShortcutSetting value="shift-m" hintId="shortcut-hint" onChange={changed} /> : null} /></Theme>));
    const dialog = document.querySelector('[role="dialog"]')!;
    flushSync(() => dialog.querySelector<HTMLButtonElement>("button#view-shortcuts")!.click());
    const target = focus === "input" ? dialog.querySelector<HTMLInputElement>("input#view-shortcuts")!
      : dialog.querySelector<HTMLButtonElement>('[aria-label="取消快捷键设置"]')!;
    target.focus();
    flushSync(() => target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true })));
    expect(closed).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
    expect(dialog.querySelector("button#view-shortcuts")?.textContent).toBe("Ctrl+Shift+M");
    await vi.waitFor(() => expect(document.activeElement).toBe(dialog.querySelector("button#view-shortcuts")));
  } finally { flushSync(() => root.unmount()); container.remove(); }
});


it("keeps only core connected actions visible and refreshes devices without a refresh button", async () => {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  let notify!: () => void;
  let exchangeAt = 1;
  let names = ["当前电脑"];
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  vi.mocked(desktop.onSyncStatusChanged).mockImplementation(async callback => { notify = callback; return () => {}; });
  vi.spyOn(desktop, "syncStatus").mockResolvedValue({ url: "https://sync.example.test/", deviceId: "local", instanceId: "instance", epoch: "epoch", paused: false });
  vi.mocked(desktop.syncActivity).mockImplementation(async () => ({ hasLocalContent: true, initialized: true, pending: false, incoming: false,
    issues: 0, phase: "idle", error: null, lastExchangeAt: exchangeAt }));
  const devices = vi.spyOn(desktop, "syncDevices").mockImplementation(async () => ({ currentDeviceId: "local",
    devices: names.map((name, index) => ({ name, deviceId: index ? `peer-${index}` : "local", createdAt: 0, revokedAt: null })),
  }));
  vi.spyOn(desktop, "syncConflicts").mockResolvedValue([]);
  const sync = vi.fn(async () => { exchangeAt += 1; names.push("同步后加入的电脑"); return undefined; });
  try {
    flushSync(() => root.render(<Theme><SyncSettings onSync={sync} onResolve={vi.fn()} onRebuild={vi.fn()} /></Theme>));
    await vi.waitFor(() => expect(container.textContent).toContain("当前电脑"));
    const advanced = container.querySelector<HTMLDetailsElement>(".sync-advanced")!;
    expect(advanced.open).toBe(false);
    const primary = [...container.querySelectorAll<HTMLButtonElement>("button")].filter(button => !advanced.contains(button));
    expect(primary.map(button => button.textContent)).toEqual(["保存", "复制连接信息", "立即同步"]);
    expect(container.textContent).not.toContain("刷新设备");
    expect(container.textContent).not.toContain("输入连接密钥");
    expect([...advanced.querySelectorAll("button")].map(button => button.textContent)).toContain("更换并复制密钥");
    expect(advanced.querySelector("#sync-recovery-key")).not.toBeNull();

    flushSync(() => primary.find(button => button.textContent === "立即同步")!.click());
    await vi.waitFor(() => expect(sync).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(advanced.textContent).toContain("同步后加入的电脑"));
    names.push("后台同步加入的电脑");
    exchangeAt += 1;
    flushSync(notify);
    await vi.waitFor(() => expect(advanced.textContent).toContain("后台同步加入的电脑"));
    const afterExchange = devices.mock.calls.length;
    flushSync(notify);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(devices).toHaveBeenCalledTimes(afterExchange);
    names.push("切回窗口后加入的电脑");
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(advanced.textContent).toContain("切回窗口后加入的电脑"));
  } finally { flushSync(() => root.unmount()); container.remove(); }
});


it("copies private MCP configuration for the selected client and reports successful reads", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  HTMLElement.prototype.scrollIntoView = vi.fn();
  const copy = vi.spyOn(desktop, "copyText").mockResolvedValue(undefined);
  const copyConfig = vi.spyOn(desktop, "copyMcpConfig").mockResolvedValue(undefined);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const config = { enabled: false, port: 18711, permission: "read" as const };
  const render = (running: boolean, lastRead: { client: string; at: number } | null = null) =>
    act(async () => root.render(<Theme><McpSettings status={{ config: { ...config, enabled: running }, running, error: null, lastRead }}
      loadError="" onStatus={() => {}} /></Theme>));
  const button = (text: string) => [...container.querySelectorAll("button")].find(item => item.textContent === text);
  try {
    await render(false);
    expect(button("启用 MCP")).toBeDefined();
    expect(button("复制 Codex 配置")).toBeUndefined();
    expect(container.querySelector("details")?.open).toBe(false);
    await render(true);
    const configButton = button("复制 Codex 配置")!;
    const description = document.getElementById(configButton.getAttribute("aria-describedby")!);
    expect(configButton.closest(".setting-row")?.querySelector(".setting-copy > span")?.textContent).toBe("客户端配置");
    expect(description?.classList.contains("setting-hint")).toBe(true);
    expect(description?.textContent).toContain("含令牌，仅粘贴到个人配置");
    expect(container.textContent).not.toContain("最近成功访问");
    const port = container.querySelector<HTMLInputElement>("#mcp-port")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(port, "18888");
      port.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button("复制 Codex 配置")!.click());
    expect(copyConfig.mock.lastCall).toEqual(["codex"]);
    expect(container.textContent).toContain("~/.codex/config.toml");
    const select = container.querySelector<HTMLButtonElement>("#mcp-client")!;
    for (const [label, client, hint] of [["Claude Code", "claude", "~/.claude.json"], ["其他客户端", "other", "请求头"]]) {
      await act(async () => select.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
      const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(item => item.textContent === label)!;
      await act(async () => option.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
      expect(container.textContent).toContain(hint);
      await act(async () => button("复制客户端配置")!.click());
      expect(copyConfig.mock.lastCall).toEqual([client]);
    }
    expect(copy).not.toHaveBeenCalled();
    await render(true, { client: "Codex CLI", at: 1795422016000 });
    expect(container.querySelector(".mcp-recent")?.textContent).toContain("Codex CLI");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it("reports MCP results only on the buttons and keeps failure reasons visible after their result expires", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const copy = vi.spyOn(desktop, "copyText").mockResolvedValue(undefined);
  vi.spyOn(desktop, "copyMcpConfig").mockResolvedValue(undefined);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    await act(async () => root.render(<Theme><McpSettings
      status={{ config: { enabled: true, port: 8787, permission: "read" }, running: true, error: null }}
      loadError="" onStatus={vi.fn()} /></Theme>));
    const button = [...container.querySelectorAll("button")].find(button => button.textContent === "复制地址")!;
    await act(async () => button.click());
    expect(copy).toHaveBeenCalledWith("http://127.0.0.1:8787/mcp");
    expect(button.textContent).toBe("复制成功");
    expect(button.disabled).toBe(true);
    expect(container.querySelector(".mcp-feedback")?.textContent).toBe("");
    await act(async () => { vi.advanceTimersByTime(1000); });
    expect(button.textContent).toBe("复制地址");
    copy.mockRejectedValueOnce(new Error("剪贴板不可用"));
    await act(async () => button.click());
    expect(button.textContent).toBe("复制失败");
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("剪贴板不可用");
    await act(async () => { vi.advanceTimersByTime(1000); });
    expect(button.textContent).toBe("复制地址");
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("剪贴板不可用");
    const config = [...container.querySelectorAll("button")].find(button => button.textContent === "复制 Codex 配置")!;
    await act(async () => config.click());
    expect(config.textContent).toBe("复制成功");
    expect(container.querySelector('[role="alert"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    const timers = vi.getTimerCount();
    vi.useRealTimers();
    expect(timers).toBe(0);
  }
});

it("puts AI connection outcomes on the model button and only shows a separate failure reason", async () => {
  vi.spyOn(desktop, "aiAgentVersions").mockResolvedValue([]);
  const test = vi.spyOn(desktop, "testAiTarget").mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("接口返回 401"));
  const initial: AiSettings = {
    preferences: { enabled: true, defaultTarget: null }, agents: [],
    models: [{ id: "api", kind: "custom", name: "API", endpoint: "https://ai.example.test/v1", model: "model", timeoutSeconds: 60 }],
  };
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    flushSync(() => root.render(<Theme><ModelSettings settings={initial} loadError="" onSave={vi.fn()} /></Theme>));
    const tab = container.querySelector('[role="tab"][aria-controls$="-content-custom"]')!;
    flushSync(() => tab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })));
    const button = container.querySelector<HTMLButtonElement>('[aria-label="测试 API"]')!;
    flushSync(() => button.click());
    await vi.waitFor(() => expect(button.textContent).toBe("连接成功"));
    expect(test).toHaveBeenCalledWith({ kind: "model", id: "api" });
    expect(container.querySelector(".settings-feedback")).toBeNull();
    await vi.waitFor(() => expect(button.disabled).toBe(false), { timeout: 1600 });
    flushSync(() => button.click());
    await vi.waitFor(() => expect(button.textContent).toBe("连接失败"));
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("接口返回 401");
  } finally { flushSync(() => root.unmount()); container.remove(); }
});

it("shows migration completion on its button and leaves canceled file selection without a result", async () => {
  const transfer = vi.fn<(action: "export" | "import") => Promise<boolean | undefined>>()
    .mockResolvedValueOnce(undefined).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const render = (feedback: { error: boolean; text: string } | null = null) => root.render(<Theme>
    <MigrationPanel busy={false} working={null} feedback={feedback} prepared={false}
      onTransfer={transfer} onConfirmRestore={vi.fn()} onDiscardRestore={vi.fn()} />
  </Theme>);
  try {
    flushSync(() => render());
    const [exportButton, importButton] = container.querySelectorAll("button");
    flushSync(() => exportButton.click());
    await vi.waitFor(() => expect(transfer).toHaveBeenCalledOnce());
    expect(exportButton.textContent).toBe("导出迁移包");
    expect(exportButton.querySelector('[data-result]')).toBeNull();
    await vi.waitFor(() => expect(exportButton.disabled).toBe(false));
    flushSync(() => exportButton.click());
    await vi.waitFor(() => expect(exportButton.textContent).toBe("导出成功"));
    flushSync(() => render({ error: false, text: "旧成功提示" }));
    expect(container.textContent).not.toContain("旧成功提示");
    flushSync(() => importButton.click());
    await vi.waitFor(() => expect(importButton.textContent).toBe("导入失败"));
    flushSync(() => render({ error: true, text: "迁移包校验失败" }));
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("迁移包校验失败");
  } finally { flushSync(() => root.unmount()); container.remove(); }
});

it("shows an integrity failure even while backup settings are still loading", async () => {
  vi.spyOn(desktop, "backupSettings").mockImplementation(() => new Promise(() => {}));
  vi.spyOn(desktop, "assetIntegrity").mockRejectedValue(new Error("无法读取本地素材"));
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    flushSync(() => root.render(<Theme><BackupPanel busy={false} progress="" feedback={null} listRevision={0} prepared={null}
      onCreate={vi.fn()} onRestore={vi.fn()} onConfirmRestore={vi.fn()} onDiscardRestore={vi.fn()} /></Theme>));
    const check = [...container.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "检查素材")!;
    flushSync(() => check.click());
    await vi.waitFor(() => expect(container.querySelector('[role="alert"]')?.textContent).toBe("无法读取本地素材"));
    expect(container.querySelector('.backup-feedback [role="status"]')).toBeNull();
  } finally { flushSync(() => root.unmount()); container.remove(); }
});

it("shows backup results on their own buttons and preserves failure details", async () => {
  vi.spyOn(desktop, "backupSettings").mockResolvedValue({ currentWorkspace: "local", hasKey: true,
    target: { endpoint: "https://s3.example.test", region: "auto", bucket: "backup", prefix: "" } });
  vi.spyOn(desktop, "backupWorkspaces").mockResolvedValue([]);
  const snapshot = { name: "snapshot", createdAt: 1, bytes: 1024 };
  vi.spyOn(desktop, "backupList").mockResolvedValue([snapshot]);
  const create = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  const restore = vi.fn().mockResolvedValue(true);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const render = (feedback: { error: boolean; text: string } | null = null) => root.render(<Theme>
    <BackupPanel busy={false} progress="" feedback={feedback} listRevision={0} prepared={null}
      onCreate={create} onRestore={restore} onConfirmRestore={vi.fn()} onDiscardRestore={vi.fn()} />
  </Theme>);
  try {
    flushSync(() => render());
    const createButton = await vi.waitFor(() => {
      const button = [...container.querySelectorAll("button")].find(button => button.textContent === "立即备份");
      expect(button).toBeDefined(); return button!;
    });
    flushSync(() => createButton.click());
    await vi.waitFor(() => expect(createButton.textContent).toBe("备份完成"));
    flushSync(() => render({ error: false, text: "数据库已备份" }));
    expect(container.textContent).not.toContain("数据库已备份");
    const prepare = [...container.querySelectorAll("button")].find(button => button.textContent === "准备恢复")!;
    flushSync(() => prepare.click());
    await vi.waitFor(() => expect(prepare.textContent).toBe("校验完成"));
    expect(restore).toHaveBeenCalledWith("local", snapshot, "当前工作区");
    await vi.waitFor(() => expect(createButton.disabled).toBe(false), { timeout: 1600 });
    flushSync(() => createButton.click());
    await vi.waitFor(() => expect(createButton.textContent).toBe("备份失败"));
    flushSync(() => render({ error: true, text: "备份上传失败" }));
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("备份上传失败");
  } finally { flushSync(() => root.unmount()); container.remove(); }
});


it("accepts another AI preference change immediately after a completed request", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  HTMLElement.prototype.scrollIntoView = vi.fn();
  vi.spyOn(desktop, "aiAgentVersions").mockResolvedValue([]);
  const initial: AiSettings = { preferences: { enabled: true, defaultTarget: null }, agents: [],
    models: [{ id: "api", kind: "custom", name: "API", endpoint: "https://ai.example.test/v1", model: "model", timeoutSeconds: 60 }] };
  const save = vi.spyOn(desktop, "saveAiPreferences").mockImplementation(async preferences => ({ ...initial, preferences }));
  function Harness() {
    const [settings, setSettings] = useState(initial);
    return <Theme><ModelSettings settings={settings} loadError="" onSave={async operation => setSettings(await operation())} /></Theme>;
  }
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    await act(async () => root.render(<Harness />));
    const toggle = container.querySelector<HTMLButtonElement>("#ai-enabled")!;
    await act(async () => toggle.click());
    await act(async () => toggle.click());
    expect(save.mock.calls.slice(0, 2).map(([preferences]) => preferences.enabled)).toEqual([false, true]);
    const select = container.querySelector<HTMLButtonElement>("#ai-default")!;
    for (const text of ["API 模型：API", "未选择"]) {
      await act(async () => select.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
      const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(item => item.textContent === text)!;
      await act(async () => option.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    }
    expect(save).toHaveBeenCalledTimes(4);
    expect(save.mock.calls[2][0].defaultTarget).toEqual({ kind: "model", id: "api" });
    expect(save.mock.calls[3][0].defaultTarget).toBeNull();
  } finally { await act(async () => root.unmount()); container.remove(); }
});
