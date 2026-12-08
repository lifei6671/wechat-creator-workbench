import Konva from "konva";
import type { ImageAnnotation, ImageScene } from "../../../../packages/shared-types";
import { annotationBounds } from "./annotations";

export interface MosaicSource { canvas: HTMLCanvasElement; scratch: HTMLCanvasElement; width: number; height: number; maxRasterSide: number }

export function pixelatedSource(scene: ImageScene, images: Konva.Group, maxRasterSide = 16000): MosaicSource {
  const { width, height } = scene.artboard;
  return { canvas: images.toCanvas({ x: 0, y: 0, width, height, pixelRatio: Math.max(1 / 12, 1 / Math.min(width, height)) }),
    scratch: document.createElement("canvas"), width, height, maxRasterSide };
}

function drawMosaic(context: Konva.Context, a: Extract<ImageAnnotation, { type: "mosaic" }>, source: MosaicSource, scale: number) {
  const bounds = annotationBounds(a), left = Math.max(0, Math.floor(bounds.x)), top = Math.max(0, Math.floor(bounds.y));
  const width = Math.min(source.width, Math.ceil(bounds.x + bounds.width)) - left;
  const height = Math.min(source.height, Math.ceil(bounds.y + bounds.height)) - top;
  if (width <= 0 || height <= 0) return;
  const ratio = Math.min(scale, source.maxRasterSide / Math.max(width, height));
  const canvas = source.scratch;
  const pixelWidth = Math.ceil(width * ratio), pixelHeight = Math.ceil(height * ratio);
  if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) { canvas.width = pixelWidth; canvas.height = pixelHeight; }
  const mask = canvas.getContext("2d")!;
  mask.resetTransform(); mask.clearRect(0, 0, canvas.width, canvas.height);
  mask.setTransform(ratio, 0, 0, ratio, (a.x - left) * ratio, (a.y - top) * ratio);
  mask.globalCompositeOperation = "source-over"; mask.strokeStyle = "#211f26";
  mask.lineWidth = a.strokeWidth; mask.lineCap = mask.lineJoin = "round";
  mask.beginPath(); mask.moveTo(a.points[0], a.points[1]);
  for (let i = 2; i < a.points.length; i += 2) mask.lineTo(a.points[i], a.points[i + 1]);
  if (a.points.length === 4 && a.points[0] === a.points[2] && a.points[1] === a.points[3]) {
    mask.beginPath(); mask.arc(a.points[0], a.points[1], a.strokeWidth / 2, 0, Math.PI * 2); mask.fillStyle = "#211f26"; mask.fill();
  } else mask.stroke();
  context.save(); context.setAttr("globalCompositeOperation", "destination-out");
  context.drawImage(canvas, left - a.x, top - a.y, width, height); context.restore();
  mask.globalCompositeOperation = "source-in"; mask.imageSmoothingEnabled = false;
  mask.drawImage(source.canvas, -a.x, -a.y, source.width, source.height);
  context.drawImage(canvas, left - a.x, top - a.y, width, height);
}

/** Annotation geometry is shared by the live canvas and the flattened export. */
export function annotationNode(a: ImageAnnotation, source?: MosaicSource, viewScale = 1): Konva.Group {
  const group = new Konva.Group({ id: a.id, name: "annotation", x: a.x, y: a.y, opacity: a.opacity });
  switch (a.type) {
    case "step":
      group.add(new Konva.Circle({ x: a.size / 2, y: a.size / 2, radius: a.size / 2, fill: a.background }));
      group.add(new Konva.Text({ text: a.value, width: a.size, height: a.size, align: "center", verticalAlign: "middle",
        fontFamily: "Arial, sans-serif", fontStyle: "bold", fontSize: a.size * Math.min(.48, 1.4 / a.value.length), fill: a.color, listening: false }));
      break;
    case "rectangle": case "highlight":
      group.add(new Konva.Rect({ width: a.width, height: a.height, fill: a.type === "highlight" ? a.color : "#ffffff00",
        stroke: a.type === "rectangle" ? a.color : undefined, strokeWidth: a.type === "rectangle" ? a.strokeWidth : 0 }));
      break;
    case "line": case "arrow": {
      const config = { points: [0, 0, a.toX, a.toY], stroke: a.color, fill: a.color, strokeWidth: a.strokeWidth,
        lineCap: "round" as const, lineJoin: "round" as const, hitStrokeWidth: Math.max(a.strokeWidth, 12 / viewScale) };
      group.add(a.type === "arrow" ? new Konva.Arrow({ ...config, pointerLength: Math.max(12, a.strokeWidth * 3), pointerWidth: Math.max(12, a.strokeWidth * 3) }) : new Konva.Line(config));
      break;
    }
    case "mosaic":
      if (!source) {
        group.add(new Konva.Line({ points: a.points, stroke: "#b5b2bc", strokeWidth: a.strokeWidth, lineCap: "round", lineJoin: "round" }));
        break;
      }
      group.add(new Konva.Shape({ fill: "#211f26", stroke: "#211f26", strokeWidth: a.strokeWidth, lineCap: "round", lineJoin: "round",
        sceneFunc(context) {
          drawMosaic(context, a, source, viewScale);
        },
        hitFunc(context, shape) {
          if (a.points.length === 4 && a.points[0] === a.points[2] && a.points[1] === a.points[3]) {
            context.beginPath(); context.arc(a.points[0], a.points[1], a.strokeWidth / 2, 0, Math.PI * 2); context.fillShape(shape); return;
          }
          context.beginPath(); context.moveTo(a.points[0], a.points[1]);
          for (let i = 2; i < a.points.length; i += 2) context.lineTo(a.points[i], a.points[i + 1]);
          context.strokeShape(shape);
        } }));
      break;
  }
  return group;
}
