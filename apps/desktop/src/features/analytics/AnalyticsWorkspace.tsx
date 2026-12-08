import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Button, ContextMenu } from "@radix-ui/themes";
import { FileText, FolderPlus, Rss, Settings2, TrendingUp } from "lucide-react";
import type {
  AnalyticsAccount, AnalyticsArticle, AnalyticsFilters, AnalyticsImportFilter, AnalyticsPublishedArticle, AnalyticsSort, Category, Tag,
} from "../../../../../packages/shared-types";
import { analytics } from "./api";
import { ArticleDataView } from "./ArticleAnalytics";
import { AnalyticsLine } from "./AnalyticsLine";
import { useButtonFeedback } from "../../button-feedback";
import { Tool } from "../../ui";
import { groupTimelineItems, timelineDayLabel, TimelineListGroup, TimelineLoadMore } from "../../workspace/timeline-list";
import { usePublishedArticles } from "./use-published-articles";
import { CoverThumbnail } from "../../workspace/Assets";
import { DataManagement, RegisterPublication, type ImportRequest } from "./DataManagement";
import { displayMetric, MutationButton, Pager, QueryStatus, Trend, useAnalyticsQuery, useAnalyticsRevision } from "./shared";
import { AnalyticsDate } from "./AnalyticsDate";
import { ArticleImportFilter } from "./ArticleImportFilter";
import { AnalyticsNavigation, type AnalyticsNavigationOptions } from "./AnalyticsNavigation";
import "./analytics.css";

const tabs = [
  ["overview", "总览"], ["articles", "文章"], ["topics", "选题"], ["fans", "粉丝"], ["management", "数据管理"],
] as const;
export type AnalyticsTab = typeof tabs[number][0];
export type AnalyticsRoute = {
  tab: AnalyticsTab; accountId?: string; entryId?: string; detailId?: string; advanced?: boolean; preferredEntryId?: string; importRequest?: ImportRequest;
};

const day = 86_400_000;
function beijingDate(daysAgo = 0) { return new Date(Date.now() + 8 * 3_600_000 - daysAgo * day).toISOString().slice(0, 10); }
function dateForTimeline(date: string) { return new Date(`${date}T12:00:00`); }

function AccountForm({ initialName, onCreated, onCancel }: {
  initialName: string; onCreated(account: AnalyticsAccount, restoreFocus: boolean): void; onCancel(restoreFocus: boolean): void;
}) {
  const [name, setName] = useState(initialName);
  const feedback = useButtonFeedback();
  const save = (restoreFocus: boolean) => {
    if (feedback.isLocked("save")) return;
    if (!name.trim()) { onCancel(restoreFocus); return; }
    void feedback.run("save", async () => { onCreated(await analytics.createAccount(name.trim()), restoreFocus); });
  };
  const error = feedback.error("save");
  return <li>
    <form className="folder-inline" aria-busy={feedback.props("save")["aria-busy"]}
      onSubmit={event => { event.preventDefault(); save(true); }}
      onBlur={event => {
        if (event.currentTarget.closest("[inert]") || event.currentTarget.contains(event.relatedTarget) || feedback.isLocked("save") || error) return;
        if (name.trim() === initialName) onCancel(false);
        else save(false);
      }}
      onKeyDown={event => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing || event.keyCode === 229 || feedback.status("save") === "pending") return;
        event.preventDefault(); event.stopPropagation(); onCancel(true);
      }}>
      <span className="folder-icon-badge" aria-hidden="true">{feedback.icon("save", <Rss size={14} />, 14)}</span>
      <input className="folder-inline-name" aria-label="公众号名称" value={name} maxLength={100} autoFocus readOnly={feedback.status("save") === "pending"}
        onFocus={event => event.currentTarget.select()} onChange={event => setName(event.target.value)} />
    </form>
    <p className="inline-error folder-inline-error" role="alert">{error}</p>
  </li>;
}

