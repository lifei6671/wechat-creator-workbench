import { expect, test, type Page } from "@playwright/test";
import type { ImageAnnotation } from "../../packages/shared-types";

const snapshot = (page: Page) => page.evaluate(() => window.imageCanvasTest.snapshot());
async function open(page: Page) {
  await page.setViewportSize({ width: 1360, height: 840 });
  await page.goto("/tests/image-canvas.html?annotations");
  await expect(page.getByRole("heading", { name: "编辑图片", exact: true })).toBeVisible();
  await expect(page.locator(".ic-error")).toHaveText("");
}
async function point(page: Page, x: number, y: number) {
  const caption = (await page.locator(".image-canvas-board-caption").boundingBox())!;
  const scale = await page.locator(".image-canvas-app").evaluate(el => Number((el as HTMLElement).style.getPropertyValue("--ic-view-scale")));
  return { x: caption.x + x * scale, y: caption.y - 12 - 650 * scale + y * scale };
}
async function drag(page: Page, from: number[], to: number[]) {
  const start = await point(page, from[0], from[1]), end = await point(page, to[0], to[1]);
  await page.mouse.move(start.x, start.y); await page.mouse.down();
  await page.mouse.move(end.x, end.y, { steps: 16 }); await page.mouse.up();
}
async function draw(page: Page, tool: string, from: number[], to: number[]) {
  await page.getByRole("button", { name: tool, exact: true }).click(); await drag(page, from, to);
}
async function items(page: Page, count: number): Promise<ImageAnnotation[]> {
  await expect.poll(async () => (await snapshot(page)).scene.annotations?.length ?? 0).toBe(count);
  return (await snapshot(page)).scene.annotations!;
}
async function stamp(page: Page, x: number, y: number) { const p = await point(page, x, y); await page.mouse.click(p.x, p.y); }
async function geometry(page: Page, index: number, expected: Record<string, number>) {
  await expect.poll(async () => { const a = (await snapshot(page)).scene.annotations?.[index];
    return Math.max(...Object.entries(expected).map(([key, value]) => Math.abs(Number(Reflect.get(a!, key)) - value))); }).toBeLessThan(1.2);
}

test("paints real mosaic with adjustable width and one undo per stroke, then reopens the draft", async ({ page }) => {
  await open(page);
  await page.getByRole("button", { name: "马赛克笔", exact: true }).click();
  await page.getByRole("slider", { name: "笔宽", exact: true }).fill("64");
  await drag(page, [300, 220], [730, 220]);
  const [mosaic] = await items(page, 1);
  expect(mosaic).toMatchObject({ type: "mosaic", strokeWidth: 64, opacity: 1 });
  expect(mosaic.type === "mosaic" && mosaic.points.length).toBeGreaterThan(12);
  await page.getByRole("button", { name: "撤销", exact: true }).click(); await items(page, 0);
  await page.getByRole("button", { name: "重做", exact: true }).click(); await items(page, 1);
  await page.getByRole("button", { name: "PNG", exact: true }).click();
  await page.getByRole("button", { name: "复制成品", exact: true }).click();
  await expect.poll(async () => (await snapshot(page)).completed).toBe(1);
  const pixels = await page.evaluate(() => window.imageCanvasTest.pixels([[501, 221], [503, 221], [501, 261], [503, 261]]));
  expect(pixels[0]).toEqual(pixels[1]);
  expect(pixels[2]).not.toEqual(pixels[3]);
  await page.getByRole("button", { name: "返回正文", exact: true }).click();
  await page.getByRole("button", { name: "重新编辑", exact: true }).click();
  expect((await snapshot(page)).scene.annotations).toEqual([mosaic]);
  await page.getByRole("button", { name: "选择工具", exact: true }).click(); await stamp(page, 500, 220);
  await page.getByRole("button", { name: "复制一份", exact: true }).click(); await items(page, 2);
  await page.getByRole("button", { name: "删除选中", exact: true }).click(); await items(page, 1);
});

