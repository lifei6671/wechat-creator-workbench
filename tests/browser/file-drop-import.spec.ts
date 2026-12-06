import { expect, test, type Locator, type Page } from "@playwright/test";

async function drag(page: Page, target: Locator, kind: "dragover" | "drop", names = ["素材.md"], x?: number) {
  const box = await target.boundingBox();
  const dataTransfer = await page.evaluateHandle(names => {
    const transfer = new DataTransfer();
    for (const name of names) transfer.items.add(new File(["# 拖入正文\n\n保留本地内容。"], name, { type: "text/plain" }));
    return transfer;
  }, names);
  await target.dispatchEvent(kind, { dataTransfer, clientX: x ?? box!.x + 40, clientY: box!.y + 16 });
  await dataTransfer.dispose();
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    Object.assign(window, {
      __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
        transformCallback: () => 1,
        invoke: async (command: string) => command === "plugin:window|is_maximized" ? false : command === "plugin:event|listen" ? 1 : undefined,
      },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
    });
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/tests/workspace-resize.html?edit=1&folder=1&importDelay=250");
  await expect(page.locator("#timeline-root-folder")).toBeVisible();
});

test("follows the pointer, highlights the exact folder, clears on Escape and imports a batch", async ({ page }, testInfo) => {
  const folder = page.locator('[data-tree-kind="folder"][data-tree-id="creation-folder"]');
  await drag(page, folder, "dragover", ["素材.md", "记录.txt"], 96);
  const ghost = page.locator(".file-import-ghost");
  await expect(ghost).toBeVisible(); await expect(ghost).toContainText("导入到 回归目录");
  await expect(folder).toHaveAttribute("data-file-import-active");
  await drag(page, folder, "dragover", ["素材.md", "记录.txt"], 132);
  expect(await ghost.evaluate(element => element.getBoundingClientRect().left)).toBe(148);
  await page.screenshot({ path: `output/file-drop-import-live-${testInfo.project.name}.png` });
  await page.keyboard.press("Escape");
  await expect(ghost).toBeHidden(); await expect(folder).not.toHaveAttribute("data-file-import-active");
  await drag(page, folder, "drop", ["素材.md", "记录.txt"]);
  await expect(page.getByRole("status", { name: "", exact: true }).filter({ hasText: "正在导入" })).toBeVisible();
  await expect(page.locator(".tabs")).toContainText("素材");
  await expect(page.locator(".timeline-heading h1")).toHaveText("回归目录");
  expect(await page.evaluate(() => Reflect.get(window, "fileImports"))).toEqual([
    { name: "素材.md", categoryId: "creation-folder" }, { name: "记录.txt", categoryId: "creation-folder" },
  ]);
  await expect(ghost).toBeHidden();
});

test("imports into the current timeline folder and the root blank area in directory view", async ({ page }) => {
  await page.locator("#folder-row-creation-folder").click();
  const timeline = page.locator(".timeline-content");
  await expect(timeline).toHaveAttribute("data-file-import-folder", "creation-folder");
  await drag(page, timeline, "drop", ["时间流.txt"]);
  await expect(page.locator(".tabs")).toContainText("时间流");
  await page.getByRole("button", { name: "内容目录", exact: true }).click();
  await drag(page, page.locator('.explorer[data-section="folders"] .explorer-scroll'), "drop", ["根目录.md"]);
  await expect(page.locator(".tabs")).toContainText("根目录");
  expect(await page.evaluate(() => Reflect.get(window, "fileImports"))).toEqual([
    { name: "时间流.txt", categoryId: "creation-folder" }, { name: "根目录.md", categoryId: null },
  ]);
});

test("keeps the error area stable, continues after failures and blocks a second drop while busy", async ({ page }) => {
  await page.goto("/tests/workspace-resize.html?edit=1&folder=1&holdImports=1");
  await expect(page.locator("#timeline-row-resize")).toBeVisible();
  const timeline = page.locator(".timeline-content"), error = page.locator(".timeline-pane .file-import-error");
  const height = (await error.boundingBox())!.height;
  await drag(page, timeline, "drop", ["fail.md", "成功.txt", "无效.pdf"]);
  await expect.poll(() => page.evaluate(() => Reflect.get(window, "fileImports").length)).toBe(1);
  await drag(page, timeline, "drop", ["重复.md"]);
  expect(await page.evaluate(() => Reflect.get(window, "fileImports"))).toEqual([{ name: "fail.md", categoryId: null }]);
  await page.evaluate(() => Reflect.get(window, "releaseFileImports")());
  await expect(error).toContainText("fail.md：文件读取失败");
  await expect(error).toContainText("无效.pdf：仅支持 Markdown 和 TXT 文件");
  await expect(page.locator(".tabs")).toContainText("成功");
  expect(await page.evaluate(() => Reflect.get(window, "fileImports"))).toEqual([
    { name: "fail.md", categoryId: null }, { name: "成功.txt", categoryId: null },
  ]);
  expect((await error.boundingBox())!.height).toBe(height);
});

test("rejects tag views and leaves editor image drops to the editor in dark reduced-motion mode", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.evaluate(() => localStorage.setItem("appearance", JSON.stringify("dark")));
  await page.reload();
  await page.getByRole("button", { name: "无标签", exact: true }).click();
  const timeline = page.locator(".timeline-content");
  await expect(timeline).not.toHaveAttribute("data-file-import-folder");
  await drag(page, timeline, "drop");
  await drag(page, page.locator(".main-workspace"), "dragover", ["图片.png"]);
  await expect(page.locator(".file-import-ghost")).toBeHidden();
  expect(await page.evaluate(() => Reflect.get(window, "fileImports"))).toEqual([]);
});

test("keeps later navigation while the dropped document finishes importing", async ({ page }) => {
  await page.goto("/tests/workspace-resize.html?edit=1&folder=1&holdImports=1");
  const folder = page.locator('[data-tree-kind="folder"][data-tree-id="creation-folder"]');
  await expect(folder).toBeVisible();
  await drag(page, folder, "drop", ["后台导入.txt"]);
  await expect.poll(() => page.evaluate(() => Reflect.get(window, "fileImports").length)).toBe(1);
  await page.getByRole("button", { name: "无标签", exact: true }).click();
  await page.evaluate(() => Reflect.get(window, "releaseFileImports")());
  await expect(page.locator('.status-bar [role="status"]').filter({ hasText: "正在导入" })).toHaveCount(0);
  await expect(page.locator(".timeline-heading h1")).toHaveText("无标签");
  await expect(page.locator(".tabs")).not.toContainText("后台导入");
  expect(await page.evaluate(() => Reflect.get(window, "fileImports"))).toEqual([{ name: "后台导入.txt", categoryId: "creation-folder" }]);
});