function OverviewPage({ filter, from, to, revision }: { filter: AnalyticsFilters; from: string; to: string; revision: number }) {
  const [source, setSource] = useState("");
  const query = useAnalyticsQuery(JSON.stringify([filter, from, to, source]), () => analytics.overview(filter, from, to, source), revision);
  const fans = useAnalyticsQuery(JSON.stringify([filter.accountId, from, to]), () => analytics.accountTrends(filter.accountId, from, to), revision);
  if (!query.data) return <QueryStatus {...query} />;
  const { coverage, trends, publishCounts } = query.data;
  const publicationsByDate = new Map(publishCounts);
  const options = [...new Set(["",source,...query.data.sources])].sort((a, b) => a.localeCompare(b, "zh-CN"));
  const byDate = new Map(trends.map(point => [point.date, point]));
  const dateRange = [];
  for (let date = Date.parse(from); date <= Date.parse(to); date += day) {
    dateRange.push(new Date(date).toISOString().slice(0, 10));
  }
  const last = trends[trends.length - 1]?.date;
  return <>
    <dl className="analytics-metrics analytics-overview-metrics">
      <div><dt>已导入报表 / 已登记发布</dt><dd>{coverage.imported} / {coverage.publications}</dd></div>
      <div><dt>D{filter.window} 阅读人数覆盖</dt><dd>{coverage.comparableReadUsers} / {coverage.mature}</dd></div>
      <div><dt>D{filter.window} 阅读次数覆盖</dt><dd>{coverage.comparableReadCount} / {coverage.mature}</dd></div>
      <div><dt>阅读人数中位数</dt><dd>{displayMetric(coverage.readUsersMedian)} <small>{coverage.comparableReadUsers} 篇</small></dd></div>
      <div><dt>同期消息阅读率</dt><dd>{displayMetric(coverage.messageReadRate, "message_read_rate")}</dd></div>
      <div><dt>每千名读者新增关注</dt><dd>{displayMetric(coverage.followsPerThousand)}</dd></div>
    </dl>
    {(coverage.publications > coverage.mature || last) && <div className="analytics-row analytics-muted">
      {last && <span>日明细截至 {last}</span>}
      {coverage.unknownDate > 0 && <span>{coverage.unknownDate} 篇发布日期待确认</span>}
      {coverage.publications - coverage.mature - coverage.unknownDate > 0 &&
        <span>{coverage.publications - coverage.mature - coverage.unknownDate} 篇观察窗口未到期</span>}
    </div>}
    <section className="analytics-section">
      <div className="analytics-row"><h3>阅读与来源趋势</h3>
        {options.length > 1 && <select aria-label="传播渠道" value={source} onChange={event => setSource(event.target.value)}>
          {options.map(option => <option key={option} value={option}>{option || "全部"}</option>)}
        </select>}
      </div>
      <Trend points={trends.length ? dateRange.map(date => ({
        date, value: byDate.get(date)?.readUsersSum ?? null, disputed: Boolean(byDate.get(date)?.disputed),
      })) : []}
        caption="文章日阅读人数合计" />
    </section>
    {publishCounts.length > 0 && <section className="analytics-section"><h3>发布趋势</h3>
      <Trend points={dateRange.map(date => ({ date, value: publicationsByDate.get(date) ?? 0 }))} caption="登记发布数" />
    </section>}
    {fans.data?.length ? <section className="analytics-section"><h3>公众号粉丝趋势</h3>
      <Trend points={fans.data.map(point => ({ date: point.date, value: point.followersTotal,
        disputed: point.pending.includes("followers_total") }))} caption="累计关注" />
    </section> : null}
  </>;
}

const metrics = [
  ["readUsers", "阅读人数"], ["readCount", "阅读次数"], ["shareUsers", "分享人数"],
  ["favoriteUsers", "收藏人数"], ["followUsers", "阅读后关注"], ["messageReadRate", "消息阅读率"],
] as const;

function ArticleTable({ rows, compareIds, onCompare, onDetail, onOpenEntry }: {
  rows: AnalyticsArticle[]; compareIds?: string[]; onCompare?(id: string): void;
  onDetail(id: string): void; onOpenEntry(id: string): void;
}) {
  return <div className="analytics-table-scroll"><table className="analytics-table analytics-article-table"><thead><tr>
    {compareIds && <th scope="col">对比</th>}<th scope="col">文章</th><th scope="col">发布日期</th>
    {metrics.map(([key, title]) => <th scope="col" key={key}>{title}</th>)}<th scope="col">覆盖</th><th scope="col">操作</th>
  </tr></thead><tbody>{rows.map(row => {
    const immature = row.windowEnd && row.windowEnd >= beijingDate();
    const eligible = metrics.some(([key]) => row[key] != null) && !immature;
    return <tr key={row.id}>
      {compareIds && <td><input type="checkbox" checked={compareIds.includes(row.id)}
        disabled={compareIds.length >= 10 && !compareIds.includes(row.id)}
        aria-label={`对比 ${row.title}`} onChange={() => onCompare?.(row.id)} /></td>}
      <td><button type="button" className="analytics-link" title={row.title} onClick={() => onDetail(row.id)}>{row.title}</button></td>
      <td>{row.publishedOn ?? "—"}</td>
      {metrics.map(([key]) => <td key={key}>{displayMetric(immature ? null : row[key], key === "messageReadRate" ? "message_read_rate" : undefined)}</td>)}
      <td>{!row.publishedOn ? "发布日期待确认" : immature ? "未到期" : eligible ? "有可比指标" : row.imported ? "无可比指标" : "未导入"}</td>
      <td>{row.entryId && <Button size="1" variant="soft" onClick={() => onOpenEntry(row.entryId!)}>原文章</Button>}</td>
    </tr>;
  })}</tbody></table></div>;
}

