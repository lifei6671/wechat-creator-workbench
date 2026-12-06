import { Bar, BarChart, Cell, CartesianGrid, LabelList, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { displayMetric } from "./shared";

export function AnalyticsBars({ rows, label, percent = false, color = "var(--accent-9)", valueLabels = false }: {
  rows: { name: string; value: number | null; pending?: boolean }[]; label: string; percent?: boolean; color?: string; valueLabels?: boolean;
}) {
  const data = rows.filter(row => row.value !== null);
  const formatValue = (value: number) => percent ? displayMetric(value, "ratio") : displayMetric(value);
  return <figure className="analytics-distribution" role="img" aria-label={label} style={{ height: Math.max(180, data.length * 36) }}>
    <ResponsiveContainer width="100%" height="100%" minWidth={0}>
      <BarChart data={data} layout="vertical" margin={{ left: 0, right: valueLabels ? 56 : 24, top: 8, bottom: 0 }} accessibilityLayer>
        <CartesianGrid horizontal={false} stroke="var(--gray-a5)" strokeDasharray="3 5" />
        <XAxis type="number" tickFormatter={formatValue} axisLine={false} tickLine={false} tick={{ fontSize: 12, fill: "var(--gray-11)" }} />
        <YAxis dataKey="name" type="category" width={84} axisLine={false} tickLine={false} tick={{ fontSize: 12, fill: "var(--gray-11)" }} />
        <Tooltip formatter={(value, _name, item) => [formatValue(Number(value)), label + (item.payload.pending ? "（待确认）" : "")]} cursor={{ fill: "var(--gray-a3)" }}
          contentStyle={{ background: "var(--panel-bg)", border: "0.5px solid var(--gray-7)", borderRadius: 6, fontSize: 12 }} />
        <Bar dataKey="value" name={label} fill={color} barSize={14} radius={[0, 2, 2, 0]} isAnimationActive={false}>
          {data.map(row => <Cell key={row.name} fill={row.pending ? "var(--amber-9)" : color} />)}
          {valueLabels && <LabelList dataKey="value" position="right" formatter={value => formatValue(Number(value))} style={{ fill: "var(--gray-12)", fontSize: 12 }} />}
        </Bar>
      </BarChart>
    </ResponsiveContainer>
  </figure>;
}
