import { expect, test, type Locator, type Page } from "@playwright/test";

async function resize(page: Page, handle: Locator, delta: number, offset = 0) {
  const bounds = (await handle.boundingBox())!;
  await page.mouse.move(bounds.x + bounds.width / 2 + offset, bounds.y + bounds.height / 2);
  await page.mouse.down();
  await page.mouse.move(bounds.x + bounds.width / 2 + delta + offset, bounds.y + bounds.height / 2, { steps: 8 });
  await page.mouse.up();
}

async function mockAnalytics(page: Page, platform: string) {
  await page.addInitScript(platform => {
    Object.defineProperty(navigator, "platform", { value: platform });
    if (!localStorage.getItem("analytics-account-width")) localStorage.setItem("analytics-account-width", "144");
    if (!localStorage.getItem("analytics-article-width")) localStorage.setItem("analytics-article-width", "160");
    Object.assign(window, {
      analyticsRequests: [] as unknown[],
      __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
        transformCallback: () => 1,
        invoke: async (command: string, args?: unknown) => {
          Reflect.get(window, "analyticsRequests").push([command, args]);
          if (command === "analytics_accounts") return location.search.includes("emptyAnalytics") ? []
            : location.search.includes("manyAnalytics") ? Array.from({ length: 40 }, (_, index) => ({ id: String(index), name: `公众号 ${index + 1}` }))
            : [{ id: "one", name: "测试公众号" }];
          if (command === "analytics_published_articles") return [
            { entryId: "resize", title: "窗口缩放中的文章", publishedOn: "2026-11-14", publicationId: null, hasReport: false, importedWindows: [] },
          ];
          if (command === "analytics_publications_for_entry") return [];
          if (command === "plugin:window|is_maximized") return false;
          if (command === "plugin:event|listen") return 1;
        },
      },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
    });
  }, platform);
}