function ArticlesPage({ filter, revision, onDetail, onOpenEntry }: {
  filter: AnalyticsFilters; revision: number; onDetail(id: string): void; onOpenEntry(id: string): void;
}) {
  const [offset, setOffset] = useState(0);
  const [sort, setSort] = useState<AnalyticsSort>("published");
  const [selected, setSelected] = useState<string[]>([]);
  const [comparing, setComparing] = useState(false);
  const rows = useAnalyticsQuery(comparing ? null : JSON.stringify([filter, sort, offset]), () => analytics.articles(filter, sort, offset), revision);
  const comparison = useAnalyticsQuery(comparing ? JSON.stringify([filter, selected]) : null,
    () => analytics.compare(filter, selected), revision);
  return <>
    <div className="analytics-row">
      {!comparing && <label className="analytics-field analytics-field-inline">排序
        <select value={sort} onChange={event => { setSort(event.target.value as AnalyticsSort); setOffset(0); }}>
          <option value="published">发布日期</option>{metrics.map(([key, title]) => <option key={key} value={key}>{title}</option>)}
        </select></label>}
      <Button size="1" variant="soft" disabled={!comparing && selected.length < 2}
        onClick={() => setComparing(value => !value)}>{comparing ? "返回列表" : `对比文章（${selected.length}）`}</Button>
    </div>
    {comparing ? comparison.data ? <>
      <h3>D{filter.window} 同期对比</h3>
      <ArticleTable rows={comparison.data} onDetail={onDetail} onOpenEntry={onOpenEntry} />
    </> : <QueryStatus {...comparison} /> : rows.data ? <>
      {rows.data.length > 0 ? <ArticleTable rows={rows.data} compareIds={selected}
        onCompare={id => setSelected(current => current.includes(id) ? current.filter(item => item !== id) : [...current, id])}
        onDetail={onDetail} onOpenEntry={onOpenEntry} /> : <p className="analytics-empty">暂无符合条件的发布记录</p>}
      <Pager offset={offset} count={rows.data.length} change={setOffset} />
    </> : <QueryStatus {...rows} />}
    {!comparing && <RegisterPublication accountId={filter.accountId} onDone={rows.retry} />}
  </>;
}

function TopicsPage({ filter, revision }: { filter: AnalyticsFilters; revision: number }) {
  const query = useAnalyticsQuery(JSON.stringify(filter), () => analytics.topics(filter), revision);
  if (!query.data) return <QueryStatus {...query} />;
  if (!query.data.length) return <p className="analytics-empty">暂无可用于 D{filter.window} 分类分析的阅读人数</p>;
  return <table className="analytics-table"><thead><tr>
    <th scope="col">分类</th><th scope="col">有效样本</th><th scope="col">D{filter.window} 阅读人数中位数</th>
  </tr></thead><tbody>{query.data.map(topic => <tr key={topic.categoryId ?? ""}>
    <td>{topic.name}</td><td>{topic.samples}</td><td>{displayMetric(topic.medianReadUsers)}</td>
  </tr>)}</tbody></table>;
}

