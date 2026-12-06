import { lazy, Suspense, useMemo, useState } from "react";
import { Button } from "@radix-ui/themes";
import type { AnalyticsArticleDetail, AnalyticsMetrics, AnalyticsReport } from "../../../../../packages/shared-types";
import { AnalyticsBars } from "./AnalyticsBars";
import { AnalyticsDate } from "./AnalyticsDate";
import { AnalyticsLine } from "./AnalyticsLine";
import { ArticleChannelChart, ArticleConversionChart, ArticleGenderChart } from "./ArticleReportCharts";
import { displayMetric, metricNames, periodText } from "./shared";
import "./article-report.css";

const AnalyticsRegionMap = lazy(() => import("./AnalyticsRegionMap").then(module => ({ default: module.AnalyticsRegionMap })));
const day = 86_400_000;
const dateAfter = (date: string, days: number) => new Date(Date.parse(date) + days * day).toISOString().slice(0, 10);
type AudienceRow = { name: string; metrics: AnalyticsMetrics };
const audienceRows = (block: AnalyticsReport["audiences"]["region"]) => Object.entries(block?.data ?? {})
  .filter(([, metrics]) => metrics.ratio != null || metrics.users != null).map(([name, metrics]) => ({ name, metrics }));

function DailyReportTable({ rows, metric }: { rows: AnalyticsArticleDetail["daily"]; metric: string }) {
  return <details className="analytics-trend-table"><summary>查看每日数值</summary>
    <table className="analytics-table article-data-table"><thead><tr><th>日期</th><th>{metricNames[metric]}</th></tr></thead>
      <tbody>{rows.map(point => <tr key={point.date}><td>{point.date}</td>
        <td>{displayMetric(point.metrics[metric])}{point.pending.includes(metric) ? "（待确认）" : ""}</td></tr>)}</tbody>
    </table>
  </details>;
}

function AudienceTable({ rows, label }: { rows: AudienceRow[]; label: string }) {
  const users = rows.some(row => typeof row.metrics.users === "number");
  const ratios = rows.some(row => row.metrics.ratio != null);
  return <div className="analytics-table-scroll"><table className="analytics-table article-data-table">
    <thead><tr><th scope="col">{label}</th>{users && <th scope="col">人数</th>}{ratios && <th scope="col">占比</th>}</tr></thead>
    <tbody>{rows.map(row => <tr key={row.name}><td>{row.name}</td>
      {users && <td>{displayMetric(row.metrics.users)}</td>}{ratios && <td>{displayMetric(row.metrics.ratio, "ratio")}</td>}
    </tr>)}</tbody>
  </table></div>;
}

function AudienceCard({ dimension, block }: { dimension: "gender" | "age"; block: NonNullable<AnalyticsReport["audiences"]["gender"]> }) {
  const rows = audienceRows(block);
  if (!rows.length) return null;
  const percent = rows.some(row => row.metrics.ratio != null);
  const key = percent ? "ratio" : "users";
  const chartRows = rows.flatMap(row => typeof row.metrics[key] === "number" ? [{ name: row.name, value: row.metrics[key] as number }] : []);
  const label = dimension === "gender" ? "性别" : "年龄";
  return <section className="article-panel" aria-label={label}><h3>{label}</h3>
    {block.period && <p className="analytics-muted">{periodText(block.period)}</p>}
    {dimension === "gender" ? <>
      <ArticleGenderChart rows={chartRows} percent={percent} />
      <ul className="article-gender-legend">{rows.map(row => <li key={row.name}>
        <span className="article-legend-dot" data-gender={row.name} aria-hidden="true" />
        <span>{row.name}</span><strong>{displayMetric(row.metrics[key], key)}</strong>
        {percent && typeof row.metrics.users === "number" && <span>{displayMetric(row.metrics.users)} 人</span>}
      </li>)}</ul>
      {rows.some(row => row.metrics.ratio != null && typeof row.metrics.ratio !== "number") && <AudienceTable rows={rows} label={label} />}
    </> : <>
      {chartRows.length > 0 && <AnalyticsBars rows={chartRows} label={percent ? "年龄占比" : "年龄人数"} percent={percent} color="var(--green-9)" valueLabels />}
      <details className="analytics-trend-table"><summary>详细数据</summary><AudienceTable rows={rows} label={label} /></details>
    </>}
  </section>;
}

