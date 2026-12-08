import { expect, test, type Locator } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    const publication = { id: "pub1", accountId: "account1", entryId: "resize", publishedTitle: "窗口缩放中的文章",
      publishedUrl: "https://mp.weixin.qq.com/s/analytics-fixture", publishedOn: "2026-11-14", identityRevision: 1 };
    const batch = { id: "import1", title: "窗口缩放中的文章", accountId: "account1", publicationId: null,
      sourceName: "报表.xls", importedAt: 1794800100000, status: "pending", dailyStart: "2026-11-14", dailyEnd: "2026-11-15", reportType: "wechat_article" };
    const report = { title: batch.title, template: "wechat_article_detail_v1",
      summary: { period: null, data: { read_users: 482, favorite_users: 0, follow_users: 11, completion_rate: .209544 } },
      conversion: { period: null, data: { delivered_users: 1691, message_read_users: 82 } },
      daily: { period: { start: "2026-11-14", end: "2026-11-15" }, data: [] }, audiences: {} };
    const richReport = location.search.includes("richReport");
    if (richReport) {
      Object.assign(report.summary.data, { read_users: 6828, read_count: 9014, average_read_seconds: 85.8,
        completion_rate: .3, follow_users: 249, listen_users: 303, share_users: 2150, like_users: 172,
        wow_users: 116, reward_cents: 0, comments: 2, favorite_users: 734 });
      Object.assign(report.audiences, {
        gender: { period: null, data: { 男: { ratio: .8716 }, 女: { ratio: .1127 }, 未知: { ratio: .0157 } } },
        age: { period: null, data: { "18岁以下": { ratio: .0068 }, "18-25岁": { ratio: .1382 },
          "26-35岁": { ratio: .3835 }, "36-45岁": { ratio: .3117 }, "46-60岁": { ratio: .1223 }, "60岁以上": { ratio: .0321 }, 未知: { ratio: .0054 } } },
        region: { period: null, data: { 广东省: { ratio: .2067 }, 浙江: { ratio: .0805 }, 江苏省: { ratio: .0623 },
          上海市: { ratio: .0608 }, 北京市: { ratio: .0608 }, 四川省: { ratio: .0562 }, 福建省: { ratio: .0456 },
          台湾: { ratio: 0 }, 海外: { ratio: .01 }, 未知: { ratio: .16 } } },
      });
      Object.assign(report.conversion.data, { delivered_users: 22000, message_read_users: 658, first_share_users: 129,
        total_share_users: 2150, share_read_users: 1118 });
      Object.assign(report, { conversion: { ...report.conversion,
        data: Object.fromEntries(Object.entries(report.conversion.data).sort(([a], [b]) => a.localeCompare(b))) } });
    }
    const dailyRows = location.search.includes("sourceShares") ? [
      { date: "2026-11-14", source: "", pending: [], metrics: { read_users: 108 } },
      { date: "2026-11-14", source: "推荐", pending: [], metrics: { read_users: 80, share_users: 0 } },
      { date: "2026-11-15", source: "推荐", pending: [], metrics: { read_users: 40, share_users: 6 } },
    ] : location.search.includes("sparseReport") ? [
      { date: "2026-11-14", source: "", pending: [], metrics: { read_users: 108, share_users: 10 } },
      { date: "2026-11-14", source: "推荐", pending: [], metrics: { read_users: 80 } },
      { date: "2026-11-15", source: "", pending: [], metrics: { read_count: 222, share_users: 4 } },
    ] : richReport ? Array.from({ length: 7 }, (_, index) => {
      const date = `2026-11-${14 + index}`;
      return ["", "推荐", "聊天会话", "朋友圈", "公众号消息", "搜一搜"].map((source, channel) => ({
        date, source, pending: [], metrics: { read_users: Math.max(0, 900 - index * 110 - channel * 100),
          read_count: 1200 - index * 100, share_users: Math.max(0, 200 - index * 35) },
      }));
    }).flat() : [{ date: "2026-11-14", source: "", pending: [], metrics: { read_users: 108 } }];
    const overview = { coverage: { publications: 2, imported: 1, mature: 2, unknownDate: 0,
      comparableReadUsers: 0, comparableReadCount: 0, readUsersMedian: null, messageReadRate: null, followsPerThousand: null },
      trends: [], publishCounts: [], sources: [] };
    const imports = location.search.includes("batchFixtures") ? [batch, { ...batch, id: "import2", sourceName: "第二份报表.xls" }] : [batch];
    const collectionFixture = location.search.includes("collectionFixture");
    const unboundFixture = location.search.includes("unboundFixture");
    let imported = false;
    let failCollection = location.search.includes("failCollection");
    let failNextPage = location.search.includes("failNextPage");
    let collected = false;
    const matched = new Set<unknown>();
    const accounts = [{ id: "account1", name: "测试公众号" }, { id: "account2", name: "另一个公众号" }];
    Reflect.set(window, "analyticsRequests", []);
    Object.assign(window, {
      __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
        transformCallback: () => 1,
        invoke: async (command: string, args: Record<string, unknown>) => {
          if (command.startsWith("analytics_")) Reflect.get(window, "analyticsRequests").push([command, args]);
          switch (command) {
            case "analytics_accounts": return accounts;
            case "analytics_create_account": {
              const account = { id: "new-account", name: String(args.name) }; accounts.push(account); return account;
            }
            case "analytics_published_articles": {
              const filter = args.filter as { window: number; imported: boolean } | undefined;
              const matches = (row: { importedWindows: number[] }) => !filter || row.importedWindows.includes(filter.window) === filter.imported;
              if (location.search.includes("infinite") && args.accountId === "account1") {
                if (Number(args.offset) > 0 && failNextPage) { failNextPage = false; throw new Error("读取下一批失败"); }
                const batch = Array.from({ length: 125 }, (_, index) => ({ entryId: `stream-${index}`, title: `流式文章 ${index + 1}`,
                  publishedOn: "2026-11-14", publicationId: null, hasReport: false,
                  importedWindows: location.search.includes("importFilter") ? [
                    ...(index >= 60 ? [1] : []), ...(index % 2 === 0 ? [7] : []), ...(index % 3 === 0 ? [29] : []),
                  ] : [], preview: { summary: "文章摘要", image: null, tags: [] } })).filter(matches).slice(Number(args.offset), Number(args.offset) + 50);
                if (location.search.includes("holdNextPage") && Number(args.offset) > 0) {
                  await new Promise<void>(resolve => Reflect.set(window, "releaseArticlePage", resolve));
                }
                return batch;
              }
              return (args.accountId === "account1" ? [
              { entryId: "resize", title: batch.title, preview: { summary: "文章摘要", image: location.search.includes("markerCover")
                ? 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="90" height="90"><rect width="90" height="90" fill="gray"/></svg>' : null, tags: [] },
                publishedOn: "2026-11-14", publicationId: "pub1", hasReport: !collectionFixture || collected, importedWindows: [1] },
              { entryId: "second", title: "还没有报表的文章，这是一篇很长的文章标题，用于验证运营分析和时间流使用同样的单行布局", publishedOn: "2026-11-13", publicationId: null, hasReport: false, importedWindows: [] },
            ] : args.accountId === "account2" ? [{ entryId: "other", title: "另一个账号的文章", publishedOn: "2026-11-12", publicationId: null, hasReport: false, importedWindows: [] }] : []).filter(matches);
            }
            case "analytics_overview": return overview;
            case "analytics_entry_candidates": return [{ id: "resize", title: batch.title, version: 1,
              url: publication.publishedUrl, publishedOn: publication.publishedOn }];
            case "analytics_list_imports": return imports.filter(item => !matched.has(item.id));
            case "analytics_preview_import": return { reportType: "wechat_article", report };
            case "analytics_match_publication":
              matched.add(args.importId);
              return { ...batch, id: args.importId, status: "matched", publicationId: "pub1" };
            case "analytics_import_drop": return batch;
            case "analytics_publications_for_entry": return unboundFixture && !imported ? [] : [publication];
            case "analytics_import_article_report":
              if (location.search.includes("failArticleImport")) throw new Error("这份报表已关联其他文章，请核对导入文件");
              imported = true;
              return { ...batch, status: "matched", publicationId: publication.id };
            case "analytics_article_detail": return collectionFixture && !collected
              ? { publication, imports: [], report: null, benchmark: null, daily: [] }
              : { publication, imports: [batch], report, benchmark: null, pendingMetrics: [],
                daily: dailyRows };
            case "analytics_collection_tasks": return collectionFixture ? [{ window: 1, targetDay: "2026-11-15",
              status: "overdue", trendCovered: collected, snapshotCovered: false }] : [];
            case "analytics_pick_files": return ["F:/Downloads/报表.xls"];
            case "analytics_preview_collection_report": return { title: batch.title, period: report.daily.period,
              confirmation: { fileSha256: "fixture-hash", identityRevision: publication.identityRevision, bindingRevision: 0, bindingActive: false } };
            case "analytics_confirm_collection_report":
              if (failCollection) { failCollection = false; throw new Error("报表文件已变化，请重新选择并预览"); }
              collected = true;
              return undefined;
            case "analytics_account_trends": return args.accountId === "account1" ? [
              { date: "2026-12-02", followersTotal: 2407, newFollowers: 178, unfollows: 2, netFollowers: 176, pending: [] },
              { date: "2026-12-03", followersTotal: 2591, newFollowers: 186, unfollows: 2, netFollowers: 184, pending: [] },
            ] : [];
            case "plugin:window|is_maximized": return false;
            case "plugin:event|listen": return 1;
            default: return undefined;
          }
        },
      },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
    });
  });
  await page.setViewportSize({ width: 1000, height: 640 });
  await page.goto("/tests/workspace-resize.html?edit=1&folder=1&analytics");
});