function FansPage({ filter, from, to, revision, onDetail, onOpenEntry }: {
  filter: AnalyticsFilters; from: string; to: string; revision: number; onDetail(id: string): void; onOpenEntry(id: string): void;
}) {
  const [draftDate, setDraftDate] = useState(beijingDate());
  const [draftTotal, setDraftTotal] = useState("");
  const [metric, setMetric] = useState<"followersTotal" | "newFollowers" | "unfollows" | "netFollowers">("followersTotal");
  const query = useAnalyticsQuery(JSON.stringify([filter.accountId, from, to]),
    () => analytics.accountTrends(filter.accountId, from, to), revision);
  const draft = useAnalyticsQuery(`${filter.accountId}:${draftDate}`,
    () => analytics.accountTrends(filter.accountId, draftDate, draftDate), revision);
  const articles = useAnalyticsQuery(JSON.stringify(filter), () => analytics.articles(filter, "followUsers", 0), revision);
  const previous = draft.data?.[0]?.manualTotal ?? null;
  const ranked = articles.data?.filter(row => row.followUsers !== null && row.windowEnd && row.windowEnd < beijingDate()) ?? [];
  const accountMetrics = { followersTotal: "累计关注", newFollowers: "新增关注", unfollows: "取消关注", netFollowers: "净增关注" };
  const conflictKeys = { followersTotal: "followers_total", newFollowers: "new_followers", unfollows: "unfollows", netFollowers: "net_followers" };
  return <>
    <section className="analytics-section"><div className="analytics-row"><h3>公众号粉丝趋势</h3>
      <select aria-label="粉丝趋势指标" value={metric} onChange={event => setMetric(event.target.value as typeof metric)}>
        {Object.entries(accountMetrics).map(([key, label]) => <option value={key} key={key}>{label}</option>)}
      </select></div>
      {query.data ? <Trend caption={accountMetrics[metric]} points={query.data.map(point => ({
        date: point.date, value: point[metric],
        disputed: point.pending.includes(conflictKeys[metric]) || metric !== "followersTotal" && point.pending.includes("follower_growth"),
      }))} />
        : <QueryStatus {...query} />}
      <details className="analytics-maintenance"><summary>录入粉丝总数</summary>
        <div className="analytics-row analytics-actions">
          <label className="analytics-field">统计日期<AnalyticsDate label="统计日期" value={draftDate} max={beijingDate()} onChange={value => { if (value) setDraftDate(value); }} /></label>
          <label className="analytics-field">粉丝总数<input type="number" min="0" step="1" value={draftTotal} placeholder={previous?.toString()}
            onChange={event => setDraftTotal(event.target.value)} /></label>
          <MutationButton success="已保存" disabled={!draft.data || !draftTotal.trim() || !Number.isSafeInteger(Number(draftTotal)) || Number(draftTotal) < 0}
            operation={async () => {
              await analytics.recordFollowers(filter.accountId, draftDate, Number(draftTotal), previous);
              setDraftTotal(""); draft.retry(); query.retry();
            }}>保存该日粉丝总数</MutationButton>
        </div>
        {draft.error && <QueryStatus {...draft} />}
      </details>
    </section>
    <section className="analytics-section"><h3>D{filter.window} 文章阅读后关注</h3>
      {articles.data ? ranked.length ? <ArticleTable rows={ranked} onDetail={onDetail} onOpenEntry={onOpenEntry} />
        : <p className="analytics-empty">暂无同期文章关注数据</p> : <QueryStatus {...articles} />}
    </section>
  </>;
}

function Dashboard({ account, route, onRoute, categories, tags, onOpenEntry }: {
  account: AnalyticsAccount; route: AnalyticsRoute; onRoute(route: AnalyticsRoute): void;
  categories: Category[]; tags: Tag[]; onOpenEntry(id: string): void;
}) {
  const [window, setWindow] = useState(7);
  const [categoryId, setCategory] = useState("");
  const [tagId, setTag] = useState("");
  const [from, setFrom] = useState(() => beijingDate(29));
  const [to, setTo] = useState(beijingDate);
  const [publishedFrom, setPublishedFrom] = useState("");
  const [publishedTo, setPublishedTo] = useState("");
  const revision = useAnalyticsRevision(account.id);
  const filter: AnalyticsFilters = {
    accountId: account.id, window,
    ...(categoryId && { categoryId }), ...(tagId && { tagId }),
    ...(publishedFrom && { publishedFrom }), ...(publishedTo && { publishedTo }),
  };
  const showDetail = (id: string) => onRoute({ ...route, detailId: id, accountId: account.id });
  const calendar = route.tab === "overview" || route.tab === "fans";
  return <div className="analytics-body">
    {route.tab !== "management" && <div className="analytics-filters">
      {calendar && <div className="analytics-row analytics-filter-row">
        <span className="analytics-filter-label">自然日趋势</span>
        <label className="analytics-date">开始日期<AnalyticsDate label="开始日期" value={from} max={to} onChange={value => { if (value) setFrom(value); }} /></label>
        <label className="analytics-date">结束日期<AnalyticsDate label="结束日期" value={to} min={from} onChange={value => { if (value) setTo(value); }} /></label>
      </div>}
      <div className="analytics-row analytics-filter-row">
        <span className="analytics-filter-label">发布同期</span>
        <label className="analytics-date">发布自<AnalyticsDate label="发布自" optional value={publishedFrom} max={publishedTo || undefined} onChange={value => setPublishedFrom(value)} /></label>
        <label className="analytics-date">截至<AnalyticsDate label="截至" optional value={publishedTo} min={publishedFrom || undefined} onChange={value => setPublishedTo(value)} /></label>
        <select aria-label="观察窗口" value={window} onChange={event => setWindow(Number(event.target.value))}>
          {[1, 7, 29].map(value => <option key={value} value={value}>D{value}</option>)}
        </select>
        <select aria-label="分类" value={categoryId} onChange={event => setCategory(event.target.value)}>
          <option value="">全部分类</option>{categories.map(category => <option key={category.id} value={category.id}>{category.name}</option>)}
        </select>
        <select aria-label="标签" value={tagId} onChange={event => setTag(event.target.value)}>
          <option value="">全部标签</option>{tags.map(tag => <option key={tag.id} value={tag.id}>{tag.name}</option>)}
        </select>
      </div>
    </div>}
    {route.tab === "overview" && <OverviewPage filter={filter} from={from} to={to} revision={revision} />}
    {route.tab === "articles" && <ArticlesPage key={JSON.stringify(filter)} filter={filter} revision={revision} onDetail={showDetail} onOpenEntry={onOpenEntry} />}
    {route.tab === "topics" && <TopicsPage filter={filter} revision={revision} />}
    {route.tab === "fans" && <FansPage filter={filter} from={from} to={to} revision={revision} onDetail={showDetail} onOpenEntry={onOpenEntry} />}
    {route.tab === "management" && <DataManagement key={account.id} accountId={account.id} request={route.importRequest}
      preferredEntryId={route.preferredEntryId} onConsume={() => onRoute({ ...route, importRequest: undefined })} onOpen={showDetail} />}
  </div>;
}