function ConversionPanel({ title, metrics, keys }: { title: string; metrics: AnalyticsMetrics; keys: string[] }) {
  const present = keys.filter(key => metrics[key] != null);
  if (!present.length) return null;
  const rows = present.flatMap(key => key.endsWith("_users") && typeof metrics[key] === "number"
    ? [{ name: metricNames[key] ?? key, value: metrics[key] as number }] : []);
  return <section className="article-panel"><h3>{title}</h3>
    {rows.length > 1 && rows.some(row => row.value > 0) && <ArticleConversionChart rows={rows} label={title} />}
    <dl className="article-conversion-values">{present.map(key => <div key={key}><dt>{metricNames[key] ?? key}</dt><dd>{displayMetric(metrics[key], key)}</dd></div>)}</dl>
  </section>;
}

export function ArticleReport({ detail, onOpenEntry }: {
  detail: AnalyticsArticleDetail; onOpenEntry?(entryId: string): void;
}) {
  const report = detail.report;
  const values = report?.summary.data ?? {};
  const daily = useMemo(() => [...detail.daily].sort((a, b) => a.date.localeCompare(b.date)), [detail.daily]);
  const firstDate = detail.publication.publishedOn ?? daily[0]?.date;
  const [selectedDays, setDays] = useState<7 | 30>();
  const lastDate = daily.at(-1)?.date;
  const days = selectedDays ?? (firstDate && lastDate && Date.parse(lastDate) - Date.parse(firstDate) >= 7 * day ? 30 : 7);
  const [range, setRange] = useState<{ from: string; to: string }>();
  const [source, setSource] = useState("");
  const [metric, setMetric] = useState("read_users");
  const from = range?.from ?? firstDate;
  const to = range?.to ?? (firstDate ? dateAfter(firstDate, days - 1) : undefined);
  const filtered = daily.filter(point => (!from || point.date >= from) && (!to || point.date <= to));
  const channels = [...new Set(daily.map(point => point.source))];
  const activeSource = channels.includes(source) ? source : channels.find(channel => channel === "全部") ?? channels[0] ?? "";
  const readings = filtered.filter(point => point.source === activeSource);
  const readingMetrics = ["read_users", "read_count"].filter(key => daily.some(row => row.metrics[key] != null));
  const activeMetric = readingMetrics.includes(metric) ? metric : readingMetrics[0] ?? "read_users";
  const points = (key: string, rows = readings) => rows.map(point => ({ date: point.date,
    value: typeof point.metrics[key] === "number" ? point.metrics[key] as number : null, disputed: point.pending.includes(key) }));
  const shareSources = [...new Set(daily.filter(point => point.metrics.share_users != null || point.metrics.share_count != null)
    .map(point => point.source))];
  const shareSource = shareSources.find(channel => channel === "" || channel === "全部") ?? shareSources[0];
  const shares = filtered.filter(point => point.source === shareSource);
  const shareMetric = daily.some(point => point.source === shareSource && point.metrics.share_users != null) ? "share_users" : "share_count";
  const hasShares = daily.some(point => point.source === shareSource && point.metrics[shareMetric] != null);
  const lastChannelDate = filtered.filter(point => point.source && point.source !== "全部" && typeof point.metrics.read_users === "number").at(-1)?.date;
  const channelRows = filtered.filter(point => point.date === lastChannelDate && point.source && point.source !== "全部")
    .flatMap(point => typeof point.metrics.read_users === "number"
      ? [{ name: point.source, value: point.metrics.read_users, pending: point.pending.includes("read_users") }] : []);
  const primary = ["read_users", "average_read_seconds", "completion_rate", "follow_users", "listen_users", "read_count"].filter(key => values[key] != null);
  const interactions = Object.keys(values).filter(key => !primary.includes(key) && values[key] != null);
  const regionBlock = report?.audiences.region;
  const { regions, mapRows } = useMemo(() => {
    const regions = audienceRows(regionBlock);
    const metric = regions.some(row => typeof row.metrics.ratio === "number") ? "ratio" : "users";
    regions.sort((a, b) => (typeof b.metrics[metric] === "number" ? b.metrics[metric] as number : -1)
      - (typeof a.metrics[metric] === "number" ? a.metrics[metric] as number : -1));
    return { regions, mapRows: regions.map(row => ({ name: row.name,
      ratio: typeof row.metrics.ratio === "number" ? row.metrics.ratio : null,
      users: typeof row.metrics.users === "number" ? row.metrics.users : null })) };
  }, [regionBlock]);
  const gender = report?.audiences.gender;
  const age = report?.audiences.age;
  const conversion = report?.conversion;
  const conversionValues = { ...conversion?.data };
  const delivered = conversionValues.delivered_users, messageReaders = conversionValues.message_read_users;
  if (conversionValues.message_read_rate == null && typeof delivered === "number" && delivered > 0 && typeof messageReaders === "number") {
    conversionValues.message_read_rate = messageReaders / delivered;
  }
  const readingStages = ["delivered_users", "message_read_users", "first_share_users"];
  const readingConversionKeys = [...readingStages, ...Object.keys(conversionValues).filter(key =>
    !readingStages.includes(key) && !["total_share_users", "share_read_users"].includes(key))];
  return <div className="wechat-article-report">
    <div className={interactions.length ? "article-overview" : "article-overview article-overview-single"}>
      <section className="article-panel article-overview-main" aria-label="数据概况">
        <header className="article-report-heading"><div><h1>{detail.publication.publishedTitle}</h1>
          <p className="analytics-muted">{[detail.publication.publishedOn, report?.summary.period && periodText(report.summary.period)].filter(Boolean).join("　")}</p></div>
          {detail.publication.entryId && onOpenEntry && <Button size="1" variant="ghost" onClick={() => onOpenEntry(detail.publication.entryId!)}>打开原文章</Button>}
        </header>
        {primary.length > 0 && <dl className="article-kpis">{primary.map(key => <div key={key}>
          <dt>{key === "average_read_seconds" ? "平均阅读时长" : metricNames[key]}</dt>
          <dd>{key === "average_read_seconds" && typeof values[key] === "number"
            ? <>{displayMetric((values[key] as number) / 60)}<small>分钟</small></> : displayMetric(values[key], key)}</dd>
        </div>)}</dl>}
        {report && !report.summary.period && <p className="analytics-muted">统计区间未确认</p>}
        {!report && !daily.length && <p className="analytics-empty">暂无已关联报表</p>}
      </section>
      {interactions.length > 0 && <section className="article-panel article-interactions"><h3>互动</h3><dl>
        {interactions.map(key => <div key={key}><dt>{metricNames[key] ?? key}</dt><dd>{key === "reward_cents" && typeof values[key] === "number"
          ? `${displayMetric((values[key] as number) / 100)} 元` : displayMetric(values[key], key)}</dd></div>)}
      </dl></section>}
    </div>
    {daily.length > 0 && <section className="article-report-section"><h2>阅读分析</h2>
      <div className="article-panel">
        <div className="article-panel-heading"><h3>阅读趋势</h3>
          {readingMetrics.length > 1 && <div className="article-pills">{readingMetrics.map(key => <Button size="1" key={key}
            variant={activeMetric === key ? "soft" : "ghost"} aria-pressed={activeMetric === key} onClick={() => setMetric(key)}>{metricNames[key]}</Button>)}</div>}
        </div>
        {detail.publication.publishedOn && <div className="article-filter-row"><span>数据指标</span><div className="article-pills">
          {([7, 30] as const).map(value => <Button key={value} size="1" color="green" variant={!range && days === value ? "soft" : "ghost"}
            aria-pressed={!range && days === value} onClick={() => { setDays(value); setRange(undefined); }}>发表后{value}天</Button>)}
        </div></div>}
        {channels.length > 1 && <div className="article-filter-row"><span>传播渠道</span><div className="article-pills">
          {channels.map(channel => <Button size="1" key={channel} color="green" variant={activeSource === channel ? "soft" : "ghost"}
            aria-pressed={activeSource === channel} onClick={() => setSource(channel)}>{channel || "全部"}</Button>)}
        </div></div>}
        {from && to && <div className="article-filter-row"><span>数据时间</span><div className="analytics-row">
          <AnalyticsDate label="开始日期" value={from} max={to} onChange={value => setRange({ from: value, to })} />
          <span className="analytics-muted">至</span><AnalyticsDate label="结束日期" value={to} min={from} onChange={value => setRange({ from, to: value })} />
        </div></div>}
        <AnalyticsLine points={points(activeMetric)} label={metricNames[activeMetric]} start={from} end={to} filled={false} color="var(--indigo-9)" />
        <div className="article-chart-caption"><i />{metricNames[activeMetric]}</div>
        {readings.length > 0 && <DailyReportTable rows={readings} metric={activeMetric} />}
        {channelRows.length > 0 && <div className="article-channel-section"><div className="article-panel-heading"><h3>阅读渠道构成</h3><span className="analytics-muted">{lastChannelDate}</span></div>
          <ArticleChannelChart rows={channelRows} />
          <details className="analytics-trend-table"><summary>详细数据</summary>
            <table className="analytics-table article-data-table"><thead><tr><th>传播渠道</th><th>阅读人数</th></tr></thead>
              <tbody>{channelRows.map(row => <tr key={row.name}><td>{row.name}</td><td>{displayMetric(row.value)}{row.pending ? "（待确认）" : ""}</td></tr>)}</tbody>
            </table>
          </details>
        </div>}
      </div>
    </section>}
    {conversion && Object.values(conversion.data).some(value => value != null) && <section className="article-report-section">
      <div className="article-section-heading"><h2>转化分析</h2><span className="analytics-muted">{periodText(conversion.period)}</span></div>
      <div className="article-two-columns">
        <ConversionPanel title="阅读转化" metrics={conversionValues} keys={readingConversionKeys} />
        <ConversionPanel title="分享扩散分析" metrics={conversion.data} keys={["total_share_users", "share_read_users"]} />
      </div>
    </section>}
    {hasShares && <section className="article-report-section"><h2>分享分析</h2><div className="article-panel"><div className="article-panel-heading"><h3>分享趋势</h3>
      {shareSource && shareSource !== "全部" && <span className="analytics-muted">{shareSource}</span>}</div>
      <AnalyticsLine points={points(shareMetric, shares)} label={metricNames[shareMetric]} start={from} end={to} filled={false} color="var(--indigo-9)" />
      <div className="article-chart-caption"><i />{metricNames[shareMetric]}</div>
      <DailyReportTable rows={shares} metric={shareMetric} />
    </div></section>}
    {(gender || age || regions.length > 0) && <section className="article-report-section"><h2>用户画像</h2>
      <div className="article-two-columns">
        {gender && <AudienceCard dimension="gender" block={gender} />}
        {age && <AudienceCard dimension="age" block={age} />}
      </div>
      {regions.length > 0 && <section className="article-panel" aria-label="地域分布"><h3>地域分布</h3>
        {report?.audiences.region?.period && <p className="analytics-muted">{periodText(report.audiences.region.period)}</p>}
        <div className="article-region-layout"><Suspense fallback={<div className="article-map-state" role="status">正在加载地图…</div>}><AnalyticsRegionMap rows={mapRows} /></Suspense>
          <AudienceTable rows={regions} label="地域" />
        </div>
      </section>}
    </section>}
  </div>;
}
