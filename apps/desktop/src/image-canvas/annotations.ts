import type { ImageAnnotation, ImageScene } from "../../../../packages/shared-types";

export type AnnotationTool = ImageAnnotation["type"];
export type AnnotationSettings = { strokeWidth: number; size: number; value: string; mode: "number" | "letter"; color: string; background: string; opacity: number };
export type Point = { x: number; y: number };
export const annotationLabels: Record<AnnotationTool, string> = { mosaic: "马赛克笔", step: "步骤编号", highlight: "高亮", rectangle: "矩形", line: "线条", arrow: "箭头" };
export const MAX_ANNOTATIONS = 200;
export const MAX_BRUSH_POINTS = 8192;

export function withAnnotations(scene: ImageScene, annotations: ImageAnnotation[]): ImageScene {
  return { ...scene, schemaVersion: 2, annotations };
}

export function newAnnotation(type: AnnotationTool, p: Point, style: AnnotationSettings): ImageAnnotation {
  const base = { id: crypto.randomUUID(), x: p.x, y: p.y, opacity: style.opacity };
  switch (type) {
    case "mosaic": return { ...base, type, opacity: 1, strokeWidth: style.strokeWidth, points: [0, 0, 0, 0] };
    case "step": return { ...base, type, x: p.x - style.size / 2, y: p.y - style.size / 2, size: style.size,
      value: style.value, mode: style.mode, color: style.color, background: style.background };
    case "highlight": return { ...base, type, width: 1, height: 1, color: style.color };
    case "rectangle": return { ...base, type, width: 1, height: 1, color: style.color, strokeWidth: style.strokeWidth };
    case "line": case "arrow": return { ...base, type, toX: 0, toY: 0, color: style.color, strokeWidth: style.strokeWidth };
  }
}

export function nextStep(value: string, mode: "number" | "letter") {
  if (mode === "number") return String(Number(value) + 1);
  let n = [...value].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0), result = "";
  do { result = String.fromCharCode(65 + n % 26) + result; n = Math.floor(n / 26) - 1; } while (n >= 0);
  return result;
}

export function annotationBounds(a: ImageAnnotation) {
  if (a.type === "step") return { x: a.x, y: a.y, width: a.size, height: a.size };
  if (a.type === "highlight" || a.type === "rectangle") return { x: a.x, y: a.y, width: a.width, height: a.height };
  const points = a.type === "mosaic" ? a.points : [0, 0, a.toX, a.toY];
  const xs = points.filter((_, i) => i % 2 === 0), ys = points.filter((_, i) => i % 2 === 1);
  const padding = a.type === "mosaic" ? a.strokeWidth / 2 : Math.max(12, a.strokeWidth * 3);
  const left = Math.min(...xs), top = Math.min(...ys);
  return { x: a.x + left - padding, y: a.y + top - padding, width: Math.max(...xs) - left + padding * 2, height: Math.max(...ys) - top + padding * 2 };
}

export function drawAnnotation(a: ImageAnnotation, start: Point, p: Point): ImageAnnotation {
  if (a.type === "mosaic") {
    const x = p.x - a.x, y = p.y - a.y;
    if (Math.hypot(x - a.points.at(-2)!, y - a.points.at(-1)!) < Math.max(1, a.strokeWidth / 8)) return a;
    if (a.points.length >= MAX_BRUSH_POINTS) throw new Error("笔画过长，请分段涂抹");
    return { ...a, points: [...a.points, x, y] };
  }
  if (a.type === "line" || a.type === "arrow") return { ...a, toX: p.x - a.x, toY: p.y - a.y };
  if (a.type === "highlight" || a.type === "rectangle") return { ...a, x: Math.min(start.x, p.x), y: Math.min(start.y, p.y), width: Math.max(1, Math.abs(p.x - start.x)), height: Math.max(1, Math.abs(p.y - start.y)) };
  return a;
}

export function resizeAnnotation(a: ImageAnnotation, handle: string, p: Point): ImageAnnotation {
  if ("toX" in a) return handle === "start"
    ? { ...a, x: p.x, y: p.y, toX: a.x + a.toX - p.x, toY: a.y + a.toY - p.y }
    : { ...a, toX: p.x - a.x, toY: p.y - a.y };
  if (a.type === "step") return { ...a, size: Math.min(160, Math.max(16, Math.max(p.x - a.x, p.y - a.y))) };
  if (a.type === "mosaic") return a;
  let left = a.x, top = a.y, right = a.x + a.width, bottom = a.y + a.height;
  if (handle.includes("w")) left = p.x;
  if (handle.includes("e")) right = p.x;
  if (handle.includes("n")) top = p.y;
  if (handle.includes("s")) bottom = p.y;
  return { ...a, x: Math.min(left, right), y: Math.min(top, bottom), width: Math.max(1, Math.abs(right - left)), height: Math.max(1, Math.abs(bottom - top)) };
}

export function validateAnnotations(scene: ImageScene) {
  const annotations = scene.annotations ?? [];
  if (annotations.length > MAX_ANNOTATIONS) throw new Error("每个画布最多添加 200 个标注");
  for (const a of annotations) {
    const b = annotationBounds(a);
    if (![b.x, b.y, b.width, b.height].every(Number.isFinite) || Math.abs(a.x) > 1_000_000 || Math.abs(a.y) > 1_000_000
      || ("width" in a && (a.width > 16000 || a.height > 16000))
      || ("toX" in a && (Math.abs(a.toX) > 32000 || Math.abs(a.toY) > 32000))
      || (a.type === "mosaic" && a.points.some(p => !Number.isFinite(p) || Math.abs(p) > 32000))) throw new Error("标注范围过大，请缩小标注");
    if (a.type === "step" && !(a.mode === "number" ? /^\d{1,6}$/ : /^[A-Z]{1,6}$/).test(a.value)) throw new Error(a.mode === "number" ? "编号须为 1 至 6 位数字" : "编号须为 1 至 6 位大写字母");
  }
}
