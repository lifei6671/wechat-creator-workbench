import { createRoot } from "react-dom/client";
import "@radix-ui/themes/styles.css";
import "../src/styles/tokens.css";
import "../src/styles/desktop-shell.css";
import "../src/styles/settings.css";
import "../src/styles/menus.css";
import type { Entry } from "../../../packages/shared-types";
import { TooltipProvider } from "../../../packages/ui-react/Tooltip";
import { desktop } from "../src/desktop";
import { DesktopShell } from "../src/workspace/DesktopShell";
import { saveDocumentTabs, saveWorkspaceLayout } from "../src/workspace/preferences";
import { recommendationFingerprint } from "../src/workspace/wechat-publication";

const article: Entry = { id: "resize", title: "窗口缩放中的文章", kind: "article", contentMd: ["## 正文", "保留正文和侧栏内容。", "### 子节",
  ...Array.from({ length: new URLSearchParams(location.search).has("long") ? 1000 : 24 }, (_, index) => `段落 ${index + 1}：用于滚动定位并检查当前章节跟随。`), "## 第二节", "第二节正文。"].join("\n\n"), status: "draft", categoryId: null,
  createdAt: Date.now(), updatedAt: Date.now(), deletedAt: null, tags: [], summary: "文章摘要", source: null, publishedAt: null, publishedUrl: "", version: 1, links: [] };
const second = { ...article, id: "second", title: "另一篇用于检查标签布局的文章" };
if (new URLSearchParams(location.search).has("analytics")) {
  article.status = "published";
  article.publishedAt = Date.parse("2026-11-14T12:00:00+08:00");
  article.publicationPlatforms = [{ platform: "微信公众号", url: "https://mp.weixin.qq.com/s/analytics-fixture" }];
}
const thread = { id: "resize-thread", title: "当前对话", archived: false, updatedAt: 1 };
const publicationTyping = { saves: 0, recommendations: 0 };
Object.assign(window, { publicationTyping });
desktop.library = async () => ({ workspaceId: "resize-fixture", categories: new URLSearchParams(location.search).has("folder")
  ? [{ id: "creation-folder", parentId: null, name: "回归目录", sortOrder: 0, icon: "folder" }] : [], tags: [], tagSuggestions: [] });
const createdEntries: Entry[] = [];
const fileImports: { name: string; categoryId: string | null }[] = [];
let releaseFileImports!: () => void;
const fileImportGate = new Promise<void>(resolve => { releaseFileImports = resolve; });
Object.assign(window, { fileImports, releaseFileImports });
desktop.importDocument = async (file, categoryId) => {
  fileImports.push({ name: file.name, categoryId });
  if (new URLSearchParams(location.search).has("holdImports")) await fileImportGate;
  const delay = Number(new URLSearchParams(location.search).get("importDelay"));
  if (delay) await new Promise(resolve => setTimeout(resolve, delay));
  if (file.name.startsWith("fail")) throw new Error("文件读取失败");
  const contentMd = await file.text();
  const entry = { ...article, id: `imported-${fileImports.length}`, categoryId, title: file.name.replace(/\.[^.]+$/, ""), contentMd };
  createdEntries.unshift(entry);
  return { entry, unavailableImages: file.name.startsWith("images") ? 1 : 0 };
};
desktop.entries = async filter => ({ items: filter.pinned ? [] : [...createdEntries, article,
  ...(new URLSearchParams(location.search).has("statuses") ? [{ ...second, status: "ready" as const }, { ...article, id: "published", title: "已经发布的文章", status: "published" as const }] : [second])]
  .filter(row => !filter.status || row.status === filter.status)
  .map(row => filter.includePreview && new URLSearchParams(location.search).has("analytics")
    ? { ...row, preview: { summary: row.summary ?? "", image: null, tags: row.tags } } : row), nextOffset: null });
let streamedEntries: Entry[] = [];
if (new URLSearchParams(location.search).has("infinite")) {
  const requests: number[] = [];
  Reflect.set(window, "timelinePageRequests", requests);
  let failNextPage = new URLSearchParams(location.search).has("failNextPage");
  const entries = streamedEntries = Array.from({ length: 125 }, (_, index) => ({ ...article, id: `stream-${index}`,
    title: `流式文章 ${index + 1}`, preview: { summary: "文章摘要", image: null, tags: [] } }));
  desktop.entries = async filter => {
    if (filter.pinned) return { items: [], nextOffset: null };
    const offset = filter.offset ?? 0;
    requests.push(offset);
    if (offset > 0 && failNextPage) { failNextPage = false; throw new Error("读取下一批失败"); }
    const end = offset + (filter.limit ?? 60);
    return { items: entries.slice(offset, end), nextOffset: end < entries.length ? end : null };
  };
}
desktop.entry = async id => createdEntries.find(entry => entry.id === id) ?? streamedEntries.find(entry => entry.id === id) ?? (id === second.id ? second : article);

