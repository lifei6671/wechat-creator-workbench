import { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import Konva from "konva";
import { Group } from "react-konva";
import type { ImageAnnotation, ImageScene } from "../../../../packages/shared-types";
import { annotationBounds, drawAnnotation, MAX_ANNOTATIONS, newAnnotation, resizeAnnotation, type AnnotationSettings, type AnnotationTool, type Point } from "./annotations";
import { annotationNode, pixelatedSource } from "./annotation-renderer";
import { artboardRadius, buildImageScene, type ImageResource } from "./renderer";

export interface AnnotationCanvasHandle { begin(point: Point): boolean; move(point: Point): boolean; finish(): void; cancel(): boolean; active(): boolean }
interface Props {
  scene: ImageScene; resources: Map<string, ImageResource>; tool: AnnotationTool | null; settings: AnnotationSettings;
  selected?: string; scale: number; pan: boolean; locked: boolean; point(): Point;
  onSelect(id?: string): void; onCommit(annotation: ImageAnnotation, added: boolean): boolean; onError(message: string): void;
}
type Gesture = { type: "draw" | "move" | "resize"; original: ImageAnnotation; start: Point; handle?: string; current: ImageAnnotation };

export const AnnotationCanvas = forwardRef<AnnotationCanvasHandle, Props>(function AnnotationCanvas(props, ref) {
  const root = useRef<Konva.Group>(null);
  const gesture = useRef<Gesture>(undefined);
  const [draft, setDraft] = useState<ImageAnnotation>();
  const latest = useRef(props); latest.current = props;
  const needsMosaic = props.tool === "mosaic" || Boolean(props.scene.annotations?.some(a => a.type === "mosaic"));
  const source = useMemo(() => {
    if (!needsMosaic) return;
    const { scene, resources } = props;
    if (scene.artboard.background.type === "image" && !resources.has(scene.artboard.background.assetId)) return;
    const images = buildImageScene({ ...scene, layers: scene.layers.filter(l => resources.get(l.assetId)?.image.width) }, resources, true);
    try { return pixelatedSource(scene, images, 2048); } finally { images.destroy(); }
  }, [props.scene.layers, props.scene.artboard, props.resources, needsMosaic]);
  useEffect(() => () => { if (source) { source.canvas.width = source.canvas.height = source.scratch.width = source.scratch.height = 0; } }, [source]);

  function begin(point: Point) {
    const current = latest.current;
    if (!current.tool || current.pan || current.locked) return false;
    if (point.x < 0 || point.y < 0 || point.x > current.scene.artboard.width || point.y > current.scene.artboard.height) return true;
    if ((current.scene.annotations?.length ?? 0) >= MAX_ANNOTATIONS) { current.onError("每个画布最多添加 200 个标注"); return true; }
    const annotation = newAnnotation(current.tool, point, current.settings);
    if (annotation.type === "step") current.onCommit(annotation, true);
    else { gesture.current = { type: "draw", original: annotation, current: annotation, start: point }; setDraft(annotation); current.onSelect(); }
    return true;
  }
  function move(point: Point) {
    const active = gesture.current;
    if (!active) return false;
    try {
      const next = active.type === "draw" ? drawAnnotation(active.current, active.start, point)
        : active.type === "resize" ? resizeAnnotation(active.original, active.handle!, point)
        : { ...active.original, x: active.original.x + point.x - active.start.x, y: active.original.y + point.y - active.start.y };
      active.current = next; setDraft(next);
    } catch (error) { gesture.current = undefined; setDraft(undefined); latest.current.onError((error as Error).message); }
    return true;
  }
  function finish() {
    const active = gesture.current;
    if (!active) return;
    gesture.current = undefined; setDraft(undefined);
    const a = active.current;
    if (active.type === "draw" && (a.type === "rectangle" || a.type === "highlight") && (a.width < 2 || a.height < 2)) return;
    if (active.type === "draw" && (a.type === "line" || a.type === "arrow") && Math.hypot(a.toX, a.toY) < 2) return;
    if (active.type !== "draw" && a.x === active.original.x && a.y === active.original.y && JSON.stringify(a) === JSON.stringify(active.original)) return;
    latest.current.onCommit(a, active.type === "draw");
  }
  function cancel() {
    if (!gesture.current) return false;
    gesture.current = undefined; setDraft(undefined); return true;
  }
  useImperativeHandle(ref, () => ({ begin, move, finish, cancel, active: () => Boolean(gesture.current) }));

  useLayoutEffect(() => {
    const group = root.current!;
    group.destroyChildren();
    const items = (props.scene.annotations ?? []).map(a => draft?.id === a.id ? draft : a);
    if (draft && !items.some(a => a.id === draft.id)) items.push(draft);
    const clipped = new Konva.Group({ clipFunc(context) {
      context.beginPath(); context.roundRect(0, 0, props.scene.artboard.width, props.scene.artboard.height, artboardRadius(props.scene)); context.closePath();
    } });
    group.add(clipped);
    for (const a of items) {
      const node = annotationNode(a, source, props.scale);
      node.listening(!props.tool && !props.pan && !props.locked);
      node.on("mousedown touchstart", event => {
        if (event.evt instanceof MouseEvent && event.evt.button !== 0) return;
        event.cancelBubble = true;
        const current = latest.current;
        gesture.current = { type: "move", original: a, current: a, start: current.point() };
        current.onSelect(a.id); setDraft(a);
      });
      clipped.add(node);
    }
    const selected = draft ?? items.find(a => a.id === props.selected);
    if (selected && !props.tool && !props.pan && !props.locked) {
      const bounds = annotationBounds(selected), a = selected;
      group.add(new Konva.Rect({ ...bounds, stroke: "#3e63dd", strokeWidth: .5 / props.scale, dash: [4 / props.scale, 3 / props.scale], listening: false }));
      const handles: [string, number, number][] = "toX" in a
        ? [["start", a.x, a.y], ["end", a.x + a.toX, a.y + a.toY]]
        : a.type === "step" ? [["size", a.x + a.size, a.y + a.size]] : a.type === "mosaic" ? []
        : [["nw", a.x, a.y], ["n", a.x + a.width / 2, a.y], ["ne", a.x + a.width, a.y], ["e", a.x + a.width, a.y + a.height / 2],
          ["se", a.x + a.width, a.y + a.height], ["s", a.x + a.width / 2, a.y + a.height], ["sw", a.x, a.y + a.height], ["w", a.x, a.y + a.height / 2]];
      for (const [handle, x, y] of handles) {
        const node = new Konva.Circle({ x, y, radius: 4 / props.scale, fill: "#ffffff", stroke: "#3e63dd", strokeWidth: .5 / props.scale });
        node.on("mousedown touchstart", event => {
          if (event.evt instanceof MouseEvent && event.evt.button !== 0) return;
          event.cancelBubble = true;
          gesture.current = { type: "resize", original: a, current: a, start: latest.current.point(), handle };
          setDraft(a);
        });
        group.add(node);
      }
    }
    group.getLayer()?.batchDraw();
    return () => { group.destroyChildren(); };
  }, [props.scene.annotations, props.scene.artboard, props.selected, props.scale, props.pan, props.locked, props.tool, source, draft]);
  return <Group ref={root} />;
});
