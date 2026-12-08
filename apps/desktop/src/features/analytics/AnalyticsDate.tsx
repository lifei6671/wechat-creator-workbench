import { useRef, useState } from "react";
import { Button, Popover } from "@radix-ui/themes";
import { CalendarDays } from "lucide-react";
import { DayPicker } from "react-day-picker";
import { zhCN } from "react-day-picker/locale";
import { format, parseISO } from "date-fns";
import "react-day-picker/style.css";

export function AnalyticsDate({ label, value, min, max, optional = false, onChange }: {
  label: string; value: string; min?: string; max?: string; optional?: boolean; onChange(value: string): void;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const selected = value ? parseISO(value) : undefined;
  return <Popover.Root open={open} onOpenChange={setOpen}>
    <Popover.Trigger><Button ref={trigger} type="button" size="1" variant="surface" color="gray" aria-label={label} aria-description={value || undefined} className="analytics-date-trigger">
      <CalendarDays size={14} /><span>{value || label}</span>
    </Button></Popover.Trigger>
    <Popover.Content size="1" align="start" className="analytics-calendar" aria-label={label}
      onCloseAutoFocus={event => { event.preventDefault(); trigger.current?.focus(); }}>
      <DayPicker mode="single" required={!optional} locale={zhCN} selected={selected} defaultMonth={selected} showOutsideDays
        disabled={[...(min ? [{ before: parseISO(min) }] : []), ...(max ? [{ after: parseISO(max) }] : [])]}
        onSelect={(date: Date | undefined) => { onChange(date ? format(date, "yyyy-MM-dd") : ""); setOpen(false); }} />
    </Popover.Content>
  </Popover.Root>;
}
