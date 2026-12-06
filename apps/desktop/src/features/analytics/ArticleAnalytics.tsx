import { useState } from "react";
import { Button } from "@radix-ui/themes";
import { FileUp } from "lucide-react";
import type {
  AnalyticsArticleDetail as Detail, AnalyticsMetrics, AnalyticsPublication, AnalyticsReport,
} from "../../../../../packages/shared-types";
import { ActionError, useButtonFeedback } from "../../button-feedback";
import { analytics } from "./api";
import { ArticleReport } from "./ArticleReport";
import { displayMetric, metricNames, Metrics, MutationButton, periodText, QueryStatus, Trend, useAnalyticsQuery, useAnalyticsRevision } from "./shared";
import "./analytics.css";

const core = ["read_users", "share_users", "favorite_users", "like_users", "follow_users"];
const quality = ["completion_rate", "average_read_seconds"];

function ratio(metrics: AnalyticsMetrics, numerator: string, denominator: string): number | null {
  const a = metrics[numerator], b = metrics[denominator];
  return typeof a === "number" && typeof b === "number" && b > 0 ? a / b : null;
}

function ReportSummary({ report }: { report: AnalyticsReport }) {
  const summary = report.summary.data;
  const conversion = report.conversion?.data ?? {};
  return <>
    <Metrics fields={core.map(key => [key, summary[key]])} />
    <Metrics fields={quality.map(key => [key, summary[key]])} />
    <Metrics fields={[
      ["message_read_rate", ratio(conversion, "message_read_users", "delivered_users")],
      ["share_rate", ratio(summary, "share_users", "read_users")],
      ["favorite_rate", ratio(summary, "favorite_users", "read_users")],
      ["follow_rate", ratio(summary, "follow_users", "read_users")],
    ].map(([key, value]) => [String(key), value])} />
  </>;
}

function DailyReading({ data }: { data: Detail["daily"] }) {
  const [source, setSource] = useState("");
  const [metric, setMetric] = useState("read_users");
  const channels = [...new Set(data.map(point => point.source))].sort((a, b) => a.localeCompare(b, "zh-CN"));
  const active = channels.includes(source) ? source : channels[0] ?? "";
  const activeRows = data.filter(point => point.source === active);
  const metricOptions = ["read_users", "read_count", "share_users", "share_count"].filter(key =>
    activeRows.some(point => typeof point.metrics[key] === "number"));
  const activeMetric = metricOptions.includes(metric) ? metric : metricOptions[0] ?? metric;
  const byDay = new Map(activeRows.map(point => [point.date, point]));
  const points = [...new Set(data.map(point => point.date))].map(date => {
    const point = byDay.get(date);
    const value = point?.metrics[activeMetric];
    return { date, value: typeof value === "number" ? value : null, disputed: point?.pending.includes(activeMetric) };
  });
  const lastDate = data.at(-1)?.date;
  const onLastDay = data.filter(point => point.date === lastDate && point.source);
  return <>
    <section className="analytics-section">
      <div className="analytics-row"><h3>阅读趋势</h3>
        {channels.length > 1 && <select aria-label="传播渠道" value={active} onChange={event => setSource(event.target.value)}>
          {channels.map(channel => <option key={channel} value={channel}>{channel || "全部"}</option>)}
        </select>}
        {metricOptions.length > 1 && <select aria-label="趋势指标" value={activeMetric} onChange={event => setMetric(event.target.value)}>
          {metricOptions.map(key => <option key={key} value={key}>{metricNames[key]}</option>)}
        </select>}
      </div>
      <Trend points={points} caption={metricNames[activeMetric]} />
    </section>
    {onLastDay.length > 0 && <section className="analytics-section">
      <div className="analytics-row"><h3>阅读渠道</h3><span className="analytics-muted">{lastDate}</span></div>
      <table className="analytics-table analytics-report-table"><thead><tr><th>传播渠道</th><th>阅读人数</th></tr></thead>
        <tbody>{onLastDay.map(point => <tr key={point.source}><td>{point.source}</td>
          <td>{displayMetric(point.metrics.read_users)}{point.pending.includes("read_users") ? "（待确认）" : ""}</td></tr>)}</tbody>
      </table>
    </section>}
  </>;
}