async function enterAnalyticsWithoutJump(page: Page) {
  await page.evaluate(() => {
    const samples: number[] = [];
    Reflect.set(window, "navigationFrames", samples);
    let remaining = 30;
    const sample = () => {
      const button = [...document.querySelectorAll<HTMLElement>('button[aria-label="内容目录"]')]
        .find(element => !element.closest("[inert]") && element.getBoundingClientRect().width > 0);
      if (button) samples.push(button.getBoundingClientRect().x);
      if (--remaining) requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
  await page.getByRole("button", { name: "运营分析", exact: true }).click();
  await expect(page.locator("#analytics-navigation")).toBeVisible({ timeout: 15000 });
  await expect(page.locator(".analytics-panels")).not.toHaveAttribute("data-sidebar-moving", "true");
  await expect.poll(() => page.evaluate(() => Reflect.get(window, "navigationFrames").length)).toBeGreaterThan(20);
  const frames: number[] = await page.evaluate(() => Reflect.get(window, "navigationFrames"));
  expect(Math.max(...frames) - Math.min(...frames)).toBeLessThan(2);
}

async function holdAnalyticsExpansion(page: Page) {
  await page.clock.install();
  await page.clock.pauseAt(new Date(Date.now() + 1000));
  await holdAnalyticsMotion(page, "show-sidebar");
}

async function holdAnalyticsMotion(page: Page, button: string) {
  const root = page.locator(".analytics-panels");
  await root.evaluate(element => (element as HTMLElement).style.setProperty("--motion-layout", "60s"));
  await page.locator(`#${button}`).evaluate((button: HTMLButtonElement) => button.click());
  await expect.poll(() => root.evaluate(element => [...element.querySelectorAll(":scope > [data-panel], #analytics-accounts")]
    .some(panel => panel.getAnimations().length > 0))).toBe(true);
  await root.evaluate(async element => {
    const animations = [...element.querySelectorAll(":scope > [data-panel], #analytics-accounts")]
      .flatMap(panel => panel.getAnimations());
    for (const animation of animations) animation.pause();
    await Promise.all(animations.map(animation => animation.ready));
  });
}

async function finishAnalyticsMotion(page: Page) {
  await page.locator(".analytics-panels").evaluate(element => {
    for (const panel of element.querySelectorAll(":scope > [data-panel], #analytics-accounts")) {
      for (const animation of panel.getAnimations()) animation.finish();
    }
  });
  await page.clock.runFor(350);
}

async function sampleNavigationMotion(page: Page, button: string) {
  return page.evaluate(async button => {
    const samples = new Map<number, { width: number; account: number; article: number; chrome: number; navX: number; animating: boolean }>();
    const panels = [...document.querySelectorAll<HTMLElement>("#analytics-accounts, #analytics-articles")];
    const clips = [...document.querySelectorAll<HTMLElement>(".analytics-chrome-clip")];
    // Keep the final observation in each frame, after all resize observers and layout updates.
    const observer = new ResizeObserver(() => {
      samples.set(Number(document.timeline.currentTime), {
        width: panels.reduce((total, panel) => total + panel.getBoundingClientRect().width, 0),
        account: panels[0].getBoundingClientRect().width,
        article: panels[1]?.getBoundingClientRect().width ?? 0,
        chrome: clips.reduce((total, clip) => total + clip.getBoundingClientRect().width, 0),
        navX: document.querySelector(".analytics-fixed-navigation button")!.getBoundingClientRect().x,
        animating: panels.some(panel => panel.getAnimations().length > 0),
      });
    });
    panels.forEach(element => observer.observe(element));
    document.getElementById(button)!.click();
    for (let frame = 0; frame < 32; frame++) await new Promise(requestAnimationFrame);
    observer.disconnect();
    return [...samples.values()];
  }, button);
}

test("opens analytics after a slow module load without moving navigation", async ({ page }) => {
  await mockAnalytics(page, "Win32");
  await page.route(/\/AnalyticsWorkspace\.tsx(?:$|\?)/, async route => {
    await new Promise(resolve => setTimeout(resolve, 6000));
    await route.continue();
  });
  await page.goto("/tests/workspace-resize.html?edit=1&folder=1&analytics");
  const navigation = page.getByRole("button", { name: "内容目录", exact: true });
  const before = (await navigation.boundingBox())!.x;
  await enterAnalyticsWithoutJump(page);
  await expect(page.getByRole("region", { name: "已发布文章", exact: true })).toBeVisible();
  expect((await navigation.boundingBox())!.x).toBeCloseTo(before, 0);
});

for (const outcome of ["success", "error"] as const) test(`restores import feedback after completing while analytics is hidden with ${outcome}`, async ({ page }) => {
  await mockAnalytics(page, "Win32");
  await page.addInitScript(() => {
    const internals = Reflect.get(window, "__TAURI_INTERNALS__");
    const invoke = internals.invoke;
    internals.invoke = (command: string, args: unknown) => {
      if (command === "analytics_pick_files") return Promise.resolve(["fixture.xls"]);
      if (command === "analytics_import_article_report") return new Promise((resolve, reject) => {
        Reflect.set(window, "finishHiddenImport", (success: boolean) => success ? resolve({ publicationId: null }) : reject("导入测试失败"));
      });
      return invoke(command, args);
    };
  });
  await page.goto("/tests/workspace-resize.html?edit=1&folder=1&analytics");
  await page.getByRole("button", { name: "运营分析", exact: true }).click();
  const action = page.locator(".analytics-report-column .analytics-action");
  await action.getByRole("button", { name: "导入报表", exact: true }).click();
  await expect(action.getByRole("button")).toHaveAttribute("aria-busy", "true");
  await page.getByRole("button", { name: "文章时间流", exact: true }).click();
  await expect(page.locator(".analytics-workspace")).not.toBeVisible();
  await page.evaluate(success => Reflect.get(window, "finishHiddenImport")(success), outcome === "success");
  // Let the existing one-second result feedback expire while the page is hidden.
  await page.waitForTimeout(1100);
  await page.getByRole("button", { name: "运营分析", exact: true }).click();
  await expect(action.getByRole("button", { name: "导入报表", exact: true })).toBeEnabled();
  await expect(action.getByRole("button")).not.toHaveAttribute("aria-busy", "true");
  if (outcome === "error") await expect(action.getByRole("alert")).toHaveText("导入测试失败");
  else await expect(action.getByRole("alert")).toHaveCount(0);
});

for (const platform of ["Win32", "MacIntel"]) {
  test(`recovers retained analytics after a zero size entry and respects a later view switch on ${platform}`, async ({ page }) => {
    await mockAnalytics(page, platform);
    await page.goto("/tests/workspace-resize.html?edit=1&folder=1&analytics");
    await expect(page.locator("#workspace-panels")).not.toHaveAttribute("data-sidebar-restoring", "true");
    const enterAtZeroSize = () => page.evaluate(() => {
      const button = [...document.querySelectorAll<HTMLButtonElement>('button[aria-label="运营分析"]')]
        .find(element => !element.closest("[inert]") && element.getBoundingClientRect().width > 0)!;
      const group = document.getElementById("workspace-panels")!;
      Reflect.set(window, "retentionGroupDisplay", group.style.display);
      group.style.display = "none";
      button.click();
    });
    const restoreSize = () => page.evaluate(() => { document.getElementById("workspace-panels")!.style.display = Reflect.get(window, "retentionGroupDisplay"); });
    await enterAtZeroSize();
    await expect(page.locator(".analytics-workbench-chrome")).toHaveCount(1);
    expect(await page.evaluate(() => Reflect.get(window, "analyticsRequests").filter(([command]: [string]) => command === "analytics_accounts").length)).toBe(0);
    await restoreSize();
    await expect(page.getByRole("region", { name: "已发布文章", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "文章时间流", exact: true }).click();
    await expect(page.locator(".analytics-workspace")).not.toBeVisible();
    const requests = await page.evaluate(() => Reflect.get(window, "analyticsRequests").filter(([command]: [string]) => command === "analytics_accounts").length);
    await enterAtZeroSize();
    await expect(page.locator(".analytics-workbench-chrome")).toHaveCount(1);
    await page.locator('.analytics-fixed-navigation button[aria-label="文章时间流"]').evaluate((button: HTMLButtonElement) => button.click());
    await expect(page.locator(".analytics-workbench-chrome")).toHaveCount(0);
    await restoreSize();
    await expect(page.getByRole("complementary", { name: "文章时间流", exact: true })).toBeVisible();
    await expect(page.locator(".analytics-workspace")).not.toBeVisible();
    expect(await page.evaluate(() => Reflect.get(window, "analyticsRequests").filter(([command]: [string]) => command === "analytics_accounts").length)).toBe(requests);
  });
  for (const motion of ["no-preference", "reduce"] as const) test(`retains analytics across mixed view switches folds drags and window resizing with ${motion} on ${platform}`, async ({ page }) => {
    await mockAnalytics(page, platform);
    await page.addInitScript(() => {
      const internals = Reflect.get(window, "__TAURI_INTERNALS__");
      const invoke = internals.invoke;
      internals.invoke = async (command: string, args: unknown) => {
        if (command === "analytics_accounts") await new Promise(resolve => setTimeout(resolve, 200));
        if (command === "analytics_published_articles") return Array.from({ length: 40 }, (_, index) => ({
          entryId: `retained-${index}`, title: `保留状态的文章 ${index}`, publishedOn: "2026-11-14", publicationId: null,
          hasReport: false, importedWindows: [], preview: { summary: "用于检查切换后列表位置和选中文章保持不变的简介。", image: null, tags: [] },
        }));
        return invoke(command, args);
      };
    });
    await page.emulateMedia({ reducedMotion: motion });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/tests/workspace-resize.html?edit=1&folder=1&analytics");
    await page.getByRole("button", { name: "运营分析", exact: true }).click();
    const column = page.getByRole("region", { name: "已发布文章", exact: true });
    const root = page.locator(".analytics-workspace");
    await expect(column.locator(".timeline-item")).toHaveCount(40);
    const filter = column.getByRole("button", { name: /^导入状态：/ });
    await filter.click();
    await page.getByRole("dialog", { name: "文章筛选" }).getByRole("radio", { name: "D7", exact: true }).click();
    await page.getByRole("dialog", { name: "文章筛选" }).getByRole("radio", { name: "未导入", exact: true }).click();
    await page.keyboard.press("Escape");
    await expect(filter).toHaveAccessibleName("导入状态：D7 未导入");
    await page.locator("#analytics-article-retained-3").click();
    await root.evaluate(element => Reflect.set(window, "retainedAnalyticsRoot", element));
    const expectedWidths = async () => page.locator("#analytics-accounts, #analytics-articles").evaluateAll(elements => elements.map(element => element.getBoundingClientRect().width));
    for (const [index, origin] of ["文章时间流", "内容目录", "全文搜索", "导入的外部文章"].entries()) {
      if (index % 2 === 1) {
        await page.locator("#hide-analytics-accounts").click();
      } else if (await page.locator("#show-analytics-accounts").isVisible()) {
        await page.locator("#show-analytics-accounts").click();
      }
      await expect(page.locator(".analytics-panels")).not.toHaveAttribute("data-sidebar-moving", "true");
      await resize(page, page.getByRole("separator", { name: "调整文章栏宽度", exact: true }), 24);
      if (index % 2 === 0) await resize(page, page.getByRole("separator", { name: "调整公众号栏宽度", exact: true }), 16);
      if (index === 1) {
        await page.locator("#hide-sidebar").click();
        await expect(page.locator(".analytics-panels")).not.toHaveAttribute("data-sidebar-moving", "true");
        await page.locator("#show-sidebar").click();
        await expect(page.locator(".analytics-panels")).not.toHaveAttribute("data-sidebar-moving", "true");
      }
      if (index === 2) {
        await resize(page, page.getByRole("separator", { name: "调整公众号栏宽度", exact: true }), 80);
        await page.setViewportSize({ width: 1000, height: 740 });
        await expect.poll(async () => (await page.locator("#analytics-accounts").boundingBox())!.width).toBe(0);
        await page.setViewportSize({ width: 1440, height: 900 });
        await expect(page.locator("#hide-analytics-accounts")).toBeVisible();
      }
      await expect.poll(async () => (await column.boundingBox())!.width).toBeGreaterThanOrEqual(416);
      await page.getByRole("separator", { name: "调整文章栏宽度", exact: true }).click({ trial: true });
      const widths = await expectedWidths();
      const scroll = column.locator(".timeline-entries");
      await scroll.evaluate(element => { element.scrollTop = 180; });
      await page.getByRole("button", { name: origin, exact: true }).click();
      await expect(root).not.toBeVisible();
      expect(await page.evaluate(() => Reflect.get(window, "retainedAnalyticsRoot").isConnected)).toBe(true);
      const requests = () => page.evaluate(() => Reflect.get(window, "analyticsRequests").filter(([command]: [string]) => command === "analytics_accounts").length);
      const hiddenRequests = await requests();
      if (origin === "文章时间流") {
        await page.setViewportSize({ width: 1920, height: 1080 });
        await page.locator("#hide-timeline-directory").click();
        await expect(page.locator("#workspace-panels")).not.toHaveAttribute("data-timeline-directory-moving", "true");
        await page.locator("#show-timeline-directory").click();
        await expect(page.locator("#workspace-panels")).not.toHaveAttribute("data-timeline-directory-moving", "true");
        await resize(page, page.getByRole("separator", { name: "调整文章时间流宽度", exact: true }), 24);
        await page.setViewportSize({ width: 1000, height: 740 });
        await page.setViewportSize({ width: 1440, height: 900 });
      }
      expect(await requests()).toBe(hiddenRequests);
      await page.evaluate(() => {
        const samples: { loading: boolean; navX: number; width: number; icons: boolean }[] = [];
        Reflect.set(window, "returnViewFrames", samples);
        Reflect.set(window, "returnViewFinished", false);
        const trigger = [...document.querySelectorAll<HTMLButtonElement>('button[aria-label="运营分析"]')]
          .find(button => !button.closest("[inert]") && button.getBoundingClientRect().width > 0)!;
        trigger.addEventListener("click", () => {
          let remaining = 32;
          const sample = () => {
            const nav = document.querySelector<HTMLElement>(".analytics-fixed-navigation")!;
            const buttons = [...nav.querySelectorAll("button")];
            samples.push({ loading: !!document.querySelector('.analytics-workspace > .analytics-report-content, .main-workspace > .analytics-query-state'),
              navX: nav.getBoundingClientRect().x, width: document.querySelector("#analytics-articles")!.getBoundingClientRect().width,
              icons: buttons.length === 7 && buttons.every(button => {
                const rect = button.querySelector("svg")!.getBoundingClientRect();
                return rect.width === 18 && rect.height === 18 && [rect.x + 1, rect.right - 1]
                  .every(x => document.elementFromPoint(x, rect.y + rect.height / 2)?.closest("button") === button);
              }) });
            if (--remaining) requestAnimationFrame(sample);
            else Reflect.set(window, "returnViewFinished", true);
          };
          requestAnimationFrame(sample);
        }, { once: true });
      });
      await page.getByRole("button", { name: "运营分析", exact: true }).click();
      await expect.poll(() => page.evaluate(() => Reflect.get(window, "returnViewFinished"))).toBe(true);
      const frames: { loading: boolean; navX: number; width: number; icons: boolean }[] = await page.evaluate(() => Reflect.get(window, "returnViewFrames"));
      expect(frames.every(frame => !frame.loading && frame.icons && Math.abs(frame.navX) < 1 && Math.abs(frame.width - widths[1]) < 2), JSON.stringify({ origin, frames })).toBe(true);
      expect(await root.evaluate(element => element === Reflect.get(window, "retainedAnalyticsRoot"))).toBe(true);
      await expect(filter).toHaveAccessibleName("导入状态：D7 未导入");
      await expect(page.locator("#analytics-article-retained-3")).toHaveAttribute("aria-current", "true");
      expect(await scroll.evaluate(element => element.scrollTop)).toBe(180);
      expect(await expectedWidths()).toEqual(widths);
    }
  });
  for (const mode of ["shown", "manual", "auto", "narrow", "empty"]) test(`enters analytics at its saved layout without intermediate column widths in ${mode} mode on ${platform}`, async ({ page }) => {
    await mockAnalytics(page, platform);
    await page.addInitScript(mode => {
      localStorage.setItem("analytics-account-width", mode === "narrow" ? "480" : "360");
      localStorage.setItem("analytics-article-width", mode === "narrow" ? "900" : "520");
      localStorage.setItem("analytics-navigation-width", mode === "narrow" ? "1381" : mode === "shown" || mode === "empty" ? "881" : "520");
      localStorage.setItem("analytics-account-mode", JSON.stringify(mode === "narrow" || mode === "empty" ? "shown" : mode));
      const internals = Reflect.get(window, "__TAURI_INTERNALS__");
      const invoke = internals.invoke;
      internals.invoke = async (command: string, args: unknown) => {
        if (command === "analytics_accounts") await new Promise(resolve => setTimeout(resolve, 120));
        return invoke(command, args);
      };
    }, mode);
    await page.setViewportSize({ width: mode === "narrow" ? 1000 : 1440, height: 900 });
    await page.goto(`/tests/workspace-resize.html?edit=1&folder=1&analytics${mode === "empty" ? "&emptyAnalytics" : ""}`);
    for (let visit = 0; visit < 2; visit++) {
      if (mode === "narrow") await expect(page.locator(".compact-workspace-navigation")).toBeVisible();
      else await expect(page.locator("#timeline-row-resize")).toBeVisible();
      await page.evaluate(() => {
        const samples: { account?: number; article?: number; total?: number; chromeAccount: number; chromeArticle: number; chromeX: number }[] = [];
        Reflect.set(window, "entryLayoutFrames", samples);
        let remaining = 40;
        let observedNavigation = false;
        const sample = () => {
          const account = document.querySelector("#analytics-accounts");
          const article = document.querySelector("#analytics-articles");
          const navigation = document.querySelector("#analytics-navigation");
          if (navigation) observedNavigation = true;
          const accountChrome = document.querySelector(".analytics-account-chrome-clip");
          const articleChrome = document.querySelector(".analytics-article-chrome-clip");
          if (accountChrome && articleChrome) samples.push({ account: account?.getBoundingClientRect().width,
            article: article?.getBoundingClientRect().width, total: navigation?.getBoundingClientRect().width,
            chromeAccount: accountChrome.getBoundingClientRect().width, chromeArticle: articleChrome.getBoundingClientRect().width,
            chromeX: accountChrome.parentElement!.getBoundingClientRect().x });
          if (!observedNavigation || --remaining) requestAnimationFrame(sample);
          else Reflect.set(window, "entryLayoutFinished", true);
        };
        Reflect.set(window, "entryLayoutFinished", false);
        const trigger = [...document.querySelectorAll<HTMLButtonElement>('button[aria-label="运营分析"]')]
          .find(button => !button.closest("[inert]") && button.getBoundingClientRect().width > 0)!;
        trigger.addEventListener("click", () => requestAnimationFrame(sample), { once: true });
      });
      await page.getByRole("button", { name: "运营分析", exact: true }).click();
      await expect.poll(() => page.evaluate(() => Reflect.get(window, "entryLayoutFinished"))).toBe(true);
      const samples: { account?: number; article?: number; total?: number; chromeAccount: number; chromeArticle: number; chromeX: number }[] = await page.evaluate(() => Reflect.get(window, "entryLayoutFrames"));
      expect(samples.length).toBeGreaterThan(10);
      const account = mode === "shown" || mode === "empty" ? 360 : 0;
      const article = mode === "empty" ? 0 : mode === "narrow" ? 719 : 520;
      const total = mode === "empty" ? 360 : mode === "shown" ? 881 : article;
      const chromeArticle = mode === "empty" ? 52 : article + 1;
      expect(samples.every(sample => Math.abs(sample.chromeX) < 1 && ((mode === "empty" && visit === 0) || Math.abs(sample.chromeAccount - account) < 1 && Math.abs(sample.chromeArticle - chromeArticle) < 1)
        && (sample.total === undefined || Math.abs(sample.account! - account) < 1 && Math.abs((sample.article ?? 0) - article) < 1
          && Math.abs(sample.total - total) < 1)), JSON.stringify({ visit, samples })).toBe(true);
      expect(samples.some(sample => sample.total !== undefined)).toBe(true);
      await page.getByRole("button", { name: "文章时间流", exact: true }).click();
      if (mode === "narrow") await expect(page.locator(".compact-workspace-navigation")).toBeVisible();
      else await expect(page.getByRole("complementary", { name: "文章时间流", exact: true })).toBeVisible();
    }
  });
  test(`keeps navigation and hide controls usable while accounts load on ${platform}`, async ({ page }) => {
    await mockAnalytics(page, platform);
    await page.addInitScript(() => {
      const internals = Reflect.get(window, "__TAURI_INTERNALS__");
      const invoke = internals.invoke;
      internals.invoke = async (command: string, args: unknown) => {
        if (command === "analytics_accounts") await new Promise<void>(resolve => Reflect.set(window, "releaseAnalyticsAccounts", resolve));
        return invoke(command, args);
      };
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/tests/workspace-resize.html?edit=1&folder=1&analytics");
    await expect(page.locator("#workspace-panels")).not.toHaveAttribute("data-sidebar-restoring", "true");
    await page.locator("#hide-sidebar").click();
    await expect(page.locator("#workspace-panels")).not.toHaveAttribute("data-sidebar-moving", "true");
    const restoreX = (await page.locator("#show-sidebar").boundingBox())!.x;
    await page.locator("#show-sidebar").click();
    await expect(page.locator("#workspace-panels")).not.toHaveAttribute("data-sidebar-restoring", "true");
    await expect(page.locator("#workspace-panels")).not.toHaveAttribute("data-sidebar-moving", "true");
    await page.getByRole("button", { name: "运营分析", exact: true }).click();
    await expect(page.locator(".analytics-workspace").getByRole("status")).toHaveText("正在读取数据…");
    await expect(page.locator(".analytics-panels")).toHaveCount(0);
    const hide = page.locator("#hide-sidebar");
    const hit = await hide.evaluate(hide => {
      const buttons = [hide, ...document.querySelectorAll('.analytics-fixed-navigation .button-strip button')];
      return buttons.length === 8 && buttons.every(button => {
        const rect = button.querySelector("svg")!.getBoundingClientRect();
        return [rect.x + 1, rect.right - 1].every(x => document.elementFromPoint(x, rect.y + rect.height / 2)?.closest("button") === button);
      });
    });
    await hide.click();
    const restore = page.locator("#show-sidebar");
    await expect(restore).toBeVisible();
    expect((await restore.boundingBox())!.x).toBeCloseTo(restoreX, 0);
    await expect(page.locator(".analytics-fixed-navigation")).not.toBeVisible();
    await restore.click();
    await expect(hide).toBeVisible();
    await page.evaluate(() => Reflect.get(window, "releaseAnalyticsAccounts")());
    await expect(page.getByRole("region", { name: "已发布文章", exact: true })).toBeVisible();
    expect(hit).toBe(true);
  });
  for (const motion of ["no-preference", "reduce"] as const) test(`keeps navigation icons mounted and unobscured through sidebar expansion with ${motion} on ${platform}`, async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await mockAnalytics(page, platform);
    await page.emulateMedia({ reducedMotion: motion });
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.goto("/tests/workspace-resize.html?edit=1&folder=1&analytics");
    for (const view of ["timeline", "analytics"]) {
      if (view === "analytics") await enterAnalyticsWithoutJump(page);
      const hide = view === "timeline" ? "hide-timeline-directory" : "hide-analytics-accounts";
      const show = view === "timeline" ? "show-timeline-directory" : "show-analytics-accounts";
      await page.locator(`#${hide}`).click();
      await expect(page.locator(view === "timeline" ? "#workspace-panels" : ".analytics-panels"))
        .not.toHaveAttribute(view === "timeline" ? "data-timeline-directory-moving" : "data-sidebar-moving", "true");
      const frames = await page.evaluate(async show => {
        const buttons = [...document.querySelectorAll<HTMLButtonElement>('[aria-label="工作区导航"] .button-strip button')]
          .filter(button => !button.closest("[inert]") && button.getBoundingClientRect().width > 0);
        const initial = buttons.map(button => button.getBoundingClientRect().x);
        const samples: { mounted: boolean; exposed: boolean; positions: number[] }[] = [];
        document.getElementById(show)!.click();
        for (let frame = 0; frame < 30; frame++) {
          await new Promise(requestAnimationFrame);
          samples.push({
            mounted: buttons.every(button => button.isConnected),
            exposed: buttons.every(button => {
              const rect = button.querySelector("svg")!.getBoundingClientRect();
              return [rect.x + 1, rect.right - 1].every(x => document.elementFromPoint(x, rect.y + rect.height / 2)?.closest("button") === button);
            }),
            positions: buttons.map((button, index) => button.getBoundingClientRect().x - initial[index]),
          });
        }
        return { count: buttons.length, samples };
      }, show);
      expect(frames.count).toBe(7);
      expect.soft(frames.samples.every(frame => frame.mounted && frame.exposed && frame.positions.every(delta => Math.abs(delta) < 1)), JSON.stringify({ view, ...frames })).toBe(true);
    }
    expect(errors).toEqual([]);
  });
  test(`keeps the analytics loading state below the titlebar on ${platform}`, async ({ page }) => {
    await mockAnalytics(page, platform);
    let release!: () => void;
    const loading = new Promise<void>(resolve => { release = resolve; });
    await page.route(/\/AnalyticsWorkspace\.tsx(?:$|\?)/, async route => {
      await loading;
      await route.continue();
    });
    await page.goto("/tests/workspace-resize.html?edit=1&folder=1&analytics");
    await page.getByRole("button", { name: "运营分析", exact: true }).click();
    const state = page.getByRole("status").filter({ hasText: "正在打开运营分析…" });
    try {
      await expect(state).toBeVisible();
      const textTop = await state.evaluate(element => {
        const range = document.createRange();
        range.selectNodeContents(element);
        return range.getBoundingClientRect().top;
      });
      const header = (await page.locator(".analytics-workbench-chrome").boundingBox())!;
      expect(textTop).toBeGreaterThanOrEqual(header.y + header.height);
    } finally {
      release();
    }
    await expect(page.getByRole("region", { name: "已发布文章", exact: true })).toBeVisible();
  });
  test(`extends the analytics boundary through the titlebar and retains its hide control on ${platform}`, async ({ page }, info) => {
    await mockAnalytics(page, platform);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/tests/workspace-resize.html?edit=1&folder=1&analytics");
    const paintedTop = (handle: Locator) => handle.evaluate(element => element.getBoundingClientRect().top + parseFloat(getComputedStyle(element, "::after").top));
    const reference = await paintedTop(page.getByRole("separator", { name: "调整文章时间流宽度", exact: true }));
    await enterAnalyticsWithoutJump(page);
    const right = page.getByRole("separator", { name: "调整文章栏宽度", exact: true });
    const articles = page.locator("#analytics-articles");
    const articleWidth = (await articles.boundingBox())!.width;
    await page.screenshot({ path: info.outputPath("titlebar-expanded.png"), clip: { x: 0, y: 0, width: 1100, height: 130 }, animations: "disabled" });
    await page.locator("#hide-analytics-accounts").click();
    await expect(page.locator(".analytics-panels")).not.toHaveAttribute("data-sidebar-moving", "true");
    const hide = page.locator("#hide-sidebar");
    await expect(hide).toBeVisible();
    await page.screenshot({ path: info.outputPath("titlebar-accounts-folded.png"), clip: { x: 0, y: 0, width: 1100, height: 130 }, animations: "disabled" });
    await hide.click({ trial: true });
    const icon = (await hide.locator("svg").boundingBox())!;
    const boundary = (await right.boundingBox())!;
    const background = await page.locator(".analytics-fixed-navigation").evaluate(element => getComputedStyle(element).backgroundColor);
    const actualTop = await paintedTop(right);
    expect(background, JSON.stringify({ background, actualTop, reference, icon, boundary })).toBe("rgba(0, 0, 0, 0)");
    expect(actualTop).toBeCloseTo(reference, 0);
    expect(icon.width).toBe(18);
    expect(icon.height).toBe(18);
    expect(icon.x + icon.width).toBeLessThan(boundary.x);
    expect(await page.evaluate(point => document.elementFromPoint(point.x, point.y)?.closest("button")?.id,
      { x: icon.x + 9, y: icon.y + 9 })).toBe("hide-sidebar");
    expect(await page.evaluate(point => document.elementFromPoint(point.x, point.y)?.closest('[role="separator"]')?.getAttribute("aria-label"),
      { x: boundary.x + boundary.width / 2, y: icon.y + 9 })).toBe("调整文章栏宽度");
    await page.mouse.move(boundary.x + boundary.width / 2, icon.y + 9);
    await page.mouse.down();
    await page.mouse.move(boundary.x + boundary.width / 2 + 48, icon.y + 9, { steps: 8 });
    await page.mouse.up();
    expect((await articles.boundingBox())!.width).toBeCloseTo(articleWidth + 48, 0);
    const dragCalls = () => page.evaluate(() => Reflect.get(window, "analyticsRequests").filter(([command]: [string]) => command === "plugin:window|start_dragging").length);
    const before = await dragCalls();
    await page.mouse.click((await right.boundingBox())!.x + 100, icon.y + 9);
    expect(await dragCalls()).toBe(before + 1);
    await hide.click();
    await expect(page.locator(".analytics-panels")).not.toHaveAttribute("data-sidebar-moving", "true");
    await expect(page.locator("#show-sidebar")).toBeVisible();
    await page.locator("#show-sidebar").click();
    await expect(hide).toBeVisible();
    await expect(page.locator("#show-analytics-accounts")).toBeVisible();
    await expect.poll(async () => (await page.locator("#analytics-accounts").boundingBox())!.width).toBe(0);
  });
  test(`shows an intact restore icon without clipped navigation remnants on ${platform}`, async ({ page }, info) => {
    await mockAnalytics(page, platform);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/tests/workspace-resize.html?edit=1&folder=1&analytics");
    await page.locator("#hide-sidebar").click();
    await expect(page.locator("#workspace-panels")).not.toHaveAttribute("data-sidebar-moving", "true");
    const reference = (await page.locator("#show-sidebar svg").boundingBox())!;
    await page.locator("#show-sidebar").click();
    await expect(page.locator("#workspace-panels")).not.toHaveAttribute("data-sidebar-moving", "true");
    await enterAnalyticsWithoutJump(page);
    for (let attempt = 0; attempt < 2; attempt++) {
      await page.locator("#hide-sidebar").click();
      await expect(page.locator(".analytics-panels")).not.toHaveAttribute("data-sidebar-moving", "true");
      const restore = page.locator("#show-sidebar");
      await expect(restore).toBeVisible();
      const icon = (await restore.locator("svg").boundingBox())!;
      const button = (await restore.boundingBox())!;
      if (attempt === 0) await page.screenshot({ path: info.outputPath("restore-icon.png"), clip: { x: 0, y: 0, width: 340, height: 80 }, animations: "disabled" });
      expect(icon.width).toBe(18);
      expect(icon.height).toBe(18);
      expect(icon.x).toBeCloseTo(reference.x, 0);
      expect(icon.y).toBeCloseTo(reference.y, 0);
      expect(button.x).toBeGreaterThanOrEqual(platform === "MacIntel" ? 80 : 0);
      expect(icon.x).toBeGreaterThanOrEqual(platform === "MacIntel" ? 80 : 0);
      expect(icon.x).toBeGreaterThanOrEqual(button.x);
      expect(icon.x + icon.width).toBeLessThanOrEqual(button.x + button.width);
      await expect(page.locator(".analytics-fixed-navigation")).not.toBeVisible();
      const point = { x: icon.x + icon.width / 2, y: icon.y + icon.height / 2 };
      expect(await page.evaluate(point => document.elementFromPoint(point.x, point.y)?.closest("button")?.id, point)).toBe("show-sidebar");
      await restore.click();
      await expect(page.locator("#hide-sidebar")).toBeVisible();
      await expect(page.locator(".analytics-fixed-navigation")).toBeVisible();
    }
  });
  test(`keeps an unsaved account draft when window resizing hides its sidebar on ${platform}`, async ({ page }) => {
    await mockAnalytics(page, platform);
    await page.addInitScript(() => {
      localStorage.setItem("analytics-account-width", "365");
      localStorage.setItem("analytics-article-width", "480");
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/tests/workspace-resize.html?edit=1&folder=1&analytics");
    await enterAnalyticsWithoutJump(page);
    await page.getByRole("button", { name: "新建公众号", exact: true }).click();
    const draft = page.getByRole("textbox", { name: "公众号名称", exact: true });
    await draft.fill("保存前的公众号");
    const creations = () => page.evaluate(() => Reflect.get(window, "analyticsRequests").filter(([command]: [string]) => command === "analytics_create_account").length);
    const before = await creations();
    await page.setViewportSize({ width: 1000, height: 760 });
    await expect.poll(async () => (await page.locator("#analytics-accounts").boundingBox())!.width).toBe(0);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    expect(await creations()).toBe(before);
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect(draft).toBeVisible();
    await expect(draft).toHaveValue("保存前的公众号");
    expect(await creations()).toBe(before);
    await draft.press("Escape");
    await expect(draft).toHaveCount(0);
  });
  test(`retains account focus, scrolling and layout while switching on ${platform}`, async ({ page }) => {
    await mockAnalytics(page, platform);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width: 1440, height: 760 });
    await page.goto("/tests/workspace-resize.html?edit=1&folder=1&analytics&manyAnalytics");
    await enterAnalyticsWithoutJump(page);
    const scroll = page.locator(".analytics-account-column .explorer-scroll");
    for (const name of ["公众号 39", "公众号 38"]) {
      const row = page.getByRole("button", { name, exact: true });
      await row.focus();
      const before = await scroll.evaluate(element => element.scrollTop);
      expect(before).toBeGreaterThan(0);
      await row.evaluate(element => Reflect.set(window, "focusedAccountRow", element));
      await page.keyboard.press("Enter");
      await expect(row).toHaveAttribute("aria-current", "true");
      await expect(row).toBeFocused();
      expect(await row.evaluate(element => element === Reflect.get(window, "focusedAccountRow"))).toBe(true);
      expect(await scroll.evaluate(element => element.scrollTop)).toBe(before);
    }
    await page.getByRole("button", { name: /^导入状态：/ }).click();
    const panel = page.getByRole("dialog", { name: "文章筛选" });
    await panel.getByRole("radio", { name: "D7", exact: true }).click();
    await panel.getByRole("radio", { name: "未导入", exact: true }).click();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("button", { name: "导入状态：D7 未导入", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "公众号 39", exact: true }).click();
    await expect(page.getByRole("button", { name: "导入状态：全部文章", exact: true })).toBeVisible();
  });
  test(`matches timeline controls and both sidebar resize modes on ${platform}`, async ({ page }, info) => {
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await mockAnalytics(page, platform);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto("/tests/workspace-resize.html?edit=1&folder=1&analytics");
    await expect(page.locator("#workspace-panels")).not.toHaveAttribute("data-sidebar-restoring", "true");
    await expect(page.locator("#timeline-row-resize")).toBeVisible();
    const appearance = (control: Locator) => control.evaluate(element => {
      const style = getComputedStyle(element);
      const svg = element.querySelector("svg")!;
      return { width: style.width, height: style.height, margin: style.margin, padding: style.padding,
        color: style.color, radius: style.borderRadius, svg: [svg.getAttribute("width"), svg.getAttribute("height"), svg.getAttribute("stroke-width")] };
    });
    const timelineToggle = page.locator("#hide-timeline-directory");
    await expect(timelineToggle).toBeVisible();
    const toggleStyle = await appearance(timelineToggle);
    const timelineArticle = page.getByRole("complementary", { name: "文章时间流", exact: true });
    const timelineWidth = (await timelineArticle.boundingBox())!.width;
    await timelineToggle.focus();
    await page.keyboard.press("Enter");
    await expect(page.locator("#show-timeline-directory")).toBeFocused();
    await expect.poll(async () => Math.abs((await timelineArticle.boundingBox())!.width - timelineWidth)).toBeLessThan(2);
    const restoreStyle = await appearance(page.locator("#show-timeline-directory"));
    await page.locator("#show-timeline-directory").click();
    await enterAnalyticsWithoutJump(page);
    const account = page.locator("#analytics-accounts");
    const articles = page.locator("#analytics-articles");
    await expect(page.locator("#hide-analytics-accounts")).toBeVisible();
    expect(await appearance(page.locator("#hide-analytics-accounts"))).toEqual(toggleStyle);
    const originalArticle = (await articles.boundingBox())!.width;
    await page.locator("#hide-analytics-accounts").focus();
    await page.keyboard.press("Enter");
    await expect(page.locator("#show-analytics-accounts")).toBeFocused();
    expect(await appearance(page.locator("#show-analytics-accounts"))).toEqual(restoreStyle);
    await expect.poll(async () => (await account.boundingBox())!.width).toBe(0);
    expect((await articles.boundingBox())!.width).toBeCloseTo(originalArticle, 0);
    for (const name of ["内容目录", "文章时间流", "运营分析"]) await expect(page.getByRole("button", { name, exact: true })).toHaveCount(1);
    await page.locator("#hide-sidebar").focus();
    await page.keyboard.press("Enter");
    await expect(page.locator("#show-sidebar")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.locator("#hide-sidebar")).toBeFocused();
    await expect.poll(async () => (await account.boundingBox())!.width).toBe(0);
    const right = page.getByRole("separator", { name: "调整文章栏宽度", exact: true });
    await resize(page, right, 80, -5);
    expect((await articles.boundingBox())!.width).toBeCloseTo(originalArticle + 80, 0);
    expect(await page.evaluate(() => localStorage.getItem("analytics-account-mode"))).toBe('"manual"');
    await page.locator("#show-analytics-accounts").focus();
    await page.keyboard.press("Enter");
    await expect(page.locator("#hide-analytics-accounts")).toBeFocused();
    const articleBefore = (await articles.boundingBox())!.width;
    const accountBefore = (await account.boundingBox())!.width;
    await resize(page, page.getByRole("separator", { name: "调整公众号栏宽度", exact: true }), 48, 5);
    expect((await account.boundingBox())!.width).toBeCloseTo(accountBefore + 48, 0);
    expect((await articles.boundingBox())!.width).toBeCloseTo(articleBefore, 0);
    await resize(page, right, -450);
    await expect.poll(async () => (await account.boundingBox())!.width).toBe(0);
    expect((await articles.boundingBox())!.width).toBeGreaterThanOrEqual(415);
    expect(await page.evaluate(() => localStorage.getItem("analytics-account-mode"))).toBe('"auto"');
    const autoWidth = (await articles.boundingBox())!.width;
    await page.getByRole("button", { name: "文章时间流", exact: true }).click();
    await page.getByRole("button", { name: "运营分析", exact: true }).click();
    await expect(articles).toBeVisible();
    await expect.poll(async () => (await account.boundingBox())!.width).toBe(0);
    await expect.poll(async () => Math.abs((await articles.boundingBox())!.width - autoWidth)).toBeLessThan(2);
    await resize(page, right, 450);
    await expect(page.locator("#hide-analytics-accounts")).toBeVisible();
    expect((await account.boundingBox())!.width).toBeCloseTo(accountBefore + 48, 0);
    const saved = await page.evaluate(() => [Number(localStorage.getItem("analytics-account-width")), Number(localStorage.getItem("analytics-article-width"))]);
    await page.reload();
    await page.getByRole("button", { name: "运营分析", exact: true }).click();
    await expect(account).toBeVisible();
    await expect(articles).toBeVisible();
    await expect.poll(async () => Math.abs((await account.boundingBox())!.width - saved[0])).toBeLessThan(2);
    await expect.poll(async () => Math.abs((await articles.boundingBox())!.width - saved[1])).toBeLessThan(2);
    await page.screenshot({ path: info.outputPath("sidebar-parity-expanded.png"), animations: "disabled" });
    expect(errors).toEqual([]);
  });
  test(`keeps article width through reversed folds and early keyboard resize on ${platform}`, async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await mockAnalytics(page, platform);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/tests/workspace-resize.html?edit=1&folder=1&analytics");
    await enterAnalyticsWithoutJump(page);
    const originalArticle = (await page.locator("#analytics-articles").boundingBox())!.width;
    const originalAccount = (await page.locator("#analytics-accounts").boundingBox())!.width;
    await page.clock.install();
    await page.clock.pauseAt(new Date(Date.now() + 1000));
    await holdAnalyticsMotion(page, "hide-analytics-accounts");
    await page.evaluate(width => {
      const animations = [...document.querySelectorAll(".analytics-panels > [data-panel], #analytics-accounts")]
        .flatMap(panel => panel.getAnimations());
      for (let step = 1; step < 100; step++) {
        for (const animation of animations) animation.currentTime = Number(animation.effect!.getTiming().duration) * step / 100;
        const current = document.getElementById("analytics-accounts")!.getBoundingClientRect().width;
        if (current > 50 && current < width - 20) {
          document.getElementById("show-analytics-accounts")!.click();
          return;
        }
      }
      throw new Error("未观察到可反转的公众号栏折叠位置");
    }, originalAccount);
    await finishAnalyticsMotion(page);
    await expect(page.locator(".analytics-panels")).not.toHaveAttribute("data-sidebar-moving", "true");
    expect((await page.locator("#analytics-articles").boundingBox())!.width).toBeCloseTo(originalArticle, 0);
    expect((await page.locator("#analytics-accounts").boundingBox())!.width).toBeCloseTo(originalAccount, 0);
    expect(await page.evaluate(() => Number(localStorage.getItem("analytics-article-width")))).toBeCloseTo(originalArticle, 0);
    await holdAnalyticsMotion(page, "hide-sidebar");
    await finishAnalyticsMotion(page);
    await holdAnalyticsMotion(page, "show-sidebar");
    const blocked = await page.evaluate(minimum => {
      const animations = [...document.querySelectorAll(".analytics-panels > [data-panel], #analytics-accounts")]
        .flatMap(panel => panel.getAnimations());
      for (let step = 1; step < 100; step++) {
        for (const animation of animations) animation.currentTime = Number(animation.effect!.getTiming().duration) * step / 100;
        const account = document.getElementById("analytics-accounts")!.getBoundingClientRect().width;
        if (account <= 30 || account >= minimum - 10) continue;
        const handle = document.getElementById("resize-analytics-accounts")!;
        handle.focus({ preventScroll: true });
        const key = new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true });
        handle.dispatchEvent(key);
        handle.dispatchEvent(new KeyboardEvent("keyup", { key: "ArrowRight", bubbles: true }));
        return key.defaultPrevented;
      }
      throw new Error("未观察到小于拖动下限的键盘调整位置");
    }, platform === "MacIntel" ? 300 : 192);
    expect(blocked).toBe(true);
    await finishAnalyticsMotion(page);
    await expect(page.locator(".analytics-panels")).not.toHaveAttribute("data-sidebar-moving", "true");
    expect((await page.locator("#analytics-articles").boundingBox())!.width).toBeCloseTo(originalArticle, 0);
    expect(errors).toEqual([]);
  });
  for (const motion of ["no-preference", "reduce"] as const) {
    test(`preserves article width while folding only accounts with ${motion} motion on ${platform}`, async ({ page }) => {
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      await mockAnalytics(page, platform);
      await page.emulateMedia({ reducedMotion: motion });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto("/tests/workspace-resize.html?edit=1&folder=1&analytics");
      await enterAnalyticsWithoutJump(page);
      const articleWidth = (await page.locator("#analytics-articles").boundingBox())!.width;
      const accountWidth = (await page.locator("#analytics-accounts").boundingBox())!.width;
      const navX = await page.locator(".analytics-fixed-navigation button").first().evaluate(element => element.getBoundingClientRect().x);
      const closing = await sampleNavigationMotion(page, "hide-analytics-accounts");
      expect(closing.some(frame => frame.account > 2 && frame.account < accountWidth - 2 && frame.animating)).toBe(motion === "no-preference");
      expect(closing.every(frame => Math.abs(frame.article - articleWidth) < 2), JSON.stringify(closing)).toBe(true);
      expect(closing.at(-1)!.account).toBe(0);
      expect(closing.every(frame => Math.abs(frame.navX - navX) < 2)).toBe(true);
      await expect(page.locator("#show-analytics-accounts")).toBeFocused();
      const opening = await sampleNavigationMotion(page, "show-analytics-accounts");
      expect(opening.some(frame => frame.account > 2 && frame.account < accountWidth - 2 && frame.animating)).toBe(motion === "no-preference");
      expect(opening.every(frame => Math.abs(frame.article - articleWidth) < 2), JSON.stringify(opening)).toBe(true);
      expect(opening.at(-1)!.account).toBeCloseTo(accountWidth, 0);
      expect(opening.every(frame => Math.abs(frame.navX - navX) < 2)).toBe(true);
      expect(errors).toEqual([]);
    });
  }
}

for (const platform of ["Win32", "MacIntel"]) {
  for (const motion of ["no-preference", "reduce"] as const) {
    test(`animates analytics sidebar toggles with ${motion} motion on ${platform}`, async ({ page }) => {
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      await mockAnalytics(page, platform);
      await page.emulateMedia({ reducedMotion: motion });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto("/tests/workspace-resize.html?edit=1&folder=1&analytics");
      await enterAnalyticsWithoutJump(page);
      const articles = page.getByRole("region", { name: "已发布文章" });
      await expect.poll(async () => (await articles.boundingBox())!.width).toBeGreaterThan(415);
      const widths = await page.locator("#analytics-accounts, #analytics-articles")
        .evaluateAll(panels => panels.map(panel => panel.getBoundingClientRect().width));
      const total = widths.reduce((sum, width) => sum + width, 0);
      const closing = await sampleNavigationMotion(page, "hide-sidebar");
      expect(closing.some(sample => sample.animating && sample.width > 2 && sample.width < total - 2)).toBe(motion === "no-preference");
      expect(closing.at(-1)!.width).toBe(0);
      expect(closing.at(-1)!.chrome).toBe(0);
      expect(closing.filter(sample => sample.width > 100).every(sample => Math.abs(sample.chrome - sample.width - 1) < 3), JSON.stringify(closing)).toBe(true);
      await expect(page.getByRole("button", { name: "显示左侧栏", exact: true })).toBeVisible();
      if (platform === "MacIntel") expect((await page.locator("#show-sidebar").boundingBox())!.x).toBeGreaterThanOrEqual(80);
      const opening = await sampleNavigationMotion(page, "show-sidebar");
      expect(opening.some(sample => sample.animating && sample.width > 2 && sample.width < total - 2)).toBe(motion === "no-preference");
      expect(opening.at(-1)!.width).toBeCloseTo(total, 0);
      expect(opening.at(-1)!.chrome).toBeCloseTo(total + 1, 0);
      expect(opening.filter(sample => sample.width > 100).every(sample => Math.abs(sample.chrome - sample.width - 1) < 3), JSON.stringify(opening)).toBe(true);
      expect(await page.locator("#analytics-accounts, #analytics-articles")
        .evaluateAll(panels => panels.map(panel => panel.getBoundingClientRect().width))).toEqual(widths);
      await expect(page.locator(".analytics-panels")).not.toHaveAttribute("data-sidebar-moving", "true");
      // Dragging stays directly attached to the pointer after the transition ends.
      const handle = page.getByRole("separator", { name: "调整文章栏宽度", exact: true });
      await resize(page, handle, 40);
      expect((await articles.boundingBox())!.width).toBeGreaterThan(widths[1] + 30);
      expect(errors).toEqual([]);
    });
  }

  test(`takes over an analytics divider at its animated position on ${platform}`, async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await mockAnalytics(page, platform);
    await page.addInitScript(() => {
      localStorage.setItem("analytics-account-width", "430");
      localStorage.setItem("analytics-article-width", "600");
    });
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto("/tests/workspace-resize.html?edit=1&folder=1&analytics");
    await enterAnalyticsWithoutJump(page);
    await sampleNavigationMotion(page, "hide-sidebar");
    await holdAnalyticsExpansion(page);
    const drag = await page.evaluate(async () => {
      const account = document.getElementById("analytics-accounts")!;
      const article = document.getElementById("analytics-articles")!;
      const animations = [...document.querySelectorAll(".analytics-panels > [data-panel], #analytics-accounts")]
        .flatMap(panel => panel.getAnimations());
      for (let step = 1; step < 100; step++) {
        for (const animation of animations) animation.currentTime = Number(animation.effect!.getTiming().duration) * step / 100;
        const before = [account.getBoundingClientRect().width, article.getBoundingClientRect().width];
        if (before[0] < 310 || before[1] > 540) continue;
        const handle = document.querySelector<HTMLElement>('[aria-label="调整文章栏宽度"]')!;
        const bounds = handle.getBoundingClientRect();
        const point = { bubbles: true, cancelable: true, pointerId: 1, pointerType: "mouse", button: 0, buttons: 1, clientX: bounds.x + bounds.width / 2, clientY: bounds.y + 200 };
        handle.dispatchEvent(new PointerEvent("pointerdown", point));
        return { before, point };
      }
      throw new Error("未观察到可拖动的动画中间位置");
    });
    await page.clock.runFor(16);
    await page.evaluate(point => document.dispatchEvent(new PointerEvent("pointermove", { ...point, clientX: point.clientX + 10 })), drag.point);
    await page.clock.runFor(16);
    const after = await page.locator("#analytics-accounts, #analytics-articles")
      .evaluateAll(panels => panels.map(panel => panel.getBoundingClientRect().width));
    await page.evaluate(point => document.dispatchEvent(new PointerEvent("pointerup", { ...point, buttons: 0 })), drag.point);
    expect(after[0]).toBeCloseTo(drag.before[0], 0);
    expect(after[1]).toBeCloseTo(drag.before[1] + 10, 0);
    await expect(page.locator(".analytics-panels")).not.toHaveAttribute("data-sidebar-moving", "true");
    expect(errors).toEqual([]);
  });

  test(`keeps an early analytics expansion intact below resize limits on ${platform}`, async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await mockAnalytics(page, platform);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/tests/workspace-resize.html?edit=1&folder=1&analytics");
    await enterAnalyticsWithoutJump(page);
    const widths = await page.locator("#analytics-accounts, #analytics-articles")
      .evaluateAll(panels => panels.map(panel => panel.getBoundingClientRect().width));
    expect(widths).toHaveLength(2);
    await sampleNavigationMotion(page, "hide-sidebar");
    await holdAnalyticsExpansion(page);
    const early = await page.evaluate(async minimum => {
      const account = document.getElementById("analytics-accounts")!;
      const article = document.getElementById("analytics-articles")!;
      const animations = [...document.querySelectorAll(".analytics-panels > [data-panel], #analytics-accounts")]
        .flatMap(panel => panel.getAnimations());
      for (let step = 1; step < 100; step++) {
        for (const animation of animations) animation.currentTime = Number(animation.effect!.getTiming().duration) * step / 100;
        const width = account.getBoundingClientRect().width;
        if (width < 50 || width >= minimum - 10) continue;
        const handle = document.querySelector<HTMLElement>('[aria-label="调整公众号栏宽度"]')!;
        const bounds = handle.getBoundingClientRect();
        const point = { bubbles: true, cancelable: true, pointerId: 1, pointerType: "mouse", button: 0, buttons: 1, clientX: bounds.x + bounds.width / 2, clientY: bounds.y + 200 };
        const down = new PointerEvent("pointerdown", point);
        handle.dispatchEvent(down);
        const unchanged = account.getBoundingClientRect().width === width;
        document.dispatchEvent(new PointerEvent("pointermove", { ...point, clientX: point.clientX + 10 }));
        document.dispatchEvent(new PointerEvent("pointerup", { ...point, buttons: 0 }));
        const animating = [...account.getAnimations(), ...article.getAnimations()].length > 0;
        return { prevented: down.defaultPrevented, unchanged, animating };
      }
      throw new Error("未观察到小于拖动下限的展开位置");
    }, platform === "MacIntel" ? 300 : 192);
    expect(early).toEqual({ prevented: true, unchanged: true, animating: true });
    await finishAnalyticsMotion(page);
    await expect(page.locator(".analytics-panels")).not.toHaveAttribute("data-sidebar-moving", "true");
    expect(await page.locator("#analytics-accounts, #analytics-articles")
      .evaluateAll(panels => panels.map(panel => panel.getBoundingClientRect().width))).toEqual(widths);
    expect(errors).toEqual([]);
  });
}

