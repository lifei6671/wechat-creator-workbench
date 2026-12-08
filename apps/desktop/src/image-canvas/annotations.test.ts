import { describe, expect, it } from "vitest";
import { annotationBounds, drawAnnotation, newAnnotation, nextStep, resizeAnnotation, validateAnnotations, withAnnotations, type AnnotationSettings } from "./annotations";
import type { ImageScene } from "../../../../packages/shared-types";

const style: AnnotationSettings = { strokeWidth: 44, size: 42, value: "1", mode: "number", color: "#e5484d", background: "#3e63dd", opacity: 1 };
const empty: ImageScene = { schemaVersion: 1, artboard: { width: 1000, height: 650, background: { type: "transparent" } }, layers: [], layout: { mode: "free", gap: 0, padding: 0, columns: 2, align: "center", size: 0 } };

describe("image annotations", () => {
  it("increments numeric and alphabetical steps across letter boundaries", () => {
    expect(nextStep("9", "number")).toBe("10");
    expect(nextStep("A", "letter")).toBe("B");
    expect(nextStep("Z", "letter")).toBe("AA");
    expect(nextStep("AZ", "letter")).toBe("BA");
    expect(nextStep("ZZ", "letter")).toBe("AAA");
  });
  it("keeps either line endpoint anchored while the other moves, including reversed lines", () => {
    const arrow = drawAnnotation(newAnnotation("arrow", { x: 100, y: 100 }, style), { x: 100, y: 100 }, { x: 40, y: 70 });
    const moved = resizeAnnotation(arrow, "start", { x: 140, y: 120 });
    expect(moved.type === "arrow" && [moved.x + moved.toX, moved.y + moved.toY]).toEqual([40, 70]);
    expect(resizeAnnotation(moved, "end", { x: 200, y: 200 })).toMatchObject({ x: 140, y: 120, toX: 60, toY: 80 });
  });
  it("resizes all eight rectangle handles and normalizes crossing the opposite edge", () => {
    const rect = drawAnnotation(newAnnotation("rectangle", { x: 20, y: 30 }, style), { x: 20, y: 30 }, { x: 120, y: 90 });
    for (const handle of ["nw", "n", "ne", "e", "se", "s", "sw", "w"]) {
      const next = resizeAnnotation(rect, handle, { x: 10, y: 20 });
      expect(next).not.toEqual(rect);
      expect(annotationBounds(next).width).toBeGreaterThan(0);
      expect(annotationBounds(next).height).toBeGreaterThan(0);
    }
    expect(resizeAnnotation(rect, "w", { x: 150, y: 30 })).toMatchObject({ x: 120, width: 30, y: 30, height: 60 });
  });
  it("retains editable brush points and upgrades only the annotated scene", () => {
    const brush = newAnnotation("mosaic", { x: 100, y: 100 }, { ...style, opacity: .3 });
    const next = drawAnnotation(brush, { x: 100, y: 100 }, { x: 200, y: 100 });
    expect(next).toMatchObject({ points: [0, 0, 0, 0, 100, 0], opacity: 1 });
    const scene = withAnnotations(empty, [next]);
    expect(empty.schemaVersion).toBe(1);
    expect(scene.schemaVersion).toBe(2);
    expect(() => validateAnnotations(scene)).not.toThrow();
    expect(() => validateAnnotations(withAnnotations(empty, Array(201).fill(next)))).toThrow("200");
  });
});
