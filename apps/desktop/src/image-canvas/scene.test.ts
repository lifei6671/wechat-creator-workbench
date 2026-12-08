import { describe, expect, it } from "vitest";
import type { ImageAnnotation, ImageLayer, ImageScene } from "../../../../packages/shared-types";
import { appendImages, cropLayer, cropSceneImage, layerBounds, layoutScene, moveLayers, newImageLayer, reorderLayers, rotateSceneImage, sceneAssetIds, validateOutput, withPadding } from "./scene";

const layer = (id: string, width: number, height: number): ImageLayer => ({ ...newImageLayer({ id, url: `asset://${id}`, width, height }), id });
const scene = (layers: ImageLayer[]): ImageScene => ({ schemaVersion: 1, artboard: { width: 1000, height: 800, background: { type: "transparent" } }, layers,
  layout: { mode: "free", columns: 2, padding: 20, gap: 10, align: "center", size: 0 } });

describe("editable image layout", () => {
  it.each(["width", "height"] as const)("rejects layer %s outside the native geometry contract even inside a valid artboard", field => {
    for (const value of [0, 0.009, 16000.01, 20000, NaN, Infinity]) {
      const next = scene([{ ...layer("a", 1600, 800), [field]: value }]);
      expect(() => validateOutput(next)).toThrow("图片尺寸");
    }
    for (const value of [0.01, 16000]) {
      expect(() => validateOutput(scene([{ ...layer("a", 1600, 800), [field]: value }]))).not.toThrow();
    }
  });
  it("fits selected photos without changing an unselected outside layer or crop", () => {
    const first = layer("a", 400, 200), second = layer("b", 100, 200), outside = { ...layer("c", 50, 50), x: 5000 };
    const original = scene([first, second, outside]);
    const next = layoutScene(original, ["b", "a"], "horizontal");
    expect(next.artboard).toMatchObject({ width: 550, height: 240 });
    expect(next.layers.map(value => value.x)).toEqual([20, 430, 5000]);
    expect(next.layers[2]).toBe(outside);
    expect(next.layers[0].crop).toEqual(first.crop);
    expect(original.layers[0].x).toBe(0);
  });
  it("preserves rotation and flips while aligning the visible image bounds", () => {
    const rotated = { ...layer("a", 400, 200), rotation: 90, flipX: true };
    const next = layoutScene(scene([rotated, layer("b", 100, 200)]), ["a", "b"], "vertical");
    const bounds = next.layers.map(layerBounds);
    expect(next.layers[0]).toMatchObject({ rotation: 90, flipX: true });
    expect(next.layers[0].width).toBeCloseTo(200); expect(next.layers[0].height).toBeCloseTo(100);
    expect(bounds[0].x).toBeCloseTo(20);
    expect(bounds[0].y).toBeCloseTo(20);
    expect(bounds[1].y).toBeCloseTo(230);
    expect(next.artboard.width).toBe(140);
  });
  it("uses row height for a grid and makes padding reversible through the scene value", () => {
    const arranged = layoutScene(scene([layer("a", 200, 400), layer("b", 400, 200), layer("c", 200, 200)]), ["a", "b", "c"], "grid");
    expect(arranged.artboard).toMatchObject({ width: 450, height: 650 });
    expect(arranged.layers[1].y).toBe(170);
    expect(arranged.layers[2].y).toBe(430);
    const padded = withPadding(arranged, 50);
    expect(padded.artboard).toMatchObject({ width: 510, height: 710 });
    expect(padded.layers[0].x).toBe(50);
  });
  it("maintains original coordinates when cropping rotated and flipped images", () => {
    const original = { ...layer("a", 400, 200), rotation: 90, flipX: true };
    const next = cropLayer(original, { x: 100, y: 50, width: 200, height: 100 });
    expect(next.width).toBe(200); expect(next.height).toBe(100);
    expect(next.x).toBeCloseTo(-50); expect(next.y).toBeCloseTo(100);
    expect(next.assetId).toBe(original.assetId);
  });
  it.each([0, 24])("fits a cropped single image to its artboard while retaining %s px padding", padding => {
    const original = withPadding(scene([layer("a", 1000, 650)]), padding);
    const next = cropSceneImage(original, "a", { x: 100, y: 80, width: 400, height: 300 });
    expect(next.artboard).toEqual({ ...original.artboard, width: 400 + padding * 2, height: 300 + padding * 2 });
    expect(next.layers[0]).toMatchObject({ x: padding, y: padding, width: 400, height: 300, assetId: "a" });
    expect(original.layers[0].crop).toEqual({ x: 0, y: 0, width: 1000, height: 650 });
  });
  it.each([0, 24])("keeps all annotations aligned with cropped content at %s px padding", padding => {
    const fitted = withPadding(scene([layer("a", 1000, 650)]), padding);
    const base = { x: 650 + padding, y: 350 + padding, opacity: 1 };
    const annotations: ImageAnnotation[] = [
      { ...base, id: "mosaic", type: "mosaic", points: [0, 0, 20, 10], strokeWidth: 40 },
      { ...base, id: "step", type: "step", size: 32, value: "A", mode: "letter", color: "#ffffff", background: "#000000" },
      { ...base, id: "highlight", type: "highlight", width: 50, height: 30, color: "#ffff00" },
      { ...base, id: "rectangle", type: "rectangle", width: 50, height: 30, color: "#000000", strokeWidth: 2 },
      { ...base, id: "line", type: "line", toX: 50, toY: 30, color: "#000000", strokeWidth: 2 },
      { ...base, id: "arrow", type: "arrow", toX: 50, toY: 30, color: "#000000", strokeWidth: 2 },
    ];
    const original: ImageScene = { ...fitted, schemaVersion: 2, annotations };
    const next = cropSceneImage(original, "a", { x: 500, y: 200, width: 500, height: 450 });
    expect(next.annotations).toEqual(annotations.map(a => ({ ...a, x: 150 + padding, y: 150 + padding })));
    expect(next.artboard).toMatchObject({ width: 500 + 2 * padding, height: 450 + 2 * padding });
    const again = cropSceneImage(next, "a", { x: 600, y: 250, width: 400, height: 400 });
    expect(again.annotations).toEqual(annotations.map(a => ({ ...a, x: 50 + padding, y: 100 + padding })));
    expect(original.annotations).toEqual(annotations);
    const padded = withPadding(next, padding + 12);
    expect(padded.annotations).toEqual(annotations.map(a => ({ ...a, x: 162 + padding, y: 162 + padding })));
    const custom = { ...original, artboard: { ...original.artboard, width: 1500 } };
    expect(cropSceneImage(custom, "a", { x: 500, y: 200, width: 500, height: 450 }).annotations).toBe(annotations);
  });
  it.each([1, 2, 3, 4, 5, 6, 7, 8] as const)("fits cropped EXIF orientation %s with its displayed bounds", orientation => {
    const image = newImageLayer({ id: "a", url: "asset://a", width: 1000, height: 650, orientation });
    const original = withPadding(scene([image]), 20);
    const next = cropSceneImage(original, image.id, { x: 100, y: 80, width: 400, height: 300 });
    expect(next.artboard).toMatchObject({ width: (orientation >= 5 ? 300 : 400) + 40, height: (orientation >= 5 ? 400 : 300) + 40 });
    expect(layerBounds(next.layers[0]).x).toBeCloseTo(20);
    expect(layerBounds(next.layers[0]).y).toBeCloseTo(20);
    expect(next.layers[0]).toMatchObject({ assetId: image.assetId, rotation: image.rotation, flipX: image.flipX, flipY: image.flipY });
  });
  it("keeps repeated fractional-size crops fitted after rounding output to whole pixels", () => {
    const original = withPadding(scene([{ ...layer("a", 1000, 650), width: 333, height: 216.45 }]), 0);
    const first = cropSceneImage(original, "a", { x: 100, y: 80, width: 401, height: 301 });
    expect(first.artboard).toMatchObject({ width: 134, height: 101 });
    const second = cropSceneImage(first, "a", { x: 120, y: 100, width: 200, height: 150 });
    expect(second.artboard).toMatchObject({ width: 67, height: 50 });
    expect(layerBounds(second.layers[0]).x).toBeCloseTo(0);
    expect(layerBounds(second.layers[0]).y).toBeCloseTo(0);
  });
  it("keeps custom artboards and other layers positioned when cropping a composition", () => {
    const image = layer("a", 1000, 650);
    for (const original of [scene([image]), withPadding(scene([image, layer("b", 50, 50)]), 0)]) {
      const next = cropSceneImage(original, "a", { x: 100, y: 80, width: 400, height: 300 });
      expect(next.artboard).toBe(original.artboard);
      expect(next.layers[0]).toEqual(cropLayer(original.layers[0], { x: 100, y: 80, width: 400, height: 300 }));
      expect(next.layers.slice(1)).toEqual(original.layers.slice(1));
    }
  });
  it("retains selection order for stack operations and derives all dependencies", () => {
    const original = scene([layer("a", 20, 20), layer("b", 20, 20), layer("c", 20, 20)]);
    expect(reorderLayers(original, ["a", "b"], "up").layers.map(value => value.id)).toEqual(["c", "a", "b"]);
    const moved = moveLayers(original, ["a", "c"], 12, 24);
    expect(moved.layers.map(value => [value.x, value.y])).toEqual([[12, 24], [0, 0], [12, 24]]);
    expect(sceneAssetIds({ ...moved, artboard: { ...moved.artboard, background: { type: "image", assetId: "background", fit: "cover" } } })).toEqual(["a", "b", "c", "background"]);
  });
  it("counts export scaling against actual output memory and side limits", () => {
    const original = scene([layer("a", 20, 20)]);
    original.artboard = { ...original.artboard, width: 8000, height: 4000 };
    expect(() => validateOutput(original)).not.toThrow();
    expect(() => validateOutput(original, 2)).toThrow("4000 万像素");
    expect(() => layoutScene(original, ["a"], "horizontal", { size: 16000, padding: 20 })).toThrow();
  });
  it("rotates a fitted single image without clipping and preserves a custom artboard", () => {
    const original = scene([layer("a", 1000, 650)]);
    original.artboard = { width: 1000, height: 650, background: { type: "transparent" } };
    original.layout.padding = 0;
    const rotated = rotateSceneImage(original, "a", 90);
    expect(rotated.artboard).toMatchObject({ width: 650, height: 1000 });
    expect(layerBounds(rotated.layers[0]).x).toBeCloseTo(0);
    expect(layerBounds(rotated.layers[0]).y).toBeCloseTo(0);
    const custom = { ...original, artboard: { ...original.artboard, width: 1400, height: 1400 } };
    const free = rotateSceneImage(custom, "a", 90);
    expect(free.artboard).toEqual(custom.artboard);
    const before = layerBounds(original.layers[0]), after = layerBounds(free.layers[0]);
    expect(after.x + after.width / 2).toBeCloseTo(before.x + before.width / 2);
    expect(after.y + after.height / 2).toBeCloseTo(before.y + before.height / 2);
  });
  it("keeps a stable layout dimension when switching repeatedly, including rotated images", () => {
    const first = layer("a", 1000, 650), second = { ...layer("b", 740, 900), rotation: 90 };
    let result = layoutScene(scene([first, second]), ["a", "b"], "horizontal");
    const horizontal = structuredClone(result);
    for (let index = 0; index < 20; index++) {
      result = layoutScene(result, ["a", "b"], "vertical");
      result = layoutScene(result, ["a", "b"], "horizontal");
    }
    expect(result.artboard).toEqual(horizontal.artboard);
    expect(result.layout.size).toBe(horizontal.layout.size);
    for (let index = 0; index < 2; index++) {
      expect(result.layers[index].width).toBeCloseTo(horizontal.layers[index].width);
      expect(result.layers[index].height).toBeCloseTo(horizontal.layers[index].height);
      expect(result.layers[index].rotation).toBe(horizontal.layers[index].rotation);
    }
  });
  it("adds oriented images outside the output and combines them with the existing selection", () => {
    const original = scene([layer("a", 1000, 650)]);
    const asset = { id: "b", url: "asset://b", width: 740, height: 900, orientation: 6 as const };
    const appended = appendImages(original, [asset], ["a"]);
    expect(appended.scene.artboard).toBe(original.artboard);
    expect(appended.scene.layers[0]).toBe(original.layers[0]);
    expect(appended.selected).toEqual(["a", appended.scene.layers[1].id]);
    const bounds = layerBounds(appended.scene.layers[1]);
    expect(bounds.x).toBeCloseTo(original.artboard.width + 80);
    expect(bounds.y).toBeCloseTo(70);
    expect(bounds.width).toBeCloseTo(720);
    expect(appended.scene.layers[1]).toMatchObject({ rotation: 90, crop: { x: 0, y: 0, width: 740, height: 900 } });
  });
  it.each([1, 2, 3, 4, 5, 6, 7, 8] as const)("maps EXIF orientation %s in raw pixel coordinates", orientation => {
    const image = newImageLayer({ id: "photo", url: "asset://photo", width: 4, height: 2, orientation }, 10, 20);
    const bounds = layerBounds(image);
    expect(bounds.x).toBeCloseTo(10); expect(bounds.y).toBeCloseTo(20);
    expect(bounds.width).toBeCloseTo(orientation >= 5 ? 2 : 4);
    expect(bounds.height).toBeCloseTo(orientation >= 5 ? 4 : 2);
    expect(image.crop).toEqual({ x: 0, y: 0, width: 4, height: 2 });
    const rawTopLeft = { x: image.flipX ? image.width : 0, y: image.flipY ? image.height : 0 };
    const angle = image.rotation * Math.PI / 180;
    const x = image.x + rawTopLeft.x * Math.cos(angle) - rawTopLeft.y * Math.sin(angle) - 10;
    const y = image.y + rawTopLeft.x * Math.sin(angle) + rawTopLeft.y * Math.cos(angle) - 20;
    const expected = [[0, 0], [4, 0], [4, 2], [0, 2], [0, 0], [2, 0], [2, 4], [0, 4]][orientation - 1];
    expect(x).toBeCloseTo(expected[0]); expect(y).toBeCloseTo(expected[1]);
  });
});
