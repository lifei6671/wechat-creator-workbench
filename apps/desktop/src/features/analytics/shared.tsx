import { AnalyticsLine } from "./AnalyticsLine";
import { useEffect, useEffectEvent, useState, type ReactNode } from "react";
import { Button } from "@radix-ui/themes";
import { listen } from "@tauri-apps/api/event";
import type { AnalyticsMetric, AnalyticsPeriod } from "../../../../../packages/shared-types";
import { ActionError, useButtonFeedback } from "../../button-feedback";
import { errorMessage } from "../../desktop";

type Result<T> = { key: string; data?: T; error?: string };

export function useAnalyticsQuery<T>(key: string | null, load: () => Promise<T>, revision = 0) {
  const fetch = useEffectEvent(load);
  const [retry, setRetry] = useState(0);
  const [result, setResult] = useState<Result<T>>();
  useEffect(() => {
    if (key === null) return;
    let current = true;
    void fetch().then(
      data => { if (current) setResult({ key, data }); },
      error => { if (current) setResult({ key, error: errorMessage(error) }); },
    );
    return () => { current = false; };
  }, [key, revision, retry]);
  const current = result?.key === key ? result : undefined;
  return {
    data: current?.data,
    error: current?.error,
    retry: () => setRetry(value => value + 1),
  };
}

type Changed = { accountId: string | null; publicationId: string | null };

export function useAnalyticsRevision(accountId?: string, publicationId?: string) {
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let disposed = false;
    let timer: number | undefined;
    const listeners: (() => void)[] = [];
    const bump = () => {
      if (disposed || timer !== undefined) return;
      timer = window.setTimeout(() => { timer = undefined; setRevision(value => value + 1); }, 100);
    };
    const attach = async () => {
      const registrations = [listen<Changed>("analytics-changed", ({ payload }) => {
        if ((!accountId || !payload.accountId || accountId === payload.accountId)
          && (!publicationId || !payload.publicationId || publicationId === payload.publicationId)) bump();
      })];
      for (const result of await Promise.allSettled(registrations)) {
        if (result.status === "fulfilled") {
          if (disposed) result.value();
          else listeners.push(result.value);
        }
      }
    };
    void attach();
    return () => {
      disposed = true;
      if (timer !== undefined) window.clearTimeout(timer);
      listeners.forEach(unlisten => unlisten());
    };
  }, [accountId, publicationId]);
  return revision;
}

export function MutationButton({ children, success, operation, disabled, icon, soft = false }: {
  children: string; success: string; operation(): unknown | Promise<unknown>; disabled?: boolean;
  icon?: ReactNode; soft?: boolean;
}) {
  const feedback = useButtonFeedback();
  return <div className="analytics-action">
    <Button size="1" variant={soft ? "soft" : "surface"} {...feedback.props("action", disabled)}
      onClick={() => void feedback.run("action", operation)}>
      {icon && feedback.icon("action", icon, 14)}{feedback.label("action", children, success)}
    </Button>
    <ActionError error={feedback.error("action")} />
  </div>;
}

export function QueryStatus({ error, retry, loading = "正在读取数据…" }: {
  error?: string; retry(): void; loading?: string;
}) {
  return error
    ? <div className="analytics-query-state"><ActionError error={error} /><Button size="1" variant="soft" onClick={retry}>重试</Button></div>
    : <div className="analytics-query-state" role="status">{loading}</div>;
}

export const metricNames: Record<string, string> = {
  read_users: "阅读人数", read_count: "阅读次数", share_users: "分享人数", share_count: "分享次数",
  favorite_users: "收藏人数", like_users: "点赞人数", follow_users: "阅读后关注人数", completion_rate: "完读率",
  average_read_seconds: "平均停留", delivered_users: "送达人数", message_read_users: "公众号消息阅读人数",
  first_share_users: "首次分享人数", total_share_users: "总分享人数", share_read_users: "分享产生的阅读人数",
  listen_users: "听全文人数", wow_users: "在看人数", reward_cents: "赞赏金额", comments: "评论数",
  users: "人数", ratio: "占比", message_read_rate: "消息阅读率", favorite_rate: "收藏率",
  share_rate: "分享率", follow_rate: "阅读后关注率", like_rate: "点赞率",
  followers_total: "累计关注", follower_growth: "新增、取消与净增", new_followers: "新增关注",
  unfollows: "取消关注", net_followers: "净增关注",
  gender: "性别分布", age: "年龄分布", region: "地域分布",
};

const numberFormat = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 });
const ratioFormat = new Intl.NumberFormat("zh-CN", { style: "percent", maximumFractionDigits: 2 });
export function displayMetric(value: AnalyticsMetric | undefined, key?: string) {
  if (value == null) return "—";
  if (typeof value === "string") return value;
  if (key === "ratio" || key?.endsWith("_rate")) return ratioFormat.format(value);
  return numberFormat.format(value) + (key === "average_read_seconds" ? " 秒" : key === "reward_cents" ? " 分" : "");
}

export function periodText(period: AnalyticsPeriod | null | undefined) {
  return period ? `${period.start} 至 ${period.end}` : "统计区间未确认";
}

export function Metrics({ fields }: { fields: [string, AnalyticsMetric | undefined][] }) {
  return <dl className="analytics-metrics">{fields.map(([key, value]) =>
    <div key={key} title={typeof value === "string" && key.endsWith("_rate") ? "原始值，单位待校验" : undefined}>
      <dt>{metricNames[key] ?? key}</dt><dd>{displayMetric(value, key)}</dd>
    </div>)}</dl>;
}

export function Pager({ offset, count, change }: { offset: number; count: number; change(value: number): void }) {
  return <div className="analytics-pager">
    <Button size="1" variant="soft" disabled={offset === 0} onClick={() => change(offset - 50)}>上一页</Button>
    <span aria-live="polite">第 {Math.floor(offset / 50) + 1} 页</span>
    <Button size="1" variant="soft" disabled={count < 50} onClick={() => change(offset + 50)}>下一页</Button>
  </div>;
}

export function Trend({ points, caption }: { points: { date: string; value: number | null; disputed?: boolean }[]; caption: string }) {
  if (!points.length) return <p className="analytics-empty">暂无趋势数据</p>;
  return <figure className="analytics-trend">
    <figcaption>{caption}</figcaption>
    <AnalyticsLine points={points} label={caption} />
    <details className="analytics-trend-table">
      <summary>查看每日数值</summary>
      <table className="analytics-table"><thead><tr><th>日期</th><th>{caption}</th></tr></thead>
        <tbody>{points.map(point => <tr key={point.date}><td>{point.date}</td><td>{displayMetric(point.value)}{point.disputed ? "（待确认）" : ""}</td></tr>)}</tbody>
      </table>
    </details>
  </figure>;
}