async function openAccountMenu(page: import("@playwright/test").Page, name: "数据管理" | "总体运营数据") {
  await page.getByRole("button", { name: "测试公众号", exact: true }).click({ button: "right" });
  await page.getByRole("menuitem", { name, exact: true }).click();
}

async function selectImportFilter(page: import("@playwright/test").Page, window: number, imported: boolean) {
  const panel = page.getByRole("dialog", { name: "文章筛选" });
  await panel.getByRole("radiogroup", { name: "采集周期" }).getByRole("radio", { name: `D${window}`, exact: true }).click();
  await panel.getByRole("radiogroup", { name: "导入状态", exact: true }).getByRole("radio", { name: imported ? "已导入" : "未导入", exact: true }).click();
  await expect(panel).toBeVisible();
  await expect(page.getByRole("region", { name: "已发布文章" }).getByRole("button", { name: /^导入状态：/ }))
    .toHaveAccessibleName(`导入状态：D${window} ${imported ? "已导入" : "未导入"}`);
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
}

test("exposes account tasks and retains article selection while reports use the main workspace", async ({ page }) => {
  await page.getByRole("button", { name: "运营分析", exact: true }).click();
  const articles = page.locator("#analytics-articles");
  await expect(articles.getByRole("button", { name: "窗口缩放中的文章", exact: true })).toHaveAttribute("aria-current", "true");
  const navigation = page.getByRole("navigation", { name: "公众号视图" });
  const requests = await page.evaluate(() => Reflect.get(window, "analyticsRequests").filter(([command]: [string]) => command === "analytics_published_articles").length);
  await navigation.getByRole("button", { name: "数据管理", exact: true }).click();
  await expect(articles).toBeHidden();
  const report = page.getByRole("region", { name: "运营报表", exact: true });
  await expect.poll(async () => (await report.boundingBox())?.width ?? 0).toBeGreaterThan(650);
  await expect(report.getByRole("button", { name: "导入报表", exact: true })).toBeVisible();
  await navigation.getByRole("button", { name: "总览", exact: true }).click();
  await expect(articles).toBeHidden();
  await navigation.getByRole("button", { name: "文章", exact: true }).click();
  await expect(articles).toBeVisible();
  await expect(articles.getByRole("button", { name: "窗口缩放中的文章", exact: true })).toHaveAttribute("aria-current", "true");
  expect(await page.evaluate(() => Reflect.get(window, "analyticsRequests").filter(([command]: [string]) => command === "analytics_published_articles").length)).toBe(requests);
});