if (new URLSearchParams(location.search).has("explorerRetention")) {
  const requests: { search: boolean; offset: number; limit?: number }[] = [];
  Reflect.set(window, "explorerRequests", requests);
  streamedEntries = Array.from({ length: 125 }, (_, index) => ({ ...article, id: `retained-${index}`, title: `保留文章 ${index + 1}` }));
  desktop.entries = async filter => {
    const search = Boolean(filter.workspaceSearch);
    const offset = filter.offset ?? 0;
    requests.push({ search, offset, limit: filter.limit });
    if (search && offset === 0 && Reflect.get(window, "holdSearchRefresh")) {
      Reflect.set(window, "holdSearchRefresh", false);
      await new Promise<void>(resolve => Reflect.set(window, "releaseSearchRefresh", resolve));
    }
    if (filter.pinned || filter.categoryId) return { items: [], nextOffset: null };
    const end = offset + (filter.limit ?? 60);
    const items = streamedEntries.slice(offset, end).map(row => search ? { ...row, searchMatches: {
      version: row.version, indexGeneration: "retained-search", total: 1, nextOffset: null,
      items: [{ line: 1, start: 3, text: "正文", ranges: [{ start: 0, end: 2 }], leading: false, trailing: false, before: null, after: null }],
    } } : row);
    return { items, nextOffset: end < streamedEntries.length ? end : null,
      ...(search ? { search: { total: 125, clauses: [{ field: "text" as const, terms: [filter.workspaceSearch!.text] }], indexing: false, indexGeneration: "retained-search" } } : {}) };
  };
}

let created = 0;
desktop.create = async (kind, fields) => {
  const delay = Number(new URLSearchParams(location.search).get("createDelay"));
  if (delay) await new Promise(resolve => setTimeout(resolve, delay));
  const entry = { ...article, ...fields, id: `created-${++created}`, kind, title: fields?.title ?? "", contentMd: fields?.contentMd ?? "" };
  createdEntries.unshift(entry);
  return entry;
};
desktop.save = async (_id, version) => { publicationTyping.saves++; return { version: version + 1 }; };
desktop.collections = async () => [];
desktop.entryCollections = async () => [];
desktop.imageStorageTarget = async () => null;
desktop.mcpStatus = async () => ({ running: false, config: { enabled: false, port: 8787, permission: "read" }, error: null });
desktop.recoveryList = async () => [];
desktop.recoveryPut = async () => {};
desktop.restoreNotice = async () => null;
desktop.syncActivity = async () => null;
desktop.syncStatus = async () => null;
desktop.syncWake = async () => {};
desktop.setWindowBackground = async () => {};
desktop.aiSettings = async () => ({ preferences: { enabled: true, defaultTarget: { kind: "model", id: "test" } }, agents: [],
  models: [{ id: "test", kind: "custom", name: "测试模型", endpoint: "http://localhost", model: "test", timeoutSeconds: 30 }] });
desktop.aiThreads = async () => [thread];
desktop.aiThread = async () => thread;
desktop.aiMessages = async () => [];
desktop.aiUpdateThread = async () => {};
desktop.wechatGraphics = async () => [];
desktop.wechatPublicationDefaults = async () => ({ schemaVersion: 1, recommendationCount: 5, recommendationAuthors: [], version: 0, updatedAt: 0 });
desktop.wechatRecommendations = async input => { publicationTyping.recommendations++; return { inputFingerprint: await recommendationFingerprint(input), items: [] }; };
desktop.resolveWechatRecommendations = async (_input, items) => ({ items, invalid: [] });
for (const event of ["onExit", "onHistory", "onHideRequested", "onSyncStatusChanged", "onWorkspaceChanged", "onTrashEmptied", "onAssetsChanged", "onBackupProgress", "onMcpStatusChanged"] as const) {
  desktop[event] = async () => () => {};
}
const priority = new URLSearchParams(location.search).has("priority");
const collapsed = new URLSearchParams(location.search).has("collapsed");
if (collapsed) {
  article.title = "发现 5 个宝藏开源 AI 视频工具！写文案、自动剪辑、生成宣传片，连剪映都能交给 AI！";
  second.title = "手写笔记、PDF批注和无限画布直接搬进笔记软件，学习效率翻倍";
}
if (priority) {
  localStorage.setItem("timeline-article-width", "480");
  localStorage.setItem("ai-sidebar-width", "420");
}
localStorage.setItem("view", JSON.stringify(new URLSearchParams(location.search).has("edit") ? "edit" : "preview"));
saveWorkspaceLayout({ section: "timeline", explorerOverride: !collapsed, timelineDirectory: priority ? "manual" : "shown", focusMode: false, aiOpen: true });
saveDocumentTabs("resize-fixture", { ids: [second.id, article.id], activeId: article.id });
createRoot(document.getElementById("root")!, { onUncaughtError(error, info) { console.error(error, info.componentStack); } }).render(<TooltipProvider><DesktopShell /></TooltipProvider>);
