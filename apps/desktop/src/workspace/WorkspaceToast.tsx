import { useEffect, useEffectEvent, useState } from "react";
import { CircleAlert, CircleCheck, FolderOpen, Info, TriangleAlert, X } from "lucide-react";
import { Tool } from "../ui";
import { useReducedMotion } from "../../../../packages/ui-react/motion";
import { useButtonFeedback } from "../button-feedback";

export type Notice = { type: "error" | "info" | "success" | "warning"; text: string; path?: string; id?: number };

export function WorkspaceToast({ notice, onDismiss, onReveal }: { notice: Notice; onDismiss(notice: Notice): void; onReveal?(path: string): void | Promise<void> }) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [leaving, setLeaving] = useState<Notice | null>(null);
  const exiting = notice === leaving;
  const reducedMotion = useReducedMotion();
  const dismiss = useEffectEvent(() => onDismiss(notice));
  const feedback = useButtonFeedback();
  const revealing = feedback.isLocked("reveal");
  const revealError = feedback.error("reveal");
  const canReveal = Boolean(notice.path && onReveal);

  useEffect(() => {
    if (exiting || hovered || focused || revealing || revealError) return;
    const timer = window.setTimeout(() => setLeaving(notice), notice.type === "error" ? 6500 : 4000);
    return () => window.clearTimeout(timer);
  }, [notice, exiting, hovered, focused, revealing, revealError]);

  useEffect(() => {
    if (!exiting) return;
    const timer = window.setTimeout(() => dismiss(), reducedMotion ? 0 : 180);
    return () => window.clearTimeout(timer);
  }, [notice, exiting, reducedMotion]);

  const Icon = { error: CircleAlert, info: Info, success: CircleCheck, warning: TriangleAlert }[notice.type];
  return <div className="workspace-toast" data-tone={notice.type} data-leaving={exiting || undefined} data-reveal={canReveal || undefined}
    onPointerEnter={() => setHovered(true)} onPointerLeave={() => setHovered(false)}
    onFocus={() => setFocused(true)} onBlur={event => {
      if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
    }}>
    <Icon className="toast-icon" size={16} aria-hidden="true" />
    <span className={revealError ? "toast-reveal-error" : undefined} tabIndex={revealError ? 0 : undefined}
      role={notice.type === "error" || revealError ? "alert" : "status"}>{revealError || notice.text}</span>
    {canReveal && <Tool className="chrome-icon toast-close" label="在文件夹中显示" {...feedback.props("reveal")}
      onClick={() => void feedback.run("reveal", () => onReveal!(notice.path!))}>{feedback.icon("reveal", <FolderOpen size={15} />, 15)}</Tool>}
    <Tool className="chrome-icon toast-close" label="关闭通知" onClick={() => setLeaving(notice)}><X size={14} /></Tool>
  </div>;
}