const growthMetrics = [
  ["newFollowers", "新增关注", "new_followers"], ["unfollows", "取消关注", "unfollows"],
  ["netFollowers", "净增关注", "net_followers"], ["followersTotal", "累计关注", "followers_total"],
] as const;

function AccountReport({ account, revision, browse }: { account: AnalyticsAccount; revision: number; browse(tab: AnalyticsTab): void }) {
  const [range, setRange] = useState<{ from: string; to: string }>();
  const [metric, setMetric] = useState(0);
  const result = useAnalyticsQuery(JSON.stringify([account.id, range]), () => analytics.accountTrends(account.id, range?.from, range?.to), revision);
  const rows = result.data ?? [];
  const last = rows.at(-1);
  const from = range?.from ?? (last ? new Date(Date.parse(last.date) - 30 * day).toISOString().slice(0, 10) : beijingDate(30));
  const to = range?.to ?? last?.date ?? beijingDate();
  const available = growthMetrics.filter(([key]) => rows.some(row => row[key] !== null));
  const [field] = growthMetrics[metric];
  const viewMetric = available.find(([key]) => key === field) ?? available[0];
  const dailyRows = [...rows].reverse();
  return <div className="analytics-report-sheet">
    <header className="analytics-report-head"><div><h1>{account.name}的运营数据</h1>{last && <p className="analytics-muted">统计至 {last.date}</p>}</div>
      <Button size="1" variant="soft" onClick={() => browse("management")}>数据管理</Button>
    </header>
    {last && growthMetrics.some(([key]) => last[key] !== null) && <section className="analytics-report-card"><dl className="analytics-report-kpis">
      {growthMetrics.map(([key, name, pending]) => last[key] !== null && <div key={key}><dt>{name}</dt>
        <dd>{displayMetric(last[key])}</dd>{(last.pending.includes(pending) || key !== "followersTotal" && last.pending.includes("follower_growth")) && <small>待确认</small>}</div>)}
    </dl></section>}
    <section className="analytics-report-card"><h2>粉丝趋势</h2>
      <div className="analytics-row analytics-report-controls">
        <label className="analytics-date">开始日期<AnalyticsDate label="开始日期" value={from} max={to} onChange={value => { if (value) setRange({ from: value, to }); }} /></label>
        <label className="analytics-date">结束日期<AnalyticsDate label="结束日期" value={to} min={from} onChange={value => { if (value) setRange({ from, to: value }); }} /></label>
      </div>
      {!result.data ? <QueryStatus {...result} /> : !viewMetric ? <p className="analytics-empty">暂无粉丝日报</p> : <>
        <div className="analytics-row analytics-report-controls" aria-label="粉丝趋势指标">
          {available.map(([key, name]) => <Button key={key} size="1" variant={viewMetric[0] === key ? "soft" : "ghost"}
            aria-pressed={viewMetric[0] === key} onClick={() => setMetric(growthMetrics.findIndex(([item]) => item === key))}>{name}</Button>)}
        </div>
        <AnalyticsLine label={viewMetric[1]} start={from} end={to} points={rows.map(row => ({
          date: row.date, value: row[viewMetric[0]], disputed: row.pending.includes(viewMetric[2])
            || viewMetric[0] !== "followersTotal" && row.pending.includes("follower_growth"),
        }))} />
      </>}
    </section>
    {dailyRows.length > 0 && <section className="analytics-report-card"><h2>每日明细</h2>
      <div className="analytics-table-scroll"><table className="analytics-table analytics-report-table"><thead><tr><th scope="col">日期</th>
        {available.map(([key, name]) => <th scope="col" key={key}>{name}</th>)}</tr></thead>
        <tbody>{dailyRows.map(row => <tr key={row.date}><th scope="row">{row.date}</th>
          {available.map(([key, , pending]) => <td key={key}>{displayMetric(row[key])}{row[key] !== null && (row.pending.includes(pending)
            || key !== "followersTotal" && row.pending.includes("follower_growth")) ? "（待确认）" : ""}</td>)}</tr>)}</tbody>
      </table></div>
    </section>}
    <div className="analytics-row analytics-report-controls" aria-label="更多分析">
      <Button size="1" variant="ghost" onClick={() => browse("overview")}>文章覆盖</Button>
      <Button size="1" variant="ghost" onClick={() => browse("articles")}>文章对比</Button>
      <Button size="1" variant="ghost" onClick={() => browse("topics")}>选题</Button>
      <Button size="1" variant="ghost" onClick={() => browse("fans")}>粉丝录入</Button>
    </div>
  </div>;
}

