// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { Category } from "../../../../packages/shared-types";
import { FileImportError, fileImportTarget, useFileDropImport } from "./file-drop-import";

const categories: Category[] = [{ id: "folder", parentId: null, sortOrder: 0, name: "写作素材", icon: "folder" }];
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
afterEach(async () => { if (root) await act(async () => root.unmount()); container?.remove(); });

async function mount(onImport = vi.fn().mockResolvedValue([]), enabled = true) {
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
  function Harness() {
    const state = useFileDropImport({ enabled, categories, onImport });
    return <>
      <aside data-file-import-root=""><div data-file-import-folder="folder"><span id="folder-child">写作素材</span></div>
        <div id="blank">根目录空白处</div><div id="timeline-tags">标签</div></aside>
      <div className="timeline-pane"><div id="timeline" data-file-import-folder="folder" /></div>
      <div id="editor">正文</div>{state.ghost}<FileImportError error={state.errors.directory} />
      {state.progress && <span role="status">正在导入 {state.progress.completed}/{state.progress.total}</span>}
    </>;
  }
  await act(async () => root.render(<Harness />));
  return onImport;
}

function drag(selector: string, type = "dragover", options: { files?: File[]; x?: number; types?: string[]; directory?: boolean } = {}) {
  const files = options.files ?? [new File(["正文"], "素材.md")];
  const transfer = { types: options.types ?? ["Files"], files, items: files.map(file => ({
    kind: "file", getAsFile: () => file,
    webkitGetAsEntry: () => options.directory ? { isDirectory: true, name: "素材.md" } : null,
  })), dropEffect: "none" };
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperties(event, { dataTransfer: { value: transfer }, clientX: { value: options.x ?? 40 }, clientY: { value: 50 } });
  container.querySelector(selector)!.dispatchEvent(event);
  return { transfer, event };
}

it("resolves nested folder, root and timeline targets and rejects tags and editor", async () => {
  await mount();
  expect(fileImportTarget(container.querySelector("#folder-child")!, categories)?.categoryId).toBe("folder");
  expect(fileImportTarget(container.querySelector("#blank")!, categories)?.categoryId).toBeNull();
  expect(fileImportTarget(container.querySelector("#timeline")!, categories)?.surface).toBe("timeline");
  expect(fileImportTarget(container.querySelector("#timeline-tags")!, categories)).toBeNull();
  expect(fileImportTarget(container.querySelector("#editor")!, categories)).toBeNull();
});

it("follows the pointer without recreating the ghost and clears on cancel or leaving the import area", async () => {
  await mount();
  await act(async () => { expect(drag("#folder-child").transfer.dropEffect).toBe("copy"); });
  const ghost = container.querySelector<HTMLElement>(".file-import-ghost")!;
  expect(ghost.hidden).toBe(false); expect(ghost.textContent).toContain("导入到 写作素材");
  await act(async () => { drag("#folder-child", "dragleave"); });
  expect(ghost.hidden).toBe(false);
  await act(async () => { for (let x = 41; x < 200; x++) drag("#folder-child", "dragover", { x }); });
  expect(container.querySelector(".file-import-ghost")).toBe(ghost);
  expect(ghost.style.translate).toContain("215px");
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
  expect(ghost.hidden).toBe(true); expect(container.querySelector("[data-file-import-active]")).toBeNull();
  await act(async () => { drag("#folder-child"); drag("#editor"); });
  expect(ghost.hidden).toBe(true);
});

it("blocks duplicate drops until the whole batch completes and retains partial errors", async () => {
  let finish!: (errors: string[]) => void;
  const onImport = vi.fn((_files, _target, progress) => { progress({ completed: 1, total: 2 }); return new Promise<string[]>(resolve => { finish = resolve; }); });
  await mount(onImport);
  const files = [new File(["# 标题"], "素材.md"), new File(["正文"], "记录.txt")];
  await act(async () => { drag("#folder-child", "drop", { files }); drag("#folder-child", "drop", { files }); });
  expect(onImport).toHaveBeenCalledTimes(1);
  expect(onImport.mock.calls[0][0]).toEqual(files);
  expect(container.textContent).toContain("正在导入 1/2");
  await act(async () => finish(["记录.txt：无法读取"]));
  expect(container.querySelector('[role="status"]')).toBeNull();
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("记录.txt：无法读取");
  await act(async () => { drag("#folder-child"); });
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("记录.txt：无法读取");
});

it("leaves text and editor file drops alone, and rejects directories with document extensions", async () => {
  const onImport = await mount();
  await act(async () => { expect(drag("#folder-child", "dragover", { types: ["text/plain"] }).event.defaultPrevented).toBe(false); drag("#editor", "drop"); });
  expect(onImport).not.toHaveBeenCalled();
  await act(async () => { drag("#folder-child", "drop", { directory: true }); });
  expect(onImport.mock.calls[0][0]).toEqual([]);
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("请拖入 Markdown 或 TXT 文件");
});

it("does not import while the workspace is unavailable or a dialog is open", async () => {
  const onImport = await mount(undefined, false);
  await act(async () => { drag("#folder-child"); drag("#folder-child", "drop"); });
  expect(onImport).not.toHaveBeenCalled();
  expect(container.querySelector<HTMLElement>(".file-import-ghost")!.hidden).toBe(true);
});
