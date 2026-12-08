import { expect, test } from "@playwright/test";

for (const platform of ["Win32", "MacIntel"]) {
  test(`filters all article statuses and restores the selection on ${platform}`, async ({ page }) => {
    await page.addInitScript(platform => {
      Object.defineProperty(navigator, "platform", { value: platform });
      Object.assign(window, {
        __TAURI_INTERNALS__: {
          metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } }, transformCallback: () => 1,
          invoke: async (command: string) => command === "plugin:window|is_maximized" ? false : command === "plugin:event|listen" ? 1 : undefined,
        },
        __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
      });
    }, platform);
    await page.setViewportSize({ width: 1680, height: 900 });
    await page.goto("/tests/workspace-resize.html?edit=1&folder=1&statuses=1");
    const trigger = page.locator(".timeline-status-filter");
    const list = page.locator(".timeline-entries");
    const menu = page.getByRole("menu", { name: /^发布状态/ });
    await expect(trigger).toHaveAttribute("aria-label", "发布状态：全部状态");
    await expect(list.locator(".timeline-entry")).toHaveCount(3);
    await trigger.click();
    await page.getByRole("menuitemradio", { name: "已发布", exact: true }).click();
    await expect(menu).toHaveCount(0);
    await expect(list.locator(".timeline-entry")).toHaveCount(1);
    await expect(list).toContainText("已经发布的文章");
    await expect(trigger).toHaveAttribute("aria-pressed", "true");
    await expect(trigger).toHaveAttribute("aria-label", "发布状态：已发布");
    await page.locator("#folder-row-creation-folder").click();
    await expect(page.locator(".timeline-heading h1")).toHaveText("回归目录");
    const includeChildren = page.getByRole("button", { name: "包含子目录", exact: true });
    const triggerBox = (await trigger.boundingBox())!, includeBox = (await includeChildren.boundingBox())!;
    expect(triggerBox.x).toBeGreaterThan(includeBox.x + includeBox.width);
    await page.reload();
    await expect(trigger).toHaveAttribute("aria-label", "发布状态：已发布");
    await expect(list.locator(".timeline-entry")).toHaveCount(1);
    await expect(page.locator(".main-workspace .ProseMirror:visible")).toBeVisible();
    await expect(page.locator("#workspace-panels")).not.toHaveAttribute("data-sidebar-restoring", "true");
    await expect(page.locator("#workspace-panels")).not.toHaveAttribute("data-ai-sidebar-moving", "true");
    await expect(trigger).toBeEnabled();
    await trigger.press("ArrowDown");
    await expect(page.getByRole("menu", { name: "发布状态：已发布", exact: true })).toBeVisible();
    await page.getByRole("menuitemradio", { name: "草稿", exact: true }).press("Enter");
    await expect(menu).toHaveCount(0);
    await expect(list.locator(".timeline-entry")).toHaveCount(1);
    await expect(list).toContainText("窗口缩放中的文章");
    await trigger.click();
    await page.getByRole("menuitemradio", { name: "待发布", exact: true }).click();
    await expect(menu).toHaveCount(0);
    await expect(list.locator(".timeline-entry")).toHaveCount(1);
    await expect(list).toContainText("另一篇用于检查标签布局的文章");
    await trigger.click();
    await page.getByRole("menuitemradio", { name: "已归档", exact: true }).click();
    await expect(menu).toHaveCount(0);
    await expect(list).toContainText("暂无文章");
    await trigger.click();
    await page.getByRole("menuitemradio", { name: "全部状态", exact: true }).click();
    await expect(menu).toHaveCount(0);
    await expect(list.locator(".timeline-entry")).toHaveCount(3);
    await expect(trigger).toHaveAttribute("aria-pressed", "false");
    await trigger.click();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu", { name: /^发布状态/ })).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.evaluate(() => localStorage.setItem("appearance", JSON.stringify("dark")));
    await page.reload();
    await trigger.click();
    await expect(page.getByRole("menuitemradio", { name: "全部状态", exact: true })).toHaveAttribute("aria-checked", "true");
    await page.screenshot({ path: `output/timeline-status-filter-${platform}-${test.info().project.name}.png` });
  });
}
