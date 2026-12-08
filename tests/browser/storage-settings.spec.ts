import { expect, test } from "@playwright/test";

for (const platform of ["Win32", "MacIntel"]) {
  test(`storage migration locks settings and resumes original workspace after failure on ${platform}`, async ({ page }) => {
    await page.addInitScript(platform => {
      Object.defineProperty(navigator, "platform", { value: platform });
      Object.assign(window, {
        __TAURI_INTERNALS__: {
          metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
          transformCallback: () => 1,
          invoke: async (command: string) => {
            if (command === "plugin:window|is_maximized") return false;
            if (command === "plugin:event|listen") return 1;
            if (command === "plugin:event|unlisten") return;
            throw new Error(`Unexpected native call: ${command}`);
          },
        },
        __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
      });
    }, platform);
    await page.setViewportSize({ width: 1100, height: 800 });
    await page.goto("/tests/storage-workspace.html");
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByRole("button", { name: "同步", exact: true }).click();
    const syncPanel = page.locator("#settings-section-sync");
    await expect(syncPanel.locator(".sync-state")).toHaveText("已同步");
    await syncPanel.getByRole("button", { name: "立即同步", exact: true }).click();
    await expect.poll(() => page.evaluate(() => Reflect.get(window, "manualStorageSyncStarted")())).toBe(true);
    await page.getByRole("button", { name: "本地存储", exact: true }).click();
    const settings = page.locator("#settings-section-storage");
    await expect(settings).toContainText("C:\\原始数据\\workspace");
    await settings.getByRole("button", { name: "选择目录", exact: true }).click();
    await expect(settings).toContainText("D:\\创作数据\\微信创作工作台");
    await settings.getByRole("button", { name: "迁移并重启", exact: true }).click();
    const confirmation = page.getByRole("dialog", { name: "迁移本地数据？" });
    await expect(confirmation.getByRole("button", { name: "取消", exact: true })).toBeFocused();
    await confirmation.getByRole("button", { name: "迁移并重启", exact: true }).click();
    await expect(settings.getByRole("alert")).toHaveText("工作区正在处理其他操作，请完成后重试");
    expect(await page.evaluate(() => Reflect.get(window, "storageCalls"))).toEqual([]);
    await page.evaluate(() => Reflect.get(window, "releaseManualStorageSync")());
    const migrate = settings.getByRole("button", { name: "迁移并重启", exact: true });
    await expect(migrate).toBeEnabled();
    await migrate.click();
    await confirmation.getByRole("button", { name: "迁移并重启", exact: true }).click();
    await expect(settings).toContainText("正在迁移数据库和素材…");
    await expect(syncPanel.locator(".sync-state")).toHaveText("等待同步");
    await expect(syncPanel.locator('[role="alert"]')).toHaveCount(0);
    await expect(syncPanel.locator("button").filter({ hasText: "立即同步" })).toBeDisabled();
    const readsDuringMigration = await page.evaluate(() => Reflect.get(window, "storageSyncReads")());
    await page.evaluate(() => { Reflect.get(window, "notifyStorageSync")(); window.dispatchEvent(new Event("focus")); });
    // Keep migration open beyond the application scheduler's normal five-second polling interval.
    await page.waitForTimeout(5_200);
    expect(await page.evaluate(() => Reflect.get(window, "storageSyncReads")())).toBe(readsDuringMigration);
    await expect(settings.getByRole("button", { name: "选择目录", exact: true })).toBeDisabled();
    await expect(settings.getByRole("button", { name: "取消", exact: true })).toBeDisabled();
    await expect(page.getByRole("button", { name: "关闭设置", exact: true })).toBeDisabled();
    await expect(page.getByRole("button", { name: "通用", exact: true })).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(settings).toBeVisible();
    expect(await page.evaluate(() => Reflect.get(window, "storageCalls"))).toEqual(["save-and-stop", "D:\\创作数据\\微信创作工作台"]);
    await page.evaluate(() => Reflect.get(window, "failStorageMigration")());
    await expect(settings.getByRole("alert")).toHaveText("磁盘空间不足，请选择其他目录后重试");
    await expect(settings).toContainText("C:\\原始数据\\workspace");
    await expect(settings.getByRole("button", { name: "选择目录", exact: true })).toBeEnabled();
    await expect(page.getByRole("button", { name: "关闭设置", exact: true })).toBeEnabled();
    await expect(syncPanel.locator(".sync-state")).toHaveText("已同步");
    await expect(syncPanel.locator('[role="alert"]')).toHaveCount(0);
    expect(await page.evaluate(() => Reflect.get(window, "storageCalls"))).toEqual(["save-and-stop", "D:\\创作数据\\微信创作工作台", "resume"]);
  });
}