test("shows imported, waiting and overdue collection markers before the published date", async ({ page }, info) => {
  await page.clock.setFixedTime(new Date("2026-11-22T15:59:59Z"));
  await page.goto("/tests/workspace-resize.html?edit=1&folder=1&analytics&markerCover");
  await page.getByRole("button", { name: "运营分析", exact: true }).click();
  const row = page.getByRole("region", { name: "已发布文章" }).getByRole("button", { name: "窗口缩放中的文章", exact: true }).locator("..");
  await expect(row.getByRole("img", { name: "D1 已导入", exact: true })).toHaveAttribute("data-state", "imported");
  await expect(row.getByRole("img", { name: "D7 未导入", exact: true })).toHaveAttribute("data-state", "waiting");
  await expect(row.getByRole("img", { name: "D29 未导入", exact: true })).toHaveAttribute("data-state", "waiting");
  const requests = await page.evaluate(() => Reflect.get(window, "analyticsRequests").filter(([command]: [string]) => command === "analytics_collection_tasks").length);
  await page.clock.setFixedTime(new Date("2026-11-22T16:00:01Z"));
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(row.getByRole("img", { name: "D7 逾期未导入", exact: true })).toHaveAttribute("data-state", "overdue");
  const markers = row.locator(".analytics-collection-markers");
  const date = row.locator("time");
  for (const width of [1440, 960]) {
    await page.setViewportSize({ width, height: 800 });
    const before = (await markers.boundingBox())!;
    const after = (await date.boundingBox())!;
    expect(before.x + before.width).toBeLessThanOrEqual(after.x);
    expect(Math.abs(before.y + before.height / 2 - after.y - after.height / 2)).toBeLessThan(1);
  }
  await expect(row.locator("time")).toHaveText("11月14日");
  await page.getByRole("separator", { name: "调整文章栏宽度" }).focus();
  await page.keyboard.press("Home");
  await expect.poll(async () => (await page.getByRole("region", { name: "已发布文章" }).boundingBox())!.width).toBeLessThanOrEqual(417);
  const cover = (await row.locator(".timeline-cover").boundingBox())!;
  const narrowMarkers = (await markers.boundingBox())!;
  expect(narrowMarkers.x + narrowMarkers.width).toBeLessThanOrEqual(cover.x);
  const copy = (await row.locator(".timeline-entry-copy").boundingBox())!;
  const narrowDate = (await date.boundingBox())!;
  expect(narrowDate.x + narrowDate.width).toBeLessThanOrEqual(copy.x + copy.width);
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(row.getByRole("img", { name: "D1 已导入", exact: true })).toBeVisible();
  expect(await page.evaluate(() => Reflect.get(window, "analyticsRequests").filter(([command]: [string]) => command === "analytics_collection_tasks").length)).toBe(requests);
  if (info.project.name === "chromium") await row.screenshot({ path: info.outputPath("collection-markers-dark.png") });
});