for (const platform of ["Win32", "MacIntel"]) test(`keeps analytics navigation and resizing consistent on ${platform}`, async ({ page }, info) => {
  await mockAnalytics(page, platform);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/tests/workspace-resize.html?edit=1&folder=1&analytics");
  await expect(page.locator(".timeline-fixed-navigation")).toBeVisible();
  const iconStyle = async () => page.getByRole("button", { name: "运营分析", exact: true }).evaluate(node => {
    const style = getComputedStyle(node);
    return { width: style.width, height: style.height, margin: style.margin, gap: getComputedStyle(node.parentElement!).gap };
  });
  const originalStyle = await iconStyle();
  await enterAnalyticsWithoutJump(page);
  const account = page.getByRole("complementary", { name: "公众号", exact: true });
  const articles = page.getByRole("region", { name: "已发布文章" });
  const report = page.getByRole("region", { name: "运营报表" });
  await expect(articles.getByRole("button", { name: "窗口缩放中的文章" })).toBeVisible();
  await expect.poll(async () => (await articles.boundingBox())!.width).toBeGreaterThanOrEqual(415);
  expect((await account.boundingBox())!.width).toBeGreaterThanOrEqual(platform === "MacIntel" ? 299 : 247);
  expect(await iconStyle()).toEqual(originalStyle);
  await page.getByRole("button", { name: "文章时间流", exact: true }).click();
  await expect(page.locator("#workspace-panels")).not.toHaveAttribute("data-sidebar-moving", "true");
  await enterAnalyticsWithoutJump(page);
  const accountHandle = page.getByRole("separator", { name: "调整公众号栏宽度" });
  const articleHandle = page.getByRole("separator", { name: "调整文章栏宽度" });
  const accountBefore = (await account.boundingBox())!.width;
  const originalArticleWidth = (await articles.boundingBox())!.width;
  await resize(page, accountHandle, 44, 5);
  expect((await account.boundingBox())!.width).toBeGreaterThan(accountBefore + 30);
  expect((await articles.boundingBox())!.width).toBeCloseTo(originalArticleWidth, -1);
  await accountHandle.focus();
  await page.keyboard.press("ArrowLeft");
  expect((await account.boundingBox())!.width).toBeLessThan(accountBefore + 44);
  const articleBefore = (await articles.boundingBox())!.width;
  await resize(page, articleHandle, 48, -5);
  expect((await articles.boundingBox())!.width).toBeGreaterThan(articleBefore + 35);
  const saved = await page.evaluate(() => [localStorage.getItem("analytics-account-width"), localStorage.getItem("analytics-article-width")]);
  expect(saved.every(value => Number(value) > 0)).toBe(true);
  const hide = page.getByRole("button", { name: "隐藏左侧栏", exact: true });
  await hide.focus();
  await page.keyboard.press("Enter");
  const show = page.getByRole("button", { name: "显示左侧栏", exact: true });
  await expect(show).toBeFocused();
  if (platform === "MacIntel") expect((await show.boundingBox())!.x).toBeGreaterThanOrEqual(80);
  await expect(account).not.toBeVisible();
  await expect(articles).not.toBeVisible();
  await expect.poll(async () => (await report.boundingBox())!.width).toBeGreaterThan(1400);
  expect(await page.evaluate(() => [localStorage.getItem("analytics-account-width"), localStorage.getItem("analytics-article-width")])).toEqual(saved);
  await page.keyboard.press("Enter");
  await expect(hide).toBeFocused();
  await expect(account).toBeVisible();
  await expect(articles.getByRole("button", { name: "窗口缩放中的文章" })).toBeVisible();
  await expect.poll(async () => Math.abs((await account.boundingBox())!.width - Number(saved[0]))).toBeLessThan(2);
  await expect.poll(async () => Math.abs((await articles.boundingBox())!.width - Number(saved[1]))).toBeLessThan(2);
  await expect(articles.getByRole("button", { name: /^导入状态：/ }).locator("svg")).toBeVisible();
  const filterBox = (await articles.getByRole("button", { name: /^导入状态：/ }).boundingBox())!;
  const headingBox = (await articles.locator("header").boundingBox())!;
  expect(filterBox.x + filterBox.width).toBeLessThanOrEqual(headingBox.x + headingBox.width);
  await page.screenshot({ path: info.outputPath("analytics-restored-layout.png"), animations: "disabled" });
  await page.getByRole("button", { name: "文章时间流", exact: true }).click();
  await page.getByRole("button", { name: "运营分析", exact: true }).click();
  await expect(account).toBeVisible();
  await expect.poll(async () => Math.abs((await account.boundingBox())!.width - Number(saved[0]))).toBeLessThan(5);
  await expect.poll(async () => Math.abs((await articles.boundingBox())!.width - Number(saved[1]))).toBeLessThan(5);
  await page.setViewportSize({ width: 960, height: 740 });
  await expect(report).toBeVisible();
  await expect.poll(async () => (await articles.boundingBox())!.width).toBeGreaterThanOrEqual(415);
  await expect(account).not.toBeVisible();
  await expect(page.getByRole("button", { name: "展开公众号栏", exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(960);
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await expect(accountHandle).toHaveCount(0);
  await expect(articleHandle).toBeVisible();
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(accountHandle).toBeVisible();
  await expect.poll(async () => Math.abs((await account.boundingBox())!.width - Number(saved[0]))).toBeLessThan(2);
  await expect.poll(async () => Math.abs((await articles.boundingBox())!.width - Number(saved[1]))).toBeLessThan(2);
  expect(await page.evaluate(() => [localStorage.getItem("analytics-account-width"), localStorage.getItem("analytics-article-width")])).toEqual(saved);
});

for (const platform of ["Win32", "MacIntel"]) test(`restores and resizes an empty analytics sidebar on ${platform}`, async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await mockAnalytics(page, platform);
  await page.addInitScript(() => {
    localStorage.setItem("analytics-account-width", "367");
    localStorage.setItem("analytics-article-width", "480");
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/tests/workspace-resize.html?edit=1&folder=1&analytics&emptyAnalytics");
  await page.getByRole("button", { name: "运营分析", exact: true }).click();
  const account = page.getByRole("complementary", { name: "公众号", exact: true });
  await expect.poll(async () => Math.abs((await account.boundingBox())!.width - 367)).toBeLessThan(2);
  const handle = page.getByRole("separator", { name: "调整公众号栏宽度" });
  const bounds = (await handle.boundingBox())!;
  await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + 200);
  await page.mouse.down();
  await page.mouse.move(bounds.x + bounds.width / 2 + 50, bounds.y + 200, { steps: 8 });
  expect((await account.boundingBox())!.width).toBeCloseTo(417, 0);
  expect((await page.locator(".analytics-account-chrome-clip").boundingBox())!.width).toBeCloseTo((await account.boundingBox())!.width, 0);
  await page.mouse.up();
  await expect.poll(() => page.evaluate(() => Number(localStorage.getItem("analytics-account-width")))).toBeGreaterThan(400);
  const saved = await page.evaluate(() => localStorage.getItem("analytics-account-width"));
  await page.getByRole("button", { name: "隐藏左侧栏", exact: true }).click();
  await expect(account).not.toBeVisible();
  await page.getByRole("button", { name: "显示左侧栏", exact: true }).click();
  await expect.poll(async () => Math.abs((await account.boundingBox())!.width - Number(saved))).toBeLessThan(2);
  await expect(page.getByRole("button", { name: "新建公众号" })).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("analytics-article-width"))).toBe("480");
  await page.setViewportSize({ width: 1000, height: 740 });
  await expect(account).toBeVisible();
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect.poll(async () => Math.abs((await account.boundingBox())!.width - Number(saved))).toBeLessThan(2);
  expect(errors).toEqual([]);
});