type WorkspaceProps = AnalyticsNavigationOptions & { route: AnalyticsRoute; onRoute(route: AnalyticsRoute): void; categories: Category[];
  tags: Tag[]; onOpenEntry(id: string): void; contentRevision: number; onAccountsLoaded?(hasAccounts: boolean): void };

function AccountArticles({ account, route, onRoute, contentRevision, categories, tags, onOpenEntry, navigationVisible, children }: WorkspaceProps & { account: AnalyticsAccount;
  children(articles: (toggle: ReactNode) => ReactNode, report: ReactNode): ReactNode }) {
  const [today, setToday] = useState(beijingDate);
  useEffect(() => {
    const update = () => setToday(beijingDate());
    const timer = window.setTimeout(update, Date.parse(`${today}T00:00:00+08:00`) + day - Date.now() + 100);
    window.addEventListener("focus", update);
    return () => { window.clearTimeout(timer); window.removeEventListener("focus", update); };
  }, [today]);
  const [filterScope, setFilterScope] = useState<{ accountId: string; filter?: AnalyticsImportFilter }>({ accountId: account.id });
  const importFilter = filterScope.accountId === account.id ? filterScope.filter : undefined;
  const articleScroll = useRef<HTMLDivElement>(null);
  const retainedScrollTop = useRef(0);
  useLayoutEffect(() => {
    const element = articleScroll.current!;
    let disposed = false;
    queueMicrotask(() => { if (!disposed) element.scrollTop = retainedScrollTop.current; });
    return () => { disposed = true; retainedScrollTop.current = element.scrollTop; };
  }, []);
  const scrollAccount = useRef(account.id);
  useEffect(() => {
    if (scrollAccount.current === account.id) return;
    scrollAccount.current = account.id;
    setFilterScope(current => current.accountId === account.id ? current : { accountId: account.id });
    articleScroll.current?.scrollTo({ top: 0 });
  }, [account.id]);
  const revision = useAnalyticsRevision(account.id);
  const result = usePublishedArticles(account.id, revision + contentRevision, importFilter);
  const articles = result.data ?? [];
  const selected = articles.find(item => route.entryId === item.entryId || route.detailId && item.publicationId === route.detailId)
    ?? (!route.entryId && !route.detailId ? articles[0] : undefined);
  const publicationId = route.detailId ?? selected?.publicationId;
  function open(article: AnalyticsPublishedArticle) {
    onRoute({ tab: "articles", accountId: account.id, entryId: article.entryId });
  }
  const renderMode = route.advanced ? "advanced" : route.tab === "articles" && route.detailId ? "report" : route.tab;
  const groups = groupTimelineItems(articles, article => article.publishedOn ? dateForTimeline(article.publishedOn) : null,
    dateForTimeline(today));
  return children(accountToggle =>
    <section className="timeline-pane analytics-published-column" aria-label="已发布文章" inert={!navigationVisible}>
      <header className="section-bar explorer-title timeline-heading">
        <div className="timeline-folder-title">{accountToggle}<FileText size={16} aria-hidden="true" /><h1>已发布文章</h1></div>
        <div className="button-strip"><ArticleImportFilter key={account.id} value={importFilter} onChange={filter => {
          setFilterScope({ accountId: account.id, filter });
          articleScroll.current?.scrollTo({ top: 0 });
          if (renderMode === "articles" || renderMode === "report") onRoute({ tab: "articles", accountId: account.id });
        }} /></div>
      </header>
      <div className="timeline-content">
        <div ref={articleScroll} className="timeline-entries explorer-list-scroll" aria-busy={result.pending}>
          {!result.data ? <div className="timeline-feedback"><QueryStatus {...result} /></div>
            : articles.length === 0 ? <p className="timeline-feedback muted-text">{importFilter ? "暂无符合条件的文章" : "暂无已发布文章"}</p> : <>
              {groups.map(({ label, period, items }) => <TimelineListGroup key={period} scope={`analytics:${account.id}`} label={label} period={period}>
                {items.map(article => {
                  const title = article.title || "未命名文章";
                  const metaId = article.publishedOn ? `analytics-article-meta-${article.entryId}` : undefined;
                  return <li key={article.entryId} className="timeline-item"><div className="plain-button timeline-entry">
                    <button type="button" id={`analytics-article-${article.entryId}`} className="timeline-entry-open" aria-label={title} aria-describedby={metaId} title={title} onClick={() => open(article)}
                      aria-current={(renderMode === "articles" || renderMode === "report") && selected?.entryId === article.entryId ? "true" : undefined} />
                    <span className="timeline-entry-copy"><strong>{title}</strong>
                      {article.preview?.summary && <span className="timeline-summary">{article.preview.summary}</span>}
                      {!!article.preview?.tags?.length && <span className="timeline-entry-tags">
                        {article.preview.tags.map(tag => <span key={tag}>{tag}</span>)}
                      </span>}
                      {metaId && <span className="timeline-entry-meta" id={metaId}>
                        <span className="analytics-collection-markers">{[1, 7, 29].map(window => {
                          const imported = article.importedWindows.includes(window);
                          const overdue = Date.parse(`${article.publishedOn}T00:00:00Z`) + (window + 1) * day < Date.parse(today);
                          const state = imported ? "imported" : overdue ? "overdue" : "waiting";
                          const label = `D${window} ${imported ? "已导入" : overdue ? "逾期未导入" : "未导入"}`;
                          return <span key={window} className="analytics-collection-marker" data-state={state}
                            role="img" aria-label={label} title={label}>D{window}</span>;
                        })}</span>
                        {article.publishedOn && <time dateTime={article.publishedOn}>{timelineDayLabel.format(dateForTimeline(article.publishedOn))}</time>}
                      </span>}
                    </span>
                    {article.preview?.image && <CoverThumbnail key={article.preview.image} source={article.preview.image} />}
                  </div></li>;
                })}
              </TimelineListGroup>)}
            </>}
          {result.data && result.error && <QueryStatus {...result} />}
          {result.nextOffset != null && <TimelineLoadMore offset={result.nextOffset} pending={result.pending}
            disabled={Boolean(result.error)} error={result.moreError} onLoad={result.more} />}
        </div>
      </div>
    </section>,
    <section key={account.id} className="analytics-report-column" aria-label="运营报表">
      <nav className="analytics-row analytics-task-tabs" aria-label="公众号视图">
        {(["articles", "overview", "management"] as const).map(tab => <Button key={tab} size="1"
          variant={route.tab === tab && !route.advanced ? "soft" : "ghost"} aria-pressed={route.tab === tab && !route.advanced}
          onClick={() => onRoute({ ...route, tab, advanced: false, importRequest: undefined, preferredEntryId: undefined })}>
          {{ articles: "文章", overview: "总览", management: "数据管理" }[tab]}</Button>)}
      </nav>
      {renderMode === "overview" ? <AccountReport account={account} revision={revision} browse={tab => {
        onRoute({ tab, accountId: account.id, advanced: tab !== "management" });
      }} /> : renderMode === "management" || renderMode === "advanced" || renderMode === "topics" || renderMode === "fans" ? <>
        <header className="analytics-report-head"><h1>{renderMode === "management" ? "数据管理" : tabs.find(([id]) => id === route.tab)?.[1]}</h1>
          {renderMode === "advanced" && <Button size="1" variant="soft" onClick={() => onRoute({ tab: "overview", accountId: account.id })}>总体运营数据</Button>}
        </header>
        <Dashboard account={account} route={route} onRoute={onRoute}
          categories={categories} tags={tags} onOpenEntry={onOpenEntry} />
      </> : publicationId ? <ArticleDataView key={publicationId} publicationId={publicationId} full accountId={account.id} onOpenEntry={onOpenEntry} />
        : selected ? <div className="analytics-report-sheet"><header className="analytics-report-head"><div><h1>{selected.title}</h1>
          {selected.publishedOn && <p className="analytics-muted">{selected.publishedOn}</p>}</div><div className="analytics-row">
          <Button size="1" variant="soft" onClick={() => onOpenEntry(selected.entryId)}>打开原文章</Button>
          <MutationButton soft success="已导入" operation={async () => {
            const [path] = await analytics.pickFiles(false);
            if (!path) return false;
            const { publicationId } = await analytics.importArticle(path, selected.entryId, account.id);
            result.retry();
            if (publicationId) onRoute({ tab: "articles", accountId: account.id, entryId: selected.entryId, detailId: publicationId });
            return true;
          }}>导入报表</MutationButton>
          </div></header><p className="analytics-empty">暂无已关联报表</p></div> : null}
    </section>);
}