test("increments numeric and alphabetic steps and edits both marker colors", async ({ page }) => {
  await open(page); await page.getByRole("button", { name: "步骤编号", exact: true }).click();
  await stamp(page, 350, 100); await stamp(page, 450, 100);
  expect((await items(page, 2)).map(a => a.type === "step" && a.value)).toEqual(["1", "2"]);
  await page.getByRole("button", { name: "字母 A, B, C", exact: true }).click();
  await page.getByRole("button", { name: "字体颜色 #211f26", exact: true }).click();
  await page.getByRole("button", { name: "背景颜色 #ffe629", exact: true }).click();
  await stamp(page, 550, 100); await stamp(page, 650, 100);
  const annotations = await items(page, 4);
  expect(annotations.slice(2).map(a => a.type === "step" && a.value)).toEqual(["A", "B"]);
  expect(annotations[2]).toMatchObject({ color: "#211f26", background: "#ffe629" });
  await page.getByRole("button", { name: "选择工具", exact: true }).click(); await stamp(page, 550, 100);
  await page.getByRole("textbox", { name: "编号", exact: true }).fill("Z");
  await page.getByRole("textbox", { name: "编号", exact: true }).blur();
  await expect.poll(async () => (await snapshot(page)).scene.annotations?.[2]).toMatchObject({ value: "Z" });
  await page.getByRole("button", { name: "PNG", exact: true }).click();
  await page.getByRole("button", { name: "复制成品", exact: true }).click();
  await expect.poll(async () => (await snapshot(page)).completed).toBe(1);
  const [pixel] = await page.evaluate(() => window.imageCanvasTest.pixels([[540, 100]]));
  expect(pixel).toEqual([255, 230, 41, 255]);
});

test("keeps mosaic over the same content after cropping, undo, redo and export", async ({ page }) => {
  await open(page);
  await page.getByRole("button", { name: "马赛克笔", exact: true }).click();
  await page.getByRole("slider", { name: "笔宽", exact: true }).fill("64");
  await drag(page, [630, 220], [730, 220]);
  const [mosaic] = await items(page, 1);
  await page.getByRole("button", { name: "选择工具", exact: true }).click();
  await stamp(page, 600, 400);
  await page.getByRole("button", { name: "裁剪", exact: true }).click();
  await expect(page.getByRole("button", { name: "完成裁剪", exact: true })).toBeEnabled();
  await page.getByRole("spinbutton", { name: "裁剪X 坐标", exact: true }).fill("500");
  await page.getByRole("spinbutton", { name: "裁剪宽度", exact: true }).fill("500");
  await page.getByRole("button", { name: "完成裁剪", exact: true }).click();
  await expect.poll(async () => (await snapshot(page)).scene.artboard.width).toBe(500);
  const expected = { ...mosaic, x: mosaic.x - 500 };
  expect((await snapshot(page)).scene.annotations).toEqual([expected]);
  await page.getByRole("button", { name: "撤销", exact: true }).click();
  await expect.poll(async () => (await snapshot(page)).scene.annotations).toEqual([mosaic]);
  await page.getByRole("button", { name: "重做", exact: true }).click();
  await expect.poll(async () => (await snapshot(page)).scene.annotations).toEqual([expected]);
  await page.getByRole("button", { name: "PNG", exact: true }).click();
  await page.getByRole("button", { name: "复制成品", exact: true }).click();
  await expect.poll(async () => (await snapshot(page)).completed).toBe(1);
  const pixels = await page.evaluate(() => window.imageCanvasTest.pixels([[150, 221], [152, 221], [150, 261], [152, 261]]));
  expect(pixels[0]).toEqual(pixels[1]);
  expect(pixels[2]).not.toEqual(pixels[3]);
  await page.getByRole("button", { name: "返回正文", exact: true }).click();
  await page.getByRole("button", { name: "重新编辑", exact: true }).click();
  expect((await snapshot(page)).scene.annotations).toEqual([expected]);
});

test("resizes rectangle edges and corners, adjusts both line endpoints and preserves highlight transparency", async ({ page }) => {
  await open(page);
  await draw(page, "高亮", [300, 300], [500, 360]);
  await draw(page, "矩形", [550, 300], [750, 400]);
  await draw(page, "线条", [300, 440], [500, 500]);
  await draw(page, "箭头", [600, 440], [750, 500]);
  await items(page, 4);
  await page.getByRole("button", { name: "选择工具", exact: true }).click();
  await stamp(page, 650, 350);
  await drag(page, [750, 350], [800, 350]);
  await geometry(page, 1, { width: 250, height: 100 });
  await drag(page, [550, 300], [530, 280]);
  await geometry(page, 1, { x: 530, y: 280, width: 270, height: 120 });
  await stamp(page, 400, 470);
  await drag(page, [300, 440], [280, 420]);
  await drag(page, [500, 500], [520, 510]);
  await geometry(page, 2, { x: 280, y: 420, toX: 240, toY: 90 });
  await stamp(page, 675, 470);
  await drag(page, [750, 500], [780, 520]);
  await geometry(page, 3, { toX: 180, toY: 80 });
  await page.getByRole("button", { name: "PNG", exact: true }).click();
  await page.getByRole("button", { name: "复制成品", exact: true }).click();
  await expect.poll(async () => (await snapshot(page)).completed).toBe(1);
  const pixels = await page.evaluate(() => window.imageCanvasTest.pixels([[400, 320], [400, 380], [530, 320], [400, 465]]));
  expect(pixels[0][3]).toBe(255); expect(pixels[0]).not.toEqual(pixels[1]);
  expect(pixels[2]).toEqual([229, 72, 77, 255]); expect(pixels[3]).toEqual([229, 72, 77, 255]);
  await page.screenshot({ path: `output/image-annotations-20261208/${test.info().project.name}-tools.png` });
});