test("filters all collection windows from a compact panel and can clear the filter", async ({ page }, info) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByRole("button", { name: "运营分析", exact: true }).click();
  const column = page.getByRole("region", { name: "已发布文章" });
  const trigger = column.getByRole("button", { name: /^导入状态：/ });
  await expect(column.locator(".timeline-item")).toHaveCount(2);
  await expect(trigger).toHaveAttribute("aria-pressed", "false");
  await trigger.click();
  const panel = page.getByRole("dialog", { name: "文章筛选" });
  await expect(panel.getByRole("radiogroup")).toHaveCount(2);
  await expect(panel.getByRole("button")).toHaveCount(1);
  await expect(panel.getByRole("radio", { checked: true })).toHaveCount(0);
  await expect(panel.getByRole("button", { name: "清除筛选" })).toBeDisabled();
  expect((await panel.boundingBox())!.height).toBeLessThan(240);
  const requests = await page.evaluate(() => Reflect.get(window, "analyticsRequests").filter(([command]: [string]) => command === "analytics_published_articles").length);
  await panel.getByRole("radio", { name: "D1", exact: true }).focus();
  await page.keyboard.press("ArrowRight");
  await expect(panel.getByRole("radio", { name: "D7", exact: true })).toBeFocused();
  await page.keyboard.press(" ");
  await panel.getByRole("radio", { name: "D29", exact: true }).click();
  expect(await page.evaluate(() => Reflect.get(window, "analyticsRequests").filter(([command]: [string]) => command === "analytics_published_articles").length)).toBe(requests);
  await panel.getByRole("button", { name: "清除筛选" }).focus();
  await page.keyboard.press("Enter");
  await expect(panel.getByRole("radio", { name: "D1", exact: true })).toBeFocused();
  await expect(panel.getByRole("radio", { checked: true })).toHaveCount(0);
  expect(await page.evaluate(() => Reflect.get(window, "analyticsRequests").filter(([command]: [string]) => command === "analytics_published_articles").length)).toBe(requests);
  await panel.getByRole("radio", { name: "D29", exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  await expect(trigger).toHaveAccessibleName("导入状态：全部文章");
  await trigger.click();
  await expect(panel.getByRole("radio", { checked: true })).toHaveCount(0);
  await panel.getByRole("radio", { name: "已导入", exact: true }).click();
  expect(await page.evaluate(() => Reflect.get(window, "analyticsRequests").filter(([command]: [string]) => command === "analytics_published_articles").length)).toBe(requests);
  await panel.getByRole("radio", { name: "D1", exact: true }).click();
  await expect(trigger).toHaveAccessibleName("导入状态：D1 已导入");
  await expect(column.locator(".timeline-item")).toHaveCount(1);
  await expect(panel).toBeVisible();
  if (info.project.name === "chromium") await panel.screenshot({ path: info.outputPath("import-filter-panel.png"), animations: "disabled" });
  await page.keyboard.press("Escape");
  for (const window of [1, 7, 29]) {
    for (const imported of [true, false]) {
      const label = `D${window} ${imported ? "已导入" : "未导入"}`;
      await trigger.click();
      await selectImportFilter(page, window, imported);
      await expect(trigger).toHaveAttribute("aria-pressed", "true");
      await expect(trigger).toHaveAccessibleName(`导入状态：${label}`);
      await expect(column.locator(".timeline-item")).toHaveCount(imported ? window === 1 ? 1 : 0 : window === 1 ? 1 : 2);
      if (imported && window !== 1) await expect(column.getByText("暂无符合条件的文章")).toBeVisible();
    }
  }
  await trigger.click();
  await panel.getByRole("button", { name: "清除筛选", exact: true }).focus();
  await page.keyboard.press("Enter");
  await expect(panel.getByRole("radio", { name: "D1", exact: true })).toBeFocused();
  await expect(column.locator(".timeline-item")).toHaveCount(2);
  await expect(trigger).toHaveAttribute("aria-pressed", "false");
  await expect(panel).toBeVisible();
  await expect(panel.getByRole("radio", { checked: true })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.getByRole("separator", { name: "调整文章栏宽度" }).focus();
  await page.keyboard.press("Home");
  const bounds = (await column.locator("header").boundingBox())!;
  const button = (await trigger.boundingBox())!;
  expect(button.x + button.width).toBeLessThanOrEqual(bounds.x + bounds.width);
  await trigger.click();
  await expect(panel.getByRole("button", { name: "清除筛选", exact: true })).toBeDisabled();
  await page.keyboard.press("Escape");
  const report = page.getByRole("region", { name: "运营报表" });
  await page.getByRole("button", { name: "展开公众号栏", exact: true }).click();
  await openAccountMenu(page, "总体运营数据");
  await expect(report.getByRole("heading", { name: "测试公众号的运营数据" })).toBeVisible();
  await expect(column).toBeHidden();
  await page.getByRole("navigation", { name: "公众号视图" }).getByRole("button", { name: "文章", exact: true }).click();
  await trigger.click();
  await selectImportFilter(page, 1, false);
  await expect(column.locator(".timeline-item")).toHaveCount(1);
  await expect(trigger).toHaveAccessibleName("导入状态：D1 未导入");
  await openAccountMenu(page, "数据管理");
  await expect(report.getByRole("heading", { name: "数据管理", exact: true })).toBeVisible();
  await expect(column).toBeHidden();
  await page.getByRole("navigation", { name: "公众号视图" }).getByRole("button", { name: "文章", exact: true }).click();
  await expect(trigger).toHaveAccessibleName("导入状态：D1 未导入");
  await trigger.click();
  await selectImportFilter(page, 7, true);
  await expect(column.getByText("暂无符合条件的文章")).toBeVisible();
  await trigger.click();
  await expect(panel.getByRole("radio", { checked: true })).toHaveCount(2);
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await page.setViewportSize({ width: 960, height: 740 });
  expect((await panel.boundingBox())!.width).toBeLessThan(300);
  if (info.project.name === "chromium") await panel.screenshot({ path: info.outputPath("import-filter-panel-dark.png"), animations: "disabled" });
});

test("filters before infinite pagination and keeps the chosen filter on later batches", async ({ page }) => {
  await page.goto("/tests/workspace-resize.html?edit=1&folder=1&analytics&infinite&importFilter");
  await page.getByRole("button", { name: "运营分析", exact: true }).click();
  const column = page.getByRole("region", { name: "已发布文章" });
  const trigger = column.getByRole("button", { name: /^导入状态：/ });
  await trigger.click();
  await selectImportFilter(page, 1, true);
  await expect(column.getByRole("button", { name: "流式文章 61", exact: true })).toBeVisible();
  await expect(column.locator(".timeline-item")).toHaveCount(50);
  await column.locator(".timeline-entries").evaluate(node => { node.scrollTop = node.scrollHeight; });
  await expect(column.locator(".timeline-item")).toHaveCount(65);
  await expect(column.getByRole("button", { name: "流式文章 125", exact: true })).toBeVisible();
  expect(await page.evaluate(() => Reflect.get(window, "analyticsRequests").filter(([command, args]: [string, { offset: number }]) =>
    command === "analytics_published_articles" && args.offset > 0))).toEqual([
      ["analytics_published_articles", { accountId: "account1", offset: 50, filter: { window: 1, imported: true } }],
    ]);
  await trigger.click();
  await page.getByRole("dialog", { name: "文章筛选" }).getByRole("button", { name: "清除筛选", exact: true }).click();
  await expect(column.locator(".timeline-item")).toHaveCount(50);
  await expect(column.getByRole("button", { name: "流式文章 1", exact: true })).toBeVisible();
  expect(await column.locator(".timeline-entries").evaluate(node => node.scrollTop)).toBe(0);
});

test("renders WeChat-style article sections and a local regional map without unavailable headcounts", async ({ page }, info) => {
  const external: string[] = [];
  page.on("request", request => { if (!request.url().startsWith("http://127.0.0.1:1421")) external.push(request.url()); });
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.goto("/tests/workspace-resize.html?edit=1&folder=1&analytics&richReport");
  await page.getByRole("button", { name: "运营分析", exact: true }).click();
  const report = page.getByRole("region", { name: "运营报表" });
  await expect(report.getByRole("heading", { name: "阅读分析", exact: true })).toBeVisible();
  if (info.project.name === "chromium") await page.screenshot({ path: info.outputPath("article-overview.png") });
  await expect(report.getByRole("heading", { name: "分享分析", exact: true })).toHaveCount(1);
  await expect(report.getByText("消息阅读率", { exact: true })).toHaveCount(1);
  await expect(report.getByText("2.99%", { exact: true })).toHaveCount(1);
  const conversion = report.getByRole("heading", { name: "阅读转化", exact: true }).locator("..");
  expect(await conversion.locator(".article-conversion-values dt").allTextContents()).toEqual([
    "送达人数", "公众号消息阅读人数", "首次分享人数", "消息阅读率",
  ]);
  const gender = report.getByRole("region", { name: "性别", exact: true });
  await expect(gender.getByText("87.16%", { exact: true })).toHaveCount(1);
  await expect(gender.getByText("人数", { exact: true })).toHaveCount(0);
  const age = report.getByRole("region", { name: "年龄", exact: true });
  await age.getByText("详细数据", { exact: true }).click();
  await expect(age.getByRole("columnheader", { name: "占比", exact: true })).toBeVisible();
  await expect(age.getByRole("columnheader", { name: "人数", exact: true })).toHaveCount(0);
  await age.getByText("详细数据", { exact: true }).click();
  await gender.scrollIntoViewIfNeeded();
  if (info.project.name === "chromium") await gender.locator("..").screenshot({ path: info.outputPath("article-audiences.png") });
  const region = report.getByRole("region", { name: "地域分布", exact: true });
  await region.scrollIntoViewIfNeeded();
  await expect(region.getByRole("img", { name: "地域分布地图" })).toBeVisible();
  await expect.poll(() => region.locator("svg path").count()).toBeGreaterThan(20);
  await expect(region.getByRole("columnheader", { name: "人数", exact: true })).toHaveCount(0);
  await expect(region.getByRole("cell", { name: "20.67%", exact: true })).toBeVisible();
  await expect(region.getByRole("cell", { name: "海外", exact: true })).toBeVisible();
  await expect(region.getByRole("cell", { name: "0%", exact: true })).toHaveCount(1);
  if (info.project.name === "chromium") await region.screenshot({ path: info.outputPath("article-region.png") });
  await page.setViewportSize({ width: 960, height: 740 });
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await region.scrollIntoViewIfNeeded();
  await expect(region.getByRole("img", { name: "地域分布地图" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(960);
  expect(external).toEqual([]);
  if (info.project.name === "chromium") await region.screenshot({ path: info.outputPath("article-region-dark.png") });
});

test("keeps sparse report source and metric choices and keeps sharing independent from reading", async ({ page }) => {
  await page.goto("/tests/workspace-resize.html?edit=1&folder=1&analytics&sparseReport");
  await page.getByRole("button", { name: "运营分析", exact: true }).click();
  const report = page.getByRole("region", { name: "运营报表" });
  const reading = report.getByRole("heading", { name: "阅读分析", exact: true }).locator("..");
  await reading.getByRole("button", { name: "推荐", exact: true }).click();
  await reading.getByRole("button", { name: "开始日期", exact: true }).click();
  await page.locator('.analytics-calendar [data-day="2026-11-15"] button').click();
  await expect(reading.getByRole("button", { name: "推荐", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(reading.getByRole("button", { name: "阅读人数", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(reading.getByText("暂无趋势数据", { exact: true })).toBeVisible();
  const sharing = report.getByRole("heading", { name: "分享分析", exact: true }).locator("..");
  await sharing.getByText("查看每日数值", { exact: true }).click();
  await expect(sharing.getByRole("cell", { name: "4", exact: true })).toBeVisible();
  await reading.getByRole("button", { name: "全部", exact: true }).click();
  await expect(reading.getByRole("button", { name: "阅读人数", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(reading.getByText("暂无趋势数据", { exact: true })).toBeVisible();
  await reading.getByRole("button", { name: "阅读次数", exact: true }).click();
  await expect(reading.getByRole("img", { name: "阅读次数", exact: true })).toBeVisible();
});

test("shows named sharing data and real zeros when aggregate rows only have reading metrics", async ({ page }) => {
  await page.goto("/tests/workspace-resize.html?edit=1&folder=1&analytics&sourceShares");
  await page.getByRole("button", { name: "运营分析", exact: true }).click();
  const report = page.getByRole("region", { name: "运营报表" });
  const sharing = report.getByRole("heading", { name: "分享分析", exact: true }).locator("..");
  await expect(sharing.getByText("推荐", { exact: true })).toBeVisible();
  await sharing.getByText("查看每日数值", { exact: true }).click();
  await expect(sharing.getByRole("cell", { name: "0", exact: true })).toBeVisible();
  await expect(sharing.getByRole("cell", { name: "6", exact: true })).toBeVisible();
});

for (const view of ["analytics", "timeline"] as const) {
  test(`automatically appends ${view} articles at the end without pagination`, async ({ page }) => {
    await page.goto("/tests/workspace-resize.html?edit=1&folder=1&analytics&infinite");
    if (view === "analytics") await page.getByRole("button", { name: "运营分析", exact: true }).click();
    const column = view === "analytics" ? page.getByRole("region", { name: "已发布文章" })
      : page.getByRole("complementary", { name: "文章时间流", exact: true });
    const list = column.locator(".timeline-entries");
    const size = view === "analytics" ? 50 : 60;
    await expect(column.locator(".timeline-item")).toHaveCount(size);
    await expect(column.getByRole("button", { name: /上一页|下一页|加载更多/ })).toHaveCount(0);
    await list.evaluate(element => { element.scrollTop = element.scrollHeight; });
    await expect(column.locator(".timeline-item")).toHaveCount(size * 2);
    expect(await list.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
    await expect(column.getByRole("button", { name: "流式文章 1", exact: true })).toHaveCount(1);
    await list.evaluate(element => { element.scrollTop = element.scrollHeight; });
    await expect(column.locator(".timeline-item")).toHaveCount(125);
    const offsets = await page.evaluate(view => view === "analytics"
      ? Reflect.get(window, "analyticsRequests").filter(([name]: [string]) => name === "analytics_published_articles")
        .map(([, args]: [string, { offset: number }]) => args.offset)
      : Reflect.get(window, "timelinePageRequests"), view);
    expect(offsets).toEqual([0, size, size * 2]);
    if (view === "analytics") {
      await page.getByRole("button", { name: "另一个公众号", exact: true }).click();
      await expect(column.locator(".timeline-item")).toHaveCount(1);
      await expect(column.getByText("流式文章 1", { exact: true })).toHaveCount(0);
    }
  });

  test(`retains loaded ${view} articles after a failed automatic request and retries the same batch`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/tests/workspace-resize.html?edit=1&folder=1&analytics&infinite&failNextPage");

    if (view === "analytics") await page.getByRole("button", { name: "运营分析", exact: true }).click();
    const column = view === "analytics" ? page.getByRole("region", { name: "已发布文章" })
      : page.getByRole("complementary", { name: "文章时间流", exact: true });
    const size = view === "analytics" ? 50 : 60;
    await expect(column.locator(".timeline-item")).toHaveCount(size);
    await column.locator(".timeline-entries").evaluate(element => { element.scrollTop = element.scrollHeight; });
    await expect(column.getByRole("alert")).toHaveText("读取下一批失败");
    await expect(column.locator(".timeline-item")).toHaveCount(size);
    await column.getByRole("button", { name: "重试", exact: true }).focus();
    await expect(column.getByRole("button", { name: "重试", exact: true })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(column.locator(".timeline-item")).toHaveCount(size * 2);
    await expect(column.getByRole("alert")).toHaveCount(0);
    await expect(column.getByRole("button", { name: `流式文章 ${size + 1}`, exact: true })).toBeFocused();
  });
}

test("ignores an old account's automatic page after switching accounts", async ({ page }) => {
  await page.goto("/tests/workspace-resize.html?edit=1&folder=1&analytics&infinite&holdNextPage");
  await page.getByRole("button", { name: "运营分析", exact: true }).click();
  const column = page.getByRole("region", { name: "已发布文章" });
  await expect(column.locator(".timeline-item")).toHaveCount(50);
  await column.locator(".timeline-entries").evaluate(element => { element.scrollTop = element.scrollHeight; });
  await expect.poll(() => page.evaluate(() => typeof Reflect.get(window, "releaseArticlePage"))).toBe("function");
  await page.getByRole("button", { name: "另一个公众号", exact: true }).click();
  await expect(column.getByText("另一个账号的文章", { exact: true })).toBeVisible();
  await page.evaluate(() => Reflect.get(window, "releaseArticlePage")());
  await expect(column.locator(".timeline-item")).toHaveCount(1);
  await expect(column.getByText("流式文章 51", { exact: true })).toHaveCount(0);
});

test("uses the timeline's directory, inline input and article presentation", async ({ page }, info) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.clock.setFixedTime(new Date("2026-11-14T16:30:00Z"));
  await page.reload();

  const styles = (element: Locator, properties: string[]) => element.evaluate((node, names) => {
    const style = getComputedStyle(node);
    return names.map(name => style.getPropertyValue(name));
  }, properties);
  const selection = ["background-color", "color", "border-radius", "box-shadow"];
  const title = ["font-family", "font-size", "font-weight", "white-space", "text-overflow"];
  const date = ["font-size", "color", "line-height"];
  const folder = page.locator("#timeline-root-folder");
  await expect(folder).toHaveAttribute("aria-current", "true");
  const timelineRow = page.locator("#timeline-row-resize").locator("..");
  await expect(timelineRow.locator("button.timeline-entry-open")).toHaveAttribute("aria-current", "true");
  const timelineFolderStyle = await styles(folder.locator(".."), selection);
  const timelineFolderY = (await folder.boundingBox())!.y;
  const timelineFolderIcon = await styles(folder.locator(".folder-icon"), ["width", "height", "background-color"]);
  const timelineRowStyle = await styles(timelineRow, [...selection, "padding", "gap"]);
  const timelineTitle = await styles(timelineRow.locator("strong"), title);
  const timelineSummary = await styles(timelineRow.locator(".timeline-summary"), ["font-size", "color", "display", "-webkit-line-clamp"]);
  const timelineDate = await styles(timelineRow.locator("time"), date);
  const timelineToggle = await styles(page.locator(".timeline-group-toggle").first(), ["padding", "font-size", "color"]);
  if (info.project.name === "chromium") await page.screenshot({ path: info.outputPath("timeline-comparison.png"), animations: "disabled" });
  await page.getByRole("button", { name: "新建目录", exact: true }).click();
  const folderInput = page.getByRole("textbox", { name: "目录名称" });
  const timelineInput = await styles(folderInput, ["font-size", "padding", "background-color"]);
  await folderInput.press("Escape");

  await page.getByRole("button", { name: "运营分析", exact: true }).click();
  const account = page.getByRole("button", { name: "测试公众号", exact: true });
  await expect(account).toHaveAttribute("aria-current", "true");
  const column = page.getByRole("region", { name: "已发布文章" });
  const article = column.getByRole("button", { name: "窗口缩放中的文章", exact: true });
  await expect(article).toHaveAttribute("aria-current", "true");
  await expect(article).toHaveAccessibleDescription(/D1 已导入.*D7 未导入.*D29 未导入.*11月14日/);
  const articleRow = article.locator("..");
  expect(await styles(account.locator(".."), selection)).toEqual(timelineFolderStyle);
  expect((await account.boundingBox())!.y).toBeCloseTo(timelineFolderY, -1);
  expect(await styles(account.locator(".folder-icon"), ["width", "height", "background-color"])).toEqual(timelineFolderIcon);
  expect(await styles(articleRow, [...selection, "padding", "gap"])).toEqual(timelineRowStyle);
  expect(await styles(articleRow.locator("strong"), title)).toEqual(timelineTitle);
  await expect(articleRow.locator(".timeline-summary")).toHaveText("文章摘要");
  expect(await styles(articleRow.locator(".timeline-summary"), ["font-size", "color", "display", "-webkit-line-clamp"])).toEqual(timelineSummary);
  await expect(column.locator(".timeline-status")).toHaveCount(0);
  expect(await styles(articleRow.locator("time"), date)).toEqual(timelineDate);
  const yesterday = column.getByRole("button", { name: "昨天", exact: true });
  expect(await styles(yesterday, ["padding", "font-size", "color"])).toEqual(timelineToggle);
  await expect(articleRow.locator("time")).toHaveAttribute("datetime", "2026-11-14");
  await page.mouse.move(675, 850);
  await expect(page.getByRole("tooltip")).toHaveCount(0);
  const longTitle = column.getByText(/^还没有报表的文章/);
  expect(await longTitle.evaluate(node => node.scrollWidth > node.clientWidth)).toBe(true);
  await expect(page.getByRole("region", { name: "运营报表" }).getByRole("heading", { name: "窗口缩放中的文章" })).toBeVisible();
  if (info.project.name === "chromium") await page.screenshot({ path: info.outputPath("analytics-comparison.png"), animations: "disabled" });
  await yesterday.click();
  await expect(yesterday).toHaveAttribute("aria-expanded", "false");
  await expect(column.getByRole("list", { name: "昨天" })).toHaveAttribute("inert", "");
  await yesterday.click();
  await expect(article).toBeVisible();

  const createAccount = page.getByRole("button", { name: "新建公众号" });
  await createAccount.click();
  const accountInput = page.getByRole("textbox", { name: "公众号名称" });
  expect(await styles(accountInput, ["font-size", "padding", "background-color"])).toEqual(timelineInput);
  await accountInput.press("Escape");
  await expect(createAccount).toBeFocused();
  await expect(accountInput).toHaveCount(0);
  await createAccount.click();
  const otherAccount = page.getByRole("button", { name: "另一个公众号" });
  await otherAccount.click();
  await expect(accountInput).toHaveCount(0);
  await expect(otherAccount).toHaveAttribute("aria-current", "true");
  expect(await page.evaluate(() => Reflect.get(window, "analyticsRequests")
    .filter(([command]: [string]) => command === "analytics_create_account"))).toHaveLength(0);
});

for (const platform of ["Win32", "MacIntel"]) test(`uses a three-column account and article workflow on ${platform}`, async ({ page }, info) => {
  await page.addInitScript(platform => Object.defineProperty(navigator, "platform", { value: platform }), platform);
  await page.reload();
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.getByRole("button", { name: "运营分析", exact: true }).click();
  const column = page.getByRole("region", { name: "已发布文章" });
  const report = page.getByRole("region", { name: "运营报表" });
  await expect(column.getByText("窗口缩放中的文章", { exact: true })).toBeVisible();
  await expect(report.getByRole("heading", { name: "窗口缩放中的文章", exact: true })).toBeVisible();
  if (info.project.name === "chromium") await page.screenshot({ path: info.outputPath("article-report.png") });
  await column.getByRole("button", { name: /还没有报表的文章/ }).click();
  await expect(report.getByText("暂无已关联报表")).toBeVisible();
  await openAccountMenu(page, "总体运营数据");
  await expect(report.getByRole("heading", { name: "测试公众号的运营数据" })).toBeVisible();
  await expect(report.getByRole("img", { name: "新增关注" })).toBeVisible();
  await expect(report.locator(".recharts-surface")).toHaveCount(1);
  const startDate = report.getByRole("button", { name: "开始日期", exact: true });
  await startDate.click();
  await expect(page.locator(".analytics-calendar .rdp-root")).toBeVisible();
  await expect(page.locator(".analytics-calendar").getByRole("grid")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(startDate).toBeFocused();
  await report.getByRole("button", { name: "累计关注" }).click();
  await expect(report.getByRole("img", { name: "累计关注" })).toBeVisible();
  if (info.project.name === "chromium") await page.screenshot({ path: info.outputPath("account-report.png") });
  await page.setViewportSize({ width: 960, height: 740 });
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await expect(report.getByRole("img", { name: "累计关注" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(960);
  if (info.project.name === "chromium") await page.screenshot({ path: info.outputPath("account-report-dark.png") });
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(page.locator("#analytics-accounts")).toBeVisible();
  const another = page.getByRole("button", { name: "另一个公众号" });
  await another.focus();
  await expect(another).toBeFocused();
  await page.keyboard.press("Shift+F10");
  await expect(page.getByRole("menuitem", { name: "总体运营数据" })).toBeVisible();
  await page.keyboard.press("Escape");
  await another.click();
  await expect(column.getByText("另一个账号的文章")).toBeVisible();
  await expect(column.getByText("窗口缩放中的文章")).toHaveCount(0);
  await page.getByRole("button", { name: "新建公众号" }).click();
  const input = page.getByRole("textbox", { name: "公众号名称" });
  await expect(input).toBeFocused();
  await input.fill("新账号");
  await input.press("Enter");
  await expect(page.getByRole("button", { name: "新账号", exact: true })).toHaveAttribute("aria-current", "true");
  await expect(column.getByText("暂无已发布文章")).toBeVisible();
});

test("aligns article actions and keeps them stable when import fails", async ({ page }, info) => {
  await page.goto("/tests/workspace-resize.html?edit=1&folder=1&analytics&failArticleImport");
  await page.getByRole("button", { name: "运营分析", exact: true }).click();
  await page.getByRole("region", { name: "已发布文章" }).getByRole("button", { name: /还没有报表的文章/ }).click();
  const report = page.getByRole("region", { name: "运营报表" });
  const open = report.getByRole("button", { name: "打开原文章", exact: true });
  const load = report.locator(".analytics-report-head .analytics-action > button");
  await expect(load).toHaveAccessibleName("导入报表");
  for (const width of [1440, 960]) {
    await page.setViewportSize({ width, height: 740 });
    const actions = report.locator(".analytics-report-head button");
    await expect(actions).toHaveCount(2);
    await expect.poll(() => actions.evaluateAll(([open, load]) => {
      const original = open.getBoundingClientRect(), before = load.getBoundingClientRect();
      return { aligned: Math.abs(before.y - original.y) < 1, equalHeight: before.height === original.height };
    })).toEqual({ aligned: true, equalHeight: true });
  }
  await load.click({ trial: true });
  const before = await load.boundingBox();
  await load.click();
  await expect(report.getByRole("alert").filter({ hasText: "报表已关联其他文章" })).toBeVisible();
  await expect(load).toHaveAccessibleName("操作失败");
  expect((await load.boundingBox())!.y).toBe(before!.y);
  expect((await load.boundingBox())!.x).toBe(before!.x);
  expect((await open.boundingBox())!.y).toBe(before!.y);
  if (info.project.name === "chromium") await report.screenshot({ path: info.outputPath("article-actions.png") });
});

test("imports collection data directly into the current publication", async ({ page }) => {
  await page.goto("/tests/workspace-resize.html?edit=1&folder=1&analytics&collectionFixture");
  await page.getByRole("button", { name: "数据", exact: true }).click();
  await page.getByRole("button", { name: "完整分析", exact: true }).click();
  await expect(page.getByRole("heading", { name: "采集计划" })).toBeVisible();
  await expect(page.getByText("内容分析 → 已发表内容 → 文章详情 → 下载数据明细")).toBeVisible();
  const task = page.getByRole("row").filter({ has: page.getByRole("cell", { name: "D1", exact: true }) });
  await expect(task.getByRole("cell", { name: "已覆盖" })).toHaveCount(0);
  await page.getByRole("button", { name: "导入数据明细" }).click();
  await expect(task.getByRole("cell", { name: "已覆盖" })).toHaveCount(1);
  await expect(task.getByRole("cell", { name: "缺失" })).toHaveCount(1);
  await expect(page.getByRole("region", { name: "数据明细预览" })).toHaveCount(0);
  expect(await page.evaluate(() => Reflect.get(window, "analyticsRequests")
    .filter(([command]: [string]) => command === "analytics_confirm_collection_report"))).toEqual([
    ["analytics_confirm_collection_report", { publicationId: "pub1", path: "F:/Downloads/报表.xls",
      confirmation: { fileSha256: "fixture-hash", identityRevision: 1, bindingRevision: 0, bindingActive: false } }],
  ]);
});

test("keeps collection coverage unchanged after failure and permits a new import", async ({ page }) => {
  await page.goto("/tests/workspace-resize.html?edit=1&folder=1&analytics&collectionFixture&failCollection");
  await page.getByRole("button", { name: "数据", exact: true }).click();
  await page.getByRole("button", { name: "完整分析", exact: true }).click();
  await page.getByRole("button", { name: "导入数据明细" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "报表文件已变化" })).toBeVisible();
  const task = page.getByRole("row").filter({ has: page.getByRole("cell", { name: "D1", exact: true }) });
  await expect(task.getByRole("cell", { name: "已覆盖" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "导入数据明细" })).toBeEnabled();
  await page.getByRole("button", { name: "导入数据明细" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "报表文件已变化" })).toHaveCount(0);
  await expect(task.getByRole("cell", { name: "已覆盖" })).toHaveCount(1);
});

for (const unbound of [false, true]) test(`imports from the article sidebar without navigating, unbound=${unbound}`, async ({ page }) => {
  if (unbound) await page.goto("/tests/workspace-resize.html?edit=1&folder=1&analytics&unboundFixture");
  await page.getByRole("button", { name: "数据", exact: true }).click();
  const panel = page.locator("#right-sidebar-analytics-panel");
  await panel.getByRole("button", { name: "导入报表", exact: true }).click();
  await expect(panel.getByText("482", { exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "运营分析", exact: true })).toHaveCount(0);
  await expect(page.locator("#tab-resize")).toHaveAttribute("aria-selected", "true");
  expect(await page.evaluate(() => Reflect.get(window, "analyticsRequests")
    .filter(([command]: [string]) => command === "analytics_import_article_report"))).toEqual([
    ["analytics_import_article_report", { path: "F:/Downloads/报表.xls", entryId: "resize", ...(unbound ? {} : { accountId: "account1", publicationId: "pub1", identityRevision: 1 }) }],
  ]);
});

test("shows direct article import errors beside the action", async ({ page }) => {
  await page.goto("/tests/workspace-resize.html?edit=1&folder=1&analytics&unboundFixture&failArticleImport");
  await page.getByRole("button", { name: "数据", exact: true }).click();
  const panel = page.locator("#right-sidebar-analytics-panel");
  await panel.getByRole("button", { name: "导入报表", exact: true }).click();
  await expect(panel.getByRole("alert").filter({ hasText: "报表已关联其他文章" })).toBeVisible();
  await expect(page.locator("#tab-resize")).toHaveAttribute("aria-selected", "true");
});

test("queues and confirms multiple report bindings", async ({ page }) => {
  await page.goto("/tests/workspace-resize.html?edit=1&folder=1&analytics&batchFixtures");
  await page.getByRole("button", { name: "运营分析", exact: true }).click();
  await openAccountMenu(page, "数据管理");
  for (const index of [0, 1]) {
    await page.getByRole("button", { name: "预览与匹配" }).nth(index).click();
    const preview = page.getByRole("region", { name: "报表预览" });
    await preview.getByLabel("工作台文章", { exact: true }).selectOption("resize");
    await preview.getByLabel("发布记录", { exact: true }).selectOption("entry");
    await preview.getByRole("button", { name: "加入批量确认" }).click();
  }
  await page.getByRole("button", { name: "确认 2 份关联" }).click();
  await expect(page.getByText("没有待匹配报表")).toBeVisible();
  expect(await page.evaluate(() => Reflect.get(window, "analyticsRequests")
    .filter(([command]: [string]) => command === "analytics_match_publication")
    .map(([, args]: [string, { importId: string }]) => args.importId))).toEqual(["import1", "import2"]);
});

test("opens the data sidebar on a published article and keeps its editor session", async ({ page }, info) => {
  await page.getByRole("button", { name: "数据", exact: true }).click();
  const panel = page.locator("#right-sidebar-analytics-panel");
  await expect(panel.getByText("482", { exact: true })).toBeVisible();
  await expect(panel.locator("dd").filter({ hasText: /^0$/ })).toBeVisible();
  await expect(panel.getByText("汇总统计区间未确认", { exact: true })).toBeVisible();
  await panel.getByText("查看每日数值").click();
  await expect(panel.getByRole("cell", { name: "108" })).toBeVisible();
  await panel.getByRole("button", { name: "完整分析" }).click();
  await expect(page.getByRole("region", { name: "运营分析", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "阅读转化" })).toBeVisible();
  await page.getByRole("button", { name: "打开原文章" }).click();
  await expect(page.locator("#tab-resize")).toHaveAttribute("aria-selected", "true");
  await expect(panel.getByText("482", { exact: true })).toBeVisible();
  await expect.poll(async () => (await panel.boundingBox())?.width).toBeGreaterThanOrEqual(298);
  if (info.project.name === "chromium") await page.screenshot({ path: info.outputPath("article-sidebar.png") });
  await page.locator("#tab-second").click();
  await expect(page.getByRole("button", { name: "数据", exact: true })).toHaveCount(0);
});

test("opens account coverage and requires an explicit report binding", async ({ page }, info) => {
  await page.getByRole("button", { name: "运营分析", exact: true }).click();
  await openAccountMenu(page, "总体运营数据");
  await page.getByRole("button", { name: "文章覆盖", exact: true }).click();
  await expect(page.getByText("1 / 2", { exact: true })).toBeVisible();
  await expect(page.getByText("0 / 2", { exact: true })).toHaveCount(2);
  await openAccountMenu(page, "数据管理");
  await page.getByRole("button", { name: "预览与匹配" }).click();
  await expect(page.getByRole("button", { name: "确认关联", exact: true })).toBeDisabled();
  const preview = page.getByRole("region", { name: "报表预览" });
  await preview.getByLabel("工作台文章", { exact: true }).selectOption("resize");
  await preview.getByLabel("发布记录", { exact: true }).selectOption("entry");
  await preview.getByRole("button", { name: "确认关联", exact: true }).click();
  await expect(page.getByText("没有待匹配报表")).toBeVisible();
  expect(await page.evaluate(() => Reflect.get(window, "analyticsRequests")
    .find(([command]: [string]) => command === "analytics_match_publication")?.[1])).toMatchObject({
    importId: "import1", accountId: "account1", expectedPublicationId: null,
    binding: { kind: "entry", id: "resize", version: 1 },
  });
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  if (info.project.name === "chromium") await page.screenshot({ path: info.outputPath("data-management-dark.png") });
});