export function ArticleDataView({ publicationId, full, accountId, accountName, onOpenEntry }: {
  publicationId: string; full?: boolean; accountId?: string; accountName?: string; onOpenEntry?(entryId: string): void;
}) {
  const [selected, setSelected] = useState<string>();
  const revision = useAnalyticsRevision(undefined, publicationId);
  const query = useAnalyticsQuery(
    JSON.stringify([publicationId, selected, Boolean(full)]), () => analytics.detail(publicationId, selected, Boolean(full)), revision,
  );
  // If a source was withdrawn while it was being inspected, return to the report list.
  if (!query.data) return <>
    {selected && query.error && <Button size="1" variant="soft" onClick={() => setSelected(undefined)}>返回最新导入</Button>}
    <QueryStatus {...query} />
  </>;
  const detail = query.data;
  if (accountId && detail.publication.accountId !== accountId) return <p className="analytics-empty">当前公众号暂无该发布记录</p>;
  const hasReport = Boolean(detail.report || detail.daily.length);
  if (!full && !hasReport) return <p className="analytics-empty">暂无已关联报表</p>;
  const bounds = detail.report?.daily.period ? periodText(detail.report.daily.period)
    : detail.daily.length ? `${detail.daily[0].date} 至 ${detail.daily[detail.daily.length - 1].date}` : null;
  const content = <>
    {!full && hasReport && <div className="analytics-row analytics-muted">
      {accountName && <span>{accountName}</span>}
      {bounds && <span>日明细 {bounds}</span>}
    </div>}
    {full && (detail.imports.length > 1 || selected || detail.pendingMetrics?.length > 0 && detail.imports.length > 0) && <label className="analytics-field analytics-report-version">报表版本
      <select aria-label="报表版本" value={selected ?? ""} onChange={event => setSelected(event.target.value || undefined)}>
        <option value="">当前生效数据</option>
        {detail.imports.map(item => <option key={item.id} value={item.id}>{new Date(item.importedAt).toLocaleString("zh-CN")}　{item.sourceName}</option>)}
      </select></label>}
    {!selected && detail.pendingMetrics?.length > 0 && <p className="analytics-muted">
      待确认：{detail.pendingMetrics.map(key => metricNames[key] ?? key).join("、")}
    </p>}
    {!full && detail.report && !detail.report.summary.period && <p className="analytics-muted">汇总统计区间未确认</p>}
    {!full && detail.report && <ReportSummary report={detail.report} />}
    {full && <ArticleReport detail={detail} onOpenEntry={onOpenEntry} />}
    {!full && detail.daily.length > 0 && <DailyReading data={detail.daily} />}
    {detail.benchmark && (detail.benchmark.current !== null || detail.benchmark.median !== null) && <section className={full ? "analytics-report-card" : "analytics-section"}>
      <h3>D7 同类阅读人数</h3>
      <dl className="analytics-metrics">
        <div><dt>本文</dt><dd>{displayMetric(detail.benchmark.current)}</dd></div>
        <div><dt>同类中位数</dt><dd>{displayMetric(detail.benchmark.median)}</dd></div>
        <div><dt>有效样本</dt><dd>{detail.benchmark.samples} 篇</dd></div>
        {detail.benchmark.current !== null && detail.benchmark.median !== null && <div>
          <dt>与中位数差值</dt><dd>{displayMetric(detail.benchmark.current - detail.benchmark.median)}</dd>
        </div>}
      </dl>
    </section>}
    {full && <>
      <CollectionTasks key={publicationId} publicationId={publicationId} revision={revision} onImported={query.retry} />
    </>}
  </>;
  return full ? <div className="analytics-report-sheet article-report-sheet">{content}</div> : content;
}

const taskLabels = {
  scheduled: "待到期", due: "待采集", overdue: "逾期", pending_confirmation: "待确认", complete: "已完成",
};

