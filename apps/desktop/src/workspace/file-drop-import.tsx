import { useEffect, useEffectEvent, useRef, useState } from "react";
import { FileText, Plus } from "lucide-react";
import type { Category } from "../../../../packages/shared-types";
import { errorMessage, type UploadProgress } from "../desktop";

type Surface = "directory" | "timeline";
export interface FileImportTarget {
  categoryId: string | null;
  label: string;
  surface: Surface;
  element: HTMLElement;
}

export function fileImportTarget(element: Element, categories: Category[]): FileImportTarget | null {
  if (element.closest("[inert], [data-file-import-blocked], .folder-inline, .entry-inline, #timeline-tags, .directory-tools, .sidebar-chrome")) return null;
  const folder = element.closest<HTMLElement>("[data-file-import-folder]");
  const root = element.closest<HTMLElement>("[data-file-import-root]");
  if (!folder && !root) return null;
  const categoryId = folder?.dataset.fileImportFolder || null;
  const category = categoryId ? categories.find(item => item.id === categoryId) : null;
  if (categoryId && !category) return null;
  return { categoryId, label: category?.name ?? "根目录",
    surface: element.closest(".timeline-pane") ? "timeline" : "directory", element: folder ?? root! };
}

type Ghost = { name: string; label: string; valid: boolean };
export function useFileDropImport({ enabled, categories, onImport }: {
  enabled: boolean;
  categories: Category[];
  onImport(files: File[], target: FileImportTarget, progress: (value: UploadProgress) => void): Promise<string[]>;
}) {
  const [ghost, setGhost] = useState<Ghost | null>(null);
  const currentGhost = useRef<Ghost | null>(null);
  const ghostElement = useRef<HTMLDivElement>(null);
  const highlighted = useRef<HTMLElement | null>(null);
  const processing = useRef(false);
  const [progress, setProgress] = useState<UploadProgress | null>(null);
  const [errors, setErrors] = useState({ directory: "", timeline: "" });
  function clear() {
    highlighted.current?.removeAttribute("data-file-import-active"); highlighted.current = null;
    if (currentGhost.current) { currentGhost.current = null; setGhost(null); }
  }
  const over = useEffectEvent((event: DragEvent) => {
    if (!event.dataTransfer?.types.includes("Files")) return;
    const element = event.target instanceof Element ? event.target : null;
    if (!enabled || !element?.closest("[data-file-import-root], .timeline-pane")) { clear(); return; }
    const target = fileImportTarget(element, categories);
    const valid = Boolean(target) && !processing.current;
    if (highlighted.current !== (valid ? target!.element : null)) {
      highlighted.current?.removeAttribute("data-file-import-active");
      highlighted.current = valid ? target!.element : null;
      highlighted.current?.setAttribute("data-file-import-active", "");
    }
    const files = event.dataTransfer.files;
    const count = files.length || event.dataTransfer.items.length;
    const next = { name: files.length === 1 ? files[0].name : count ? `${count} 个文件` : "文件",
      label: processing.current ? "正在导入，请稍候" : target ? `导入到 ${target.label}` : "此处无法导入", valid };
    if (next.name !== currentGhost.current?.name || next.label !== currentGhost.current?.label || next.valid !== currentGhost.current?.valid) {
      currentGhost.current = next; setGhost(next);
    }
    ghostElement.current!.style.translate = `${Math.max(4, Math.min(event.clientX + 16, innerWidth - 248))}px ${Math.max(4, Math.min(event.clientY + 16, innerHeight - 72))}px`;
    event.preventDefault(); event.dataTransfer.dropEffect = valid ? "copy" : "none";
  });
  const drop = useEffectEvent((event: DragEvent) => {
    if (!event.dataTransfer?.types.includes("Files")) return;
    const element = event.target instanceof Element ? event.target : null;
    const target = enabled && element ? fileImportTarget(element, categories) : null;
    clear();
    if (!target) return;
    event.preventDefault(); event.stopPropagation();
    if (processing.current) return;
    const files: File[] = [], failures: string[] = [];
    if (event.dataTransfer.items.length) {
      for (const item of Array.from(event.dataTransfer.items)) {
        if (item.kind !== "file") continue;
        const entry = item.webkitGetAsEntry?.();
        if (entry?.isDirectory) { failures.push(`${entry.name}：请拖入 Markdown 或 TXT 文件。`); continue; }
        const file = item.getAsFile(); if (file) files.push(file);
      }
    } else files.push(...Array.from(event.dataTransfer.files));
    processing.current = true;
    setErrors(current => ({ ...current, [target.surface]: "" }));
    void (async () => {
      try { failures.push(...await onImport(files, target, setProgress)); }
      catch (error) { failures.push(errorMessage(error)); }
      finally {
        processing.current = false; setProgress(null);
        setErrors(current => ({ ...current, [target.surface]: failures.join("；") }));
      }
    })();
  });
  useEffect(() => {
    function leave(event: DragEvent) {
      if (!event.relatedTarget && (event.target === document.documentElement || event.clientX <= 0 || event.clientY <= 0
        || event.clientX >= innerWidth || event.clientY >= innerHeight)) clear();
    }
    function key(event: KeyboardEvent) {
      if (event.key === "Escape" && currentGhost.current) { clear(); event.preventDefault(); event.stopPropagation(); }
    }
    function end() { clear(); }
    window.addEventListener("dragover", over, true); window.addEventListener("drop", drop, true);
    window.addEventListener("dragleave", leave); window.addEventListener("dragend", end);
    window.addEventListener("blur", end); window.addEventListener("keydown", key, true);
    return () => {
      window.removeEventListener("dragover", over, true); window.removeEventListener("drop", drop, true);
      window.removeEventListener("dragleave", leave); window.removeEventListener("dragend", end);
      window.removeEventListener("blur", end); window.removeEventListener("keydown", key, true);
      highlighted.current?.removeAttribute("data-file-import-active");
    };
  }, []);
  useEffect(() => { if (!enabled) clear(); }, [enabled]);
  return { progress, errors,
    ghost: <div ref={ghostElement} className="file-import-ghost" hidden={!ghost} data-valid={ghost?.valid} aria-hidden="true">
      <div><FileText size={16} /><span>{ghost?.name}</span>{ghost?.valid && <Plus className="file-import-copy" size={14} />}</div><p>{ghost?.label}</p>
    </div> };
}

export function FileImportError({ error }: { error?: string }) {
  return <div className="file-import-error" tabIndex={error ? 0 : undefined}>
    {error && <p className="inline-error" role="alert">{error}</p>}
  </div>;
}
