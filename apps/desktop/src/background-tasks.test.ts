import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { desktop } from "./desktop";

const { listen } = vi.hoisted(() => ({ listen: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen }));

afterEach(() => vi.useRealTimers());

it("coalesces upload bursts without losing content or configuration changes", async () => {
  vi.useFakeTimers();
  const remove = vi.fn();
  let emit!: (event: { payload: "upload" | "storage" | null }) => void;
  listen.mockImplementation(async (_, handler) => { emit = handler; return remove; });
  const refresh = vi.fn();
  const unsubscribe = await desktop.onAssetsChanged(refresh);
  for (let i = 0; i < 1000; i++) emit({ payload: "upload" });
  vi.advanceTimersByTime(60);
  expect(refresh).toHaveBeenCalledExactlyOnceWith("upload");
  for (const payload of ["upload", null, "upload"] as const) emit({ payload });
  vi.advanceTimersByTime(60);
  expect(refresh).toHaveBeenLastCalledWith(undefined);
  for (const payload of ["storage", null, "upload"] as const) emit({ payload });
  vi.advanceTimersByTime(60);
  expect(refresh).toHaveBeenLastCalledWith("storage");
  emit({ payload: "upload" });
  unsubscribe();
  vi.advanceTimersByTime(60);
  expect(refresh).toHaveBeenCalledTimes(3);
  expect(remove).toHaveBeenCalledOnce();
});

it("keeps database and rendering commands off the native event loop", () => {
  const source = join(process.cwd(), "src-tauri", "src");
  const blocking: string[] = [];
  let checked = 0;
  for (const name of readdirSync(source, { recursive: true, encoding: "utf8" })) {
    if (!name.endsWith(".rs")) continue;
    const text = readFileSync(join(source, name), "utf8");
    for (const [, attr, asyncFn, command, args] of text.matchAll(
      /#\[tauri::command([^\]]*)\]\s*(?:#\[[^\]]*\]\s*)*(?:pub(?:\([^)]*\))?\s+)?(async\s+)?fn\s+(\w+)\s*\(([^)]*)\)/g,
    )) {
      if (!args.includes("Workspace") && !["wechat_graphics", "gpu_acceleration", "ai_model_has_key"].includes(command)) continue;
      checked++;
      if (!asyncFn && !attr.includes("async")) blocking.push(command);
    }
  }
  expect(checked).toBeGreaterThan(100);
  expect(blocking).toEqual([]);
});
