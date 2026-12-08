import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { displayMetric } from "./shared";

export type AnalyticsPoint = { date: string; value: number | null; disputed?: boolean };

export function AnalyticsLine({ points, label, start, end, filled = true, color = "var(--accent-9)" }: {
  points: AnalyticsPoint[]; label: string; start?: string; end?: string; filled?: boolean; color?: string;
}) {
  if (!points.some(point => point.value !== null)) return <p className="analytics-empty">暂无趋势数据</p>;
  const data = points.flatMap((point, index) => {
    const time = Date.parse(point.date);
    const gap = index > 0 && time - Date.parse(points[index - 1].date) > 86_400_000;
    const row = { ...point, time, value: point.disputed ? null : point.value, pending: point.disputed ? point.value : null };
    return gap ? [{ date: point.date, time: time - 86_400_000, value: null, pending: null }, row] : [row];
  });
  const from = Date.parse(start ?? points[0].date);
  const to = Date.parse(end ?? points.at(-1)!.date);
  const intervals = Math.min(4, Math.round((to - from) / 86_400_000));
  const ticks = Array.from({ length: intervals + 1 }, (_, index) =>
    from + (intervals ? Math.round((to - from) / 86_400_000 * index / intervals) * 86_400_000 : 0));
  return <figure className="analytics-chart" role="img" aria-label={label}>
    <ResponsiveContainer width="100%" height="100%" minWidth={0}>
      <AreaChart data={data} margin={{ top: 16, right: 16, bottom: 0, left: 0 }} accessibilityLayer>
        <CartesianGrid vertical={false} stroke="var(--gray-a5)" strokeDasharray="3 5" />
        <XAxis dataKey="time" type="number" scale="utc" domain={[from, to]} ticks={ticks}
          tickFormatter={value => new Date(value).toISOString().slice(5, 10).replace("-", "/")}
          tick={{ fill: "var(--gray-11)", fontSize: 12 }} axisLine={false} tickLine={false} minTickGap={38} dy={8} />
        <YAxis tickFormatter={value => Intl.NumberFormat("zh-CN", { notation: "compact" }).format(value)}
          tick={{ fill: "var(--gray-11)", fontSize: 12 }} axisLine={false} tickLine={false} width={48} />
        <Tooltip labelFormatter={value => new Date(Number(value)).toISOString().slice(0, 10)}
          formatter={(value, name) => [displayMetric(value as number), name === "pending" ? label + "（待确认）" : label]}
          contentStyle={{ background: "var(--panel-bg)", border: "0.5px solid var(--gray-7)", borderRadius: 6, fontSize: 12 }}
          labelStyle={{ color: "var(--gray-11)", marginBottom: 6 }} cursor={{ stroke: "var(--gray-8)", strokeDasharray: "3 3" }} />
        <Area type="linear" name={label} dataKey="value" stroke={color} strokeWidth={2}
          fill={filled ? "var(--accent-a3)" : "transparent"} dot={{ r: 3, fill: color, stroke: "var(--panel-bg)", strokeWidth: 2 }}
          activeDot={{ r: 5, strokeWidth: 2, stroke: "var(--panel-bg)" }} isAnimationActive={false} connectNulls={false} />
        <Area dataKey="pending" name="pending" stroke="var(--amber-9)" fill="transparent" dot={{ r: 4, fill: "var(--amber-9)" }}
          isAnimationActive={false} connectNulls={false} />
      </AreaChart>
    </ResponsiveContainer>
  </figure>;
}
