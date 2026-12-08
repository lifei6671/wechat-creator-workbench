import { useEffect, useEffectEvent, useId, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { Button } from "@radix-ui/themes";
import { ChevronDown } from "lucide-react";

export function TimelineLoadMore({ offset, pending, error, disabled = false, onLoad }: {
  offset: number; pending: boolean; error?: string; disabled?: boolean;
  onLoad(event?: MouseEvent<HTMLButtonElement>): void;
}) {
  const sentinel = useRef<HTMLDivElement>(null);
  const load = useEffectEvent(() => { if (!pending && !error && !disabled) onLoad(); });
  useEffect(() => {
    const target = sentinel.current;
    if (!target || pending || error || disabled) return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) load();
    }, { root: target.closest(".explorer-list-scroll") });
    observer.observe(target);
    return () => observer.disconnect();
  }, [offset, pending, error, disabled]);
  return <div ref={sentinel} className="timeline-more" style={{ minHeight: 1 }}>
    {error ? <><p className="inline-error" role="alert">{error}</p>
      <Button size="1" variant="soft" aria-disabled={pending || disabled} aria-busy={pending || undefined}
        onClick={event => { if (!pending && !disabled) onLoad(event); }}>重试</Button></>
      : pending && <p className="muted-text" role="status">正在加载…</p>}
  </div>;
}

export const timelineDayLabel = new Intl.DateTimeFormat("zh-CN", { month: "long", day: "numeric" });
const dayMs = 86_400_000;
const calendarDay = (date: Date) => Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());

export function groupTimelineItems<T>(items: T[], dateOf: (item: T) => Date | null, today = new Date()) {
  const todayDay = calendarDay(today);
  const weekStart = todayDay - ((today.getDay() + 6) % 7) * dayMs;
  const groups: { label: string; period: number | string; recent: boolean; items: T[] }[] = [];
  for (const item of items) {
    const date = dateOf(item);
    let label = "发布日期未确认";
    let period: number | string = "undated";
    let recent = false;
    if (date) {
      const day = calendarDay(date);
      const daysAgo = (todayDay - day) / dayMs;
      recent = daysAgo >= 0 && daysAgo <= 2;
      if (recent) {
        label = ["今天", "昨天", "前天"][daysAgo];
        period = day;
      } else if (day >= weekStart && day < todayDay) {
        label = "本周";
        period = `week:${weekStart}`;
      } else if (day >= weekStart - 7 * dayMs && day < weekStart) {
        label = "上周";
        period = `week:${weekStart - 7 * dayMs}`;
      } else {
        const month = `${date.getMonth() + 1}月`;
        label = today.getFullYear() === date.getFullYear() ? month : `${date.getFullYear()}年${month}`;
        period = `${date.getFullYear()}-${date.getMonth() + 1}`;
      }
    }
    if (groups.at(-1)?.period !== period) groups.push({ label, period, recent, items: [] });
    groups.at(-1)!.items.push(item);
  }
  return groups;
}

export function TimelineListGroup({ label, scope, period, children }: {
  label: string; scope: string; period: string | number; children: ReactNode;
}) {
  const preference = `timeline-group-collapsed:${scope}:${period}`;
  const saved = useMemo(() => localStorage.getItem(preference) === "true", [preference]);
  const [override, setOverride] = useState<{ preference: string; collapsed: boolean }>();
  const collapsed = override?.preference === preference ? override.collapsed : saved;
  const listId = useId();
  return <section className="timeline-group">
    <h2><button type="button" className="plain-button timeline-group-toggle"
      aria-expanded={!collapsed} aria-controls={listId} onClick={() => {
        if (collapsed) localStorage.removeItem(preference);
        else localStorage.setItem(preference, "true");
        setOverride({ preference, collapsed: !collapsed });
      }}>
      {label}<ChevronDown size={14} aria-hidden="true" />
    </button></h2>
    <div className="tree-section-content" data-collapsed={collapsed}>
      <ul id={listId} aria-label={label} inert={collapsed}>{children}</ul>
    </div>
  </section>;
}
