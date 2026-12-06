import { expect, test } from "@playwright/test";

for (const platform of ["Win32", "MacIntel"]) {
  test(`retains timeline selection scroll and loaded batches across page switches on ${platform}`, async ({ page }) => {
    await page.addInitScript(platform => {
      Object.defineProperty(navigator, "platform", { value: platform });
      Object.assign(window, {
        __TAURI_INTERNALS__: {
          metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } }, transformCallback: () => 1,
          invoke: async (command: string) => {
            if (command === "analytics_accounts") return [{ id: "one", name: "测试公众号" }];
            if (command === "analytics_published_articles") return [];
            if (command === "plugin:window|is_maximized") return false;
            if (command === "plugin:event|listen") return 1;
          },
        },
        __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
      });
    }, platform);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/tests/workspace-resize.html?edit=1&folder=1&analytics&infinite");
    const column = page.getByRole("complementary", { name: "文章时间流", exact: true });
    const list = column.locator(".timeline-entries");
    await expect(column.locator(".timeline-entry")).toHaveCount(60);
    await list.evaluate(element => { element.scrollTop = element.scrollHeight; });
    await expect(column.locator(".timeline-entry")).toHaveCount(120);
    await column.locator("#timeline-row-stream-70").click();
    await expect(column.locator("#timeline-row-stream-70")).toHaveAttribute("aria-current", "true");
    await expect(list).toHaveAttribute("aria-busy", "false");
    await column.evaluate(element => Reflect.set(window, "retainedTimeline", element));
    for (const destination of ["运营分析", "内容目录", "全文搜索", "导入的外部文章"]) {
      const top = await list.evaluate(element => element.scrollTop);
      expect(top).toBeGreaterThan(0);
      await page.getByRole("button", { name: destination, exact: true }).click();
      await expect(column).not.toBeVisible();
      expect(await page.evaluate(() => Reflect.get(window, "retainedTimeline").isConnected)).toBe(true);
      const hiddenRequests = await page.evaluate(() => Reflect.get(window, "timelinePageRequests").length);
      await page.setViewportSize({ width: 1180, height: 740 });
      await page.setViewportSize({ width: 1440, height: 900 });
      expect(await page.evaluate(() => Reflect.get(window, "timelinePageRequests").length)).toBe(hiddenRequests);
      await page.getByRole("button", { name: "文章时间流", exact: true }).click();
      await expect(column).toBeVisible();
      await expect(list).toHaveAttribute("aria-busy", "false");
      await expect(column.locator(".timeline-entry")).toHaveCount(120);
      await expect(column.locator("#timeline-row-stream-70")).toHaveAttribute("aria-current", "true");
      await expect.poll(async () => Math.abs((await list.evaluate(element => element.scrollTop)) - top)).toBeLessThan(2);
      expect(await column.evaluate(element => element === Reflect.get(window, "retainedTimeline"))).toBe(true);
      await expect(page.locator("#hide-sidebar")).toHaveCount(1);
    }
    await list.evaluate(element => { element.scrollTop = element.scrollHeight; });
    await expect(column.locator(".timeline-entry")).toHaveCount(125);
    await page.locator("#folder-row-creation-folder").click();
    await expect(column.getByRole("heading", { name: "回归目录", exact: true })).toBeVisible();
    await expect(list).toHaveAttribute("aria-busy", "false");
    await expect(column.locator(".timeline-entry")).toHaveCount(60);
    await expect.poll(() => list.evaluate(element => element.scrollTop)).toBe(0);
  });
}