test("cancels an unfinished stroke and pans without modifying the draft at a narrow viewport", async ({ page }) => {
  await open(page); await page.setViewportSize({ width: 1000, height: 640 });
  for (const label of ["马赛克笔", "步骤编号", "高亮", "矩形", "线条", "箭头", "添加图片", "图层列表"]) await expect(page.getByRole("button", { name: label, exact: true })).toBeInViewport();
  await page.getByRole("button", { name: "马赛克笔", exact: true }).click();
  const p = await point(page, 300, 300), q = await point(page, 450, 350);
  await page.mouse.move(p.x, p.y); await page.mouse.down(); await page.mouse.move(q.x, q.y, { steps: 12 });
  await page.keyboard.press("Escape"); await page.mouse.up();
  await page.getByRole("button", { name: "平移画布", exact: true }).click();
  await drag(page, [300, 300], [400, 350]);
  expect((await snapshot(page)).version).toBe(1);
  expect((await snapshot(page)).scene.annotations).toBeUndefined();
  await expect(page.getByRole("heading", { name: "编辑图片", exact: true })).toBeVisible();
});

test("exports every annotation at 2x in PNG, JPEG and WebP", async ({ page }) => {
  await open(page);
  await draw(page, "马赛克笔", [300, 220], [600, 220]);
  await page.getByRole("button", { name: "步骤编号", exact: true }).click(); await stamp(page, 600, 100);
  await draw(page, "高亮", [300, 300], [500, 360]);
  await draw(page, "矩形", [550, 300], [750, 400]);
  await draw(page, "线条", [300, 440], [500, 500]);
  await draw(page, "箭头", [600, 440], [750, 500]);
  await items(page, 6);
  await page.getByRole("combobox", { name: "导出倍率" }).selectOption("2");
  for (const [index, format] of ["PNG", "JPG", "WebP"].entries()) {
    await page.getByRole("button", { name: format, exact: true }).click();
    await page.getByRole("button", { name: "复制成品", exact: true }).click();
    await expect.poll(async () => (await snapshot(page)).completed).toBe(index + 1);
    expect((await snapshot(page)).output).toMatchObject({ width: 2000, height: 1300, mime: ["png", "jpeg", "webp"][index] });
    const pixels = await page.evaluate(() => window.imageCanvasTest.pixels([[1100, 660], [800, 640], [800, 760], [1180, 200]]));
    expect(pixels[0][0]).toBeGreaterThan(200); expect(pixels[0][1]).toBeLessThan(100);
    expect(pixels[1]).not.toEqual(pixels[2]); expect(pixels[3][2]).toBeGreaterThan(180);
  }
});

test("replaces translucent source details without increasing alpha and keeps JPEG matte behind mosaic", async ({ page }) => {
  await open(page); await page.goto("/tests/image-canvas.html?annotations&alpha");
  await page.getByRole("button", { name: "马赛克笔", exact: true }).click();
  await drag(page, [300, 220], [730, 220]);
  await stamp(page, 600, 260);
  await items(page, 2);
  await page.getByRole("button", { name: "PNG", exact: true }).click();
  await page.getByRole("button", { name: "复制成品", exact: true }).click();
  await expect.poll(async () => (await snapshot(page)).completed).toBe(1);
  const pixels = await page.evaluate(() => window.imageCanvasTest.pixels([[501, 221], [503, 221], [601, 261], [603, 261]]));
  expect(pixels[0]).toEqual(pixels[1]); expect(pixels[0][3]).toBeCloseTo(128, -0.3);
  expect(pixels[2]).toEqual(pixels[3]); expect(pixels[2][3]).toBeCloseTo(128, -0.3);
  await page.getByRole("button", { name: "JPG", exact: true }).click();
  await page.getByRole("button", { name: "复制成品", exact: true }).click();
  await expect.poll(async () => (await snapshot(page)).completed).toBe(2);
  const [jpeg] = await page.evaluate(() => window.imageCanvasTest.pixels([[501, 221]]));
  expect(jpeg[3]).toBe(255);
  for (let i = 0; i < 3; i++) expect(jpeg[i]).toBeCloseTo((pixels[0][i] + 255) / 2, -1);
});
