import { expect, test } from "@playwright/test";

for (const platform of ["Win32", "MacIntel"]) for (const view of ["folders", "search"] as const) {
  test(`retains ${view} selection scroll and loaded pages on ${platform}`, async ({ page }) => {
    await page.addInitScript(platform => {
      Object.defineProperty(navigator, "platform", { value: platform });
      Object.assign(window, {
        __TAURI_INTERNALS__: {
          metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } }, transformCallback: () => 1,
          invoke: async (command: string) => command === "analytics_accounts" ? [{ id: "one", name: "测试公众号" }]
            : command === "analytics_published_articles" ? [] : command === "plugin:window|is_maximized" ? false : command === "plugin:event|listen" ? 1 : undefined,
        }, __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
      });
    }, platform);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/tests/workspace-resize.html?edit=1&folder=1&analytics&explorerRetention");
    const label = view === "folders" ? "内容目录" : "全文搜索";
    await page.getByRole("button", { name: label, exact: true }).click();
    const panel = page.locator(`.explorer[data-section="${view}"]`);
    const scroll = panel.locator(".explorer-scroll");
    if (view === "search") {
      await panel.getByRole("textbox", { name: "搜索笔记", exact: true }).fill("正文");
      await expect(panel.locator(".entry-row")).toHaveCount(30);
      await panel.getByRole("button", { name: "加载更多", exact: true }).click();
    } else {
      await expect(panel.locator(".entry-row")).toHaveCount(60);
      await scroll.evaluate(element => { element.scrollTop = element.scrollHeight; });
      await expect(panel.locator(".entry-row")).toHaveCount(120);
    }
    const count = view === "search" ? 60 : 120;
    const index = view === "search" ? 40 : 70;
    const selected = panel.locator(`#${view}-entry-row-retained-${index}`);
    await selected.click();
    await expect(selected).toHaveAttribute("aria-current", "true");
    if (view === "search") await selected.locator("..").getByRole("button", { name: /^折叠/ }).click();
    await panel.evaluate(element => Reflect.set(window, "retainedExplorer", element));
    for (const target of ["文章时间流", "运营分析", view === "search" ? "内容目录" : "全文搜索", "导入的外部文章"]) {
      const top = await scroll.evaluate(element => element.scrollTop);
      expect(top).toBeGreaterThan(0);
      await page.getByRole("button", { name: target, exact: true }).click();
      expect(await page.evaluate(() => Reflect.get(window, "retainedExplorer").isConnected)).toBe(true);
      await expect(panel).not.toBeVisible();
      const requests = await page.evaluate(search => Reflect.get(window, "explorerRequests").filter((request: { search: boolean }) => request.search === search).length, view === "search");
      await page.setViewportSize({ width: 1180, height: 740 });
      await page.setViewportSize({ width: 1440, height: 900 });
      expect(await page.evaluate(search => Reflect.get(window, "explorerRequests").filter((request: { search: boolean }) => request.search === search).length, view === "search")).toBe(requests);
      await page.getByRole("button", { name: label, exact: true }).click();
      await expect(panel).toBeVisible();
      const writingBar = (await page.locator(".workbench-chrome").boundingBox())!;
      const navigation = (await page.getByRole("navigation", { name: "工作区导航", exact: true }).boundingBox())!;
      expect(navigation.height).toBeCloseTo(writingBar.height, 1);
      expect((await panel.boundingBox())!.y).toBeCloseTo(writingBar.y + writingBar.height, 1);
      await expect(panel.locator(".entry-row")).toHaveCount(count);
      await expect(selected).toHaveAttribute("aria-current", "true");
      await expect.poll(async () => Math.abs((await scroll.evaluate(element => element.scrollTop)) - top)).toBeLessThan(2);
      expect(await panel.evaluate(element => element === Reflect.get(window, "retainedExplorer"))).toBe(true);
      if (view === "search") {
        await expect(panel.getByRole("textbox", { name: "搜索笔记", exact: true })).toHaveValue("正文");
        await expect(page.getByRole("dialog", { name: "搜索语法", exact: true })).toHaveCount(0);
        await expect(selected.locator("..").getByRole("button", { name: /^展开/ })).toHaveAttribute("aria-expanded", "false");
      }
      await expect(page.locator("#hide-sidebar")).toHaveCount(1);
      const duplicates = await page.evaluate(() => {
        const ids = [...document.querySelectorAll(".explorer [id], #hide-sidebar")].map(element => element.id);
        return ids.filter((id, index) => ids.indexOf(id) !== index);
      });
      expect(duplicates).toEqual([]);
    }
    if (view === "search") {
      await page.getByRole("button", { name: "文章时间流", exact: true }).click();
      await page.evaluate(() => Reflect.set(window, "holdSearchRefresh", true));
      await page.getByRole("button", { name: label, exact: true }).click();
      await expect.poll(() => page.evaluate(() => typeof Reflect.get(window, "releaseSearchRefresh"))).toBe("function");
      const more = panel.getByRole("button", { name: "加载更多", exact: true });
      await expect(more).toBeDisabled();
      await expect(more).toHaveAttribute("aria-busy", "true");
      await expect(panel.locator(".entry-row")).toHaveCount(60);
      await more.evaluate((button: HTMLButtonElement) => button.click());
      expect(await page.evaluate(() => Reflect.get(window, "explorerRequests").some((request: { search: boolean; offset: number }) => request.search && request.offset === 60))).toBe(false);
      await page.evaluate(() => Reflect.get(window, "releaseSearchRefresh")());
      await expect(more).toBeEnabled();
      await more.click();
      await expect(panel.locator(".entry-row")).toHaveCount(90);
      const input = panel.getByRole("textbox", { name: "搜索笔记", exact: true });
      await input.click();
      const field = (await panel.locator(".workspace-search-field").boundingBox())!;
      const syntax = page.getByRole("dialog", { name: "搜索语法", exact: true });
      await expect(syntax).toBeVisible();
      await expect.poll(async () => (await syntax.boundingBox())!.y).toBeGreaterThan(field.y + field.height);
      await input.fill("保留");
      await expect(panel.locator(".entry-row")).toHaveCount(30);
      await expect.poll(() => scroll.evaluate(element => element.scrollTop)).toBe(0);
    } else {
      await scroll.evaluate(element => { element.scrollTop = element.scrollHeight; });
      await expect(panel.locator(".entry-row")).toHaveCount(125);
      await panel.locator('[aria-controls="folders-tree-directory-list"]').click();
      await expect(panel.locator('[aria-controls="folders-tree-directory-list"]')).toHaveAttribute("aria-expanded", "false");
      await page.getByRole("button", { name: "文章时间流", exact: true }).click();
      await page.getByRole("navigation", { name: "内容路径", exact: true }).getByRole("button", { name: "目录", exact: true }).click();
      await expect(panel).toBeVisible();
      await expect(panel.locator('[aria-controls="folders-tree-directory-list"]')).toHaveAttribute("aria-expanded", "true");
    }
  });
}