export function AnalyticsWorkspace(props: WorkspaceProps) {
  const { route, onRoute } = props;
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<AnalyticsAccount>();
  const accounts = useAnalyticsQuery("analytics-accounts", analytics.accounts, useAnalyticsRevision());
  useEffect(() => {
    if (created && accounts.data?.some(account => account.id === created.id)) setCreated(undefined);
  }, [accounts.data, created]);
  const items = [...(accounts.data ?? [])];
  if (created && !items.some(item => item.id === created.id)) items.push(created);
  const selected = items.find(item => item.id === route.accountId) ?? items[0];
  const hasAccounts = Boolean(selected);
  useLayoutEffect(() => {
    if (accounts.data) props.onAccountsLoaded?.(hasAccounts);
  }, [accounts.data, hasAccounts, props.onAccountsLoaded]);
  const activeRoute: AnalyticsRoute = route.accountId && route.accountId !== selected?.id
    ? { tab: "articles", accountId: selected?.id } : route;
  const accountRoute = (account: AnalyticsAccount, tab: AnalyticsTab) => onRoute({ tab, accountId: account.id });
  let initialName = "未命名";
  for (let suffix = 2; items.some(item => item.name === initialName); suffix++) initialName = `未命名 ${suffix}`;
  const accountColumn = (accountToggle: ReactNode) =>
    <aside className="sidebar-workspace explorer analytics-account-column" aria-label="公众号" inert={!props.navigationVisible}>
      <header className="directory-tools">
        <Tool id="add-analytics-account" className="chrome-icon" label="新建公众号" disabled={creating}
          onClick={() => setCreating(true)}><FolderPlus size={16} /></Tool>
        {accountToggle}
      </header>
      <div className="explorer-scroll explorer-list-scroll" aria-busy={!accounts.data && !accounts.error}>
        <ul className="explorer-content folder-tree timeline-folders" aria-label="公众号">
          <li className="tree-section-title">公众号</li>
          {!accounts.data && <li className="explorer-empty"><QueryStatus {...accounts} /></li>}
          {items.map(account => <li className="tree-folder" key={account.id}>
            <div className="folder-row">
              <span className="timeline-folder-toggle" aria-hidden="true" />
              <ContextMenu.Root>
                <ContextMenu.Trigger>
                  <button id={`analytics-account-${account.id}`} className="plain-button folder-select" type="button"
                    aria-current={account.id === selected?.id ? "true" : undefined}
                    aria-haspopup="menu" onClick={() => accountRoute(account, "articles")} onKeyDown={event => {
                      if (event.key !== "ContextMenu" && !(event.key === "F10" && event.shiftKey)) return;
                      event.preventDefault();
                      if (event.repeat) return;
                      const button = event.currentTarget;
                      const bounds = button.getBoundingClientRect();
                      button.dispatchEvent(new MouseEvent("contextmenu", {
                        bubbles: true, cancelable: true, button: 2, clientX: bounds.left + 12, clientY: bounds.bottom,
                      }));
                    }}>
                    <span className="folder-icon folder-icon-badge" aria-hidden="true"><Rss size={14} /></span>
                    <span>{account.name}</span>
                  </button>
                </ContextMenu.Trigger>
                <ContextMenu.Content size="1" aria-label="公众号操作">
                  <ContextMenu.Item onSelect={() => accountRoute(account, "overview")}><TrendingUp size={15} />总体运营数据</ContextMenu.Item>
                  <ContextMenu.Item onSelect={() => accountRoute(account, "management")}><Settings2 size={15} />数据管理</ContextMenu.Item>
                </ContextMenu.Content>
              </ContextMenu.Root>
            </div>
          </li>)}
          {creating && <AccountForm initialName={initialName} onCreated={(account, restoreFocus) => {
            setCreated(account); setCreating(false); accounts.retry();
            onRoute({ tab: activeRoute.importRequest ? "management" : "articles", accountId: account.id,
              importRequest: activeRoute.importRequest, preferredEntryId: activeRoute.preferredEntryId });
            if (restoreFocus) requestAnimationFrame(() => {
              if (document.activeElement === document.body) document.getElementById(`analytics-account-${account.id}`)?.focus();
            });
          }} onCancel={restoreFocus => {
            setCreating(false);
            if (restoreFocus) requestAnimationFrame(() => document.getElementById("add-analytics-account")?.focus());
          }} />}
        </ul>
      </div>
    </aside>;
  const layout = (articles?: (toggle: ReactNode) => ReactNode, report?: ReactNode) =>
    <AnalyticsNavigation {...props} hasArticles={Boolean(selected) && activeRoute.tab === "articles" && !activeRoute.advanced}
      account={accountColumn} articles={articles} report={report} />;
  return <section className="analytics-workspace" aria-label="运营分析">
    {!accounts.data && !accounts.error ? <div className="analytics-report-content"><QueryStatus {...accounts} /></div>
      : selected ? <AccountArticles {...props} route={activeRoute} account={selected}>{layout}</AccountArticles> : layout()}
  </section>;
}
