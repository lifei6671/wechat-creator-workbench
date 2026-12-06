import { Bar, BarChart, CartesianGrid, Cell, Funnel, FunnelChart, Label, LabelList, Pie, PieChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { displayMetric } from "./shared";

export type ReportChartRow = { name: string; value: number; pending?: boolean };
const tooltipStyle = { background: "var(--panel-bg)", border: "0.5px solid var(--gray-7)", borderRadius: 6, fontSize: 12 };
const genderColor = (name: string) => name === "男" ? "var(--indigo-9)" : name === "女" ? "var(--green-9)" : "var(--cyan-9)";

export function ArticleGenderChart({ rows, percent }: { rows: ReportChartRow[]; percent: boolean }) {
  const total = rows.reduce((sum, row) => sum + row.value, 0);
  if (total <= 0) return null;
  return <figure className="article-gender-chart" role="img" aria-label="性别分布">
    <ResponsiveContainer width="100%" height="100%" minWidth={0}>
      <PieChart accessibilityLayer>
        <Pie data={rows} dataKey="value" nameKey="name" innerRadius="62%" outerRadius="84%" startAngle={90}
          endAngle={90 - 360 * (percent ? Math.min(1, total) : 1)} stroke="var(--panel-bg)" strokeWidth={0.5} isAnimationActive={false}>
          {rows.map(row => <Cell key={row.name} fill={genderColor(row.name)} />)}
          <Label value="性别分布" position="center" style={{ fill: "var(--gray-11)", fontSize: 13 }} />
        </Pie>
        <Tooltip formatter={value => [displayMetric(Number(value), percent ? "ratio" : "users"), percent ? "占比" : "人数"]} contentStyle={tooltipStyle} />
      </PieChart>
    </ResponsiveContainer>
  </figure>;
}

export function ArticleChannelChart({ rows }: { rows: ReportChartRow[] }) {
  return <figure className="article-channel-chart" role="img" aria-label="阅读渠道构成">
    <ResponsiveContainer width="100%" height="100%" minWidth={0}>
      <BarChart data={rows} margin={{ top: 28, left: 0, right: 16, bottom: 16 }} accessibilityLayer>
        <CartesianGrid vertical={false} stroke="var(--gray-a5)" />
        <XAxis dataKey="name" axisLine={false} tickLine={false} tick={{ fontSize: 12, fill: "var(--gray-11)" }}
          interval="preserveStartEnd" minTickGap={16} dy={8} />
        <YAxis axisLine={false} tickLine={false} width={44} tick={{ fontSize: 12, fill: "var(--gray-11)" }} />
        <Tooltip formatter={(value, _name, item) => [displayMetric(Number(value)), item.payload.pending ? "阅读人数（待确认）" : "阅读人数"]}
          contentStyle={tooltipStyle} cursor={{ fill: "var(--gray-a3)" }} />
        <Bar dataKey="value" name="阅读人数" fill="var(--green-9)" maxBarSize={40} isAnimationActive={false}>
          {rows.map(row => <Cell key={row.name} fill={row.pending ? "var(--amber-9)" : "var(--green-9)"} />)}
          <LabelList dataKey="value" position="top" formatter={value => displayMetric(Number(value))}
            style={{ fill: "var(--gray-11)", fontSize: 12 }} />
        </Bar>
      </BarChart>
    </ResponsiveContainer>
  </figure>;
}

export function ArticleConversionChart({ rows, label }: { rows: ReportChartRow[]; label: string }) {
  return <figure className="article-conversion-chart" role="img" aria-label={label}>
    <ResponsiveContainer width="100%" height="100%" minWidth={0}>
      <FunnelChart margin={{ top: 12, right: 60, bottom: 12, left: 8 }} accessibilityLayer>
        <Tooltip formatter={value => [displayMetric(Number(value)), "人数"]} contentStyle={tooltipStyle} />
        <Funnel data={rows} dataKey="value" nameKey="name" isAnimationActive={false} stroke="var(--panel-bg)" strokeWidth={0.5}>
          {rows.map((row, index) => <Cell key={row.name} fill={index === 0 ? "var(--green-9)" : index === 1 ? "var(--green-6)" : "var(--green-4)"} />)}
          <LabelList dataKey="name" position="inside" style={{ fill: "var(--green-12)", fontSize: 12 }} />
          <LabelList dataKey="value" position="right" formatter={value => displayMetric(Number(value))} style={{ fill: "var(--gray-12)", fontSize: 12 }} />
        </Funnel>
      </FunnelChart>
    </ResponsiveContainer>
  </figure>;
}