function CollectionTasks({ publicationId, revision, onImported }: { publicationId: string; revision: number; onImported(): void }) {
  const [mode, setMode] = useState("standard");
  const tasks = useAnalyticsQuery(`${publicationId}:${mode}`, () => analytics.tasks(publicationId, mode), revision);
  return <section className="analytics-report-card"><div className="analytics-row"><h3>采集计划</h3>
    <select aria-label="采集模式" value={mode} onChange={event => setMode(event.target.value)}>
      <option value="standard">标准</option><option value="light">轻量</option><option value="detailed">精细</option>
    </select></div>
    {tasks.data ? tasks.data.length ? <table className="analytics-table"><thead><tr>
      <th>观察窗口</th><th>目标日期</th><th>日趋势</th><th>累计快照</th><th>状态</th>
    </tr></thead><tbody>{tasks.data.map(task => <tr key={task.window}><td>D{task.window}</td><td>{task.targetDay}</td>
      <td>{task.trendCovered ? "已覆盖" : "缺失"}</td><td>{task.snapshotCovered ? "已覆盖" : "缺失"}</td><td>{taskLabels[task.status]}</td>
    </tr>)}</tbody></table> : <p className="analytics-empty">发布日未确认</p> : <QueryStatus {...tasks} />}
    <CollectionReport publicationId={publicationId} onImported={() => { tasks.retry(); onImported(); }} />
  </section>;
}

function CollectionReport({ publicationId, onImported }: { publicationId: string; onImported(): void }) {
  const feedback = useButtonFeedback();
  return <div className="analytics-collection-report">
    <div className="analytics-row">
      <Button size="1" variant="soft" {...feedback.props("import")}
        onClick={() => void feedback.run("import", async () => {
          const [path] = await analytics.pickFiles(false);
          if (!path) return false;
          const report = await analytics.previewCollectionReport(publicationId, path);
          await analytics.confirmCollectionReport(publicationId, path, report);
          onImported();
          return true;
        })}>{feedback.icon("import", <FileUp size={14} />, 14)}
        {feedback.label("import", "导入数据明细", "已导入")}
      </Button>
      <span className="analytics-muted">内容分析 → 已发表内容 → 文章详情 → 下载数据明细</span>
    </div>
    <ActionError error={feedback.error("import")} />
  </div>;
}

export function ArticleAnalyticsSidebar({ entryId, onFull }: {
  entryId: string;
  onFull(publication: AnalyticsPublication): void;
}) {
  const revision = useAnalyticsRevision();
  const results = useAnalyticsQuery(entryId, () => Promise.all([analytics.publicationsForEntry(entryId), analytics.accounts()]), revision);
  const [selected, setSelected] = useState<string>();
  const [publications, accounts] = results.data ?? [];
  const publication = publications?.find(item => item.id === selected) ?? publications?.[0];
  return <div className="analytics-sidebar">
    <div className="analytics-row analytics-header"><h2>数据</h2>
      <MutationButton success="已导入" disabled={!results.data} icon={<FileUp size={14} />} soft operation={async () => {
        const [path] = await analytics.pickFiles(false);
        if (!path) return false;
        await analytics.importArticle(path, entryId, publication?.accountId, publication);
        results.retry();
        return true;
      }}>导入报表</MutationButton>
    </div>
    {!results.data ? <QueryStatus {...results} /> : publication ? <>
      {publications && publications.length > 1 && <label className="analytics-field">发布记录
        <select value={publication.id} onChange={event => setSelected(event.target.value)}>
          {publications.map(item => <option key={item.id} value={item.id}>{accounts?.find(account => account.id === item.accountId)?.name}　{item.publishedOn ?? item.publishedTitle}</option>)}
        </select></label>}
      <ArticleDataView key={publication.id} publicationId={publication.id} accountName={accounts?.find(account => account.id === publication.accountId)?.name} />
      <Button size="1" variant="soft" onClick={() => onFull(publication)}>完整分析</Button>
    </> : <p className="analytics-empty">暂无已关联报表</p>}
  </div>;
}
