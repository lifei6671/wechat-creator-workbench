import { expect, test } from "@playwright/test";

const url = "https://mp.weixin.qq.com/s/3Vz2-lSZX91ZkHwnko5QYA";
const title = "别再到处收藏提示词了！土豆姐的7个AI对话技巧，普通人也能学会";

for (const source of [`[${title}](${url})`, `[**${title}**](${url})`, `**[${title}](${url})**`]) {
  test(`recognizes a complete link typed one character at a time: ${source.slice(0, 4)}`, async ({ page }) => {
    await page.goto("/tests/editor-link-input.html");
    const editor = page.getByRole("textbox", { name: "正文", exact: true });
    await expect.poll(() => page.evaluate(() => window.editorLinkInput.markdown())).toBe("");
    await editor.click();
    await page.keyboard.type(`头几天老李分析里土豆姐的提示词 ${source}，正文继续。`);
    await expect(editor.locator("a")).toHaveAttribute("href", url);
    await expect(editor.locator("a")).toHaveText(title);
    if (source.includes("**")) await expect(editor.locator("a strong, strong a")).toHaveText(title);
    const saved = await page.evaluate(() => window.editorLinkInput.markdown());
    expect(saved).not.toContain("\\[");
    expect(saved).toContain(url);
    await page.evaluate(() => window.editorLinkInput.reload());
    await expect(editor.locator("a")).toHaveAttribute("href", url);
    await expect(editor.locator("a")).toHaveText(title);
    await expect.poll(() => page.evaluate(() => window.editorLinkInput.markdown())).toBe(saved);
  });
}

test("preserves pasted Markdown and leaves escaped syntax and bare URLs as text", async ({ page }) => {
  await page.goto("/tests/editor-link-input.html");
  const editor = page.getByRole("textbox", { name: "正文", exact: true });
  await expect.poll(() => page.evaluate(() => window.editorLinkInput.markdown())).toBe("");
  await page.evaluate(source => window.editorLinkInput.paste(source), `[**${title}**](${url})`);
  await expect(editor.locator("a")).toHaveAttribute("href", url);
  await editor.click();
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.press("Backspace");
  await page.keyboard.type(`\\[文字](${url}) https://example.test/a_(b)`);
  await expect(editor.locator("a")).toHaveCount(0);
  expect(await page.evaluate(() => window.editorLinkInput.markdown())).toContain("example.test");
});
