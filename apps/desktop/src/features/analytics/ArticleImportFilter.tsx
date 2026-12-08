import { useRef, useState } from "react";
import { Button, Popover, SegmentedControl } from "@radix-ui/themes";
import { Filter } from "lucide-react";
import type { AnalyticsImportFilter } from "../../../../../packages/shared-types";
import { Tooltip } from "../../ui";

export function ArticleImportFilter({ value, onChange }: {
  value?: AnalyticsImportFilter; onChange(value?: AnalyticsImportFilter): void;
}) {
  const [open, setOpen] = useState(false);
  const firstPeriod = useRef<HTMLButtonElement>(null);
  const [selection, setSelection] = useState<Partial<AnalyticsImportFilter>>(() => value ?? {});
  const label = value ? `D${value.window} ${value.imported ? "已导入" : "未导入"}` : "全部文章";
  function update(patch: Partial<AnalyticsImportFilter>) {
    const next = { ...selection, ...patch };
    setSelection(next);
    if (next.window !== undefined && next.imported !== undefined) onChange({ window: next.window, imported: next.imported });
  }
  return <Popover.Root open={open} onOpenChange={next => {
    if (next) setSelection(value ?? {});
    setOpen(next);
  }}>
    <Tooltip content={`导入状态：${label}`}><Popover.Trigger>
      <button type="button" className="plain-button chrome-icon timeline-status-filter" aria-label={`导入状态：${label}`}
        aria-pressed={Boolean(value)}><Filter size={16} /></button>
    </Popover.Trigger></Tooltip>
    <Popover.Content size="1" align="end" className="analytics-import-filter" aria-label="文章筛选">
      <div className="analytics-import-filter-field"><span>采集周期</span>
        <SegmentedControl.Root size="1" radius="small" aria-label="采集周期" value={selection.window === undefined ? "" : String(selection.window)}
          onValueChange={value => update({ window: Number(value) as AnalyticsImportFilter["window"] })}>
          {([1, 7, 29] as const).map(window => <SegmentedControl.Item key={window} ref={window === 1 ? firstPeriod : undefined} value={String(window)}>D{window}</SegmentedControl.Item>)}
        </SegmentedControl.Root>
      </div>
      <div className="analytics-import-filter-field"><span>导入状态</span>
        <SegmentedControl.Root size="1" radius="small" aria-label="导入状态" value={selection.imported === undefined ? "" : selection.imported ? "imported" : "missing"}
          onValueChange={value => update({ imported: value === "imported" })}>
          <SegmentedControl.Item value="imported">已导入</SegmentedControl.Item>
          <SegmentedControl.Item value="missing">未导入</SegmentedControl.Item>
        </SegmentedControl.Root>
      </div>
      <div className="analytics-import-filter-actions">
        <Button size="1" variant="ghost" color="gray" disabled={selection.window === undefined && selection.imported === undefined}
          onClick={() => { firstPeriod.current?.focus({ preventScroll: true }); setSelection({}); if (value) onChange(); }}>清除筛选</Button>
      </div>
    </Popover.Content>
  </Popover.Root>;
}
