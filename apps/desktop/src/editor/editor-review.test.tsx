// @vitest-environment jsdom
import { Theme } from "@radix-ui/themes";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { EditorView } from "@milkdown/kit/prose/view";
import { TextSelection } from "@milkdown/kit/prose/state";
import { closeHistory } from "@milkdown/kit/prose/history";
import { SearchQuery } from "prosemirror-search";
import highlighter from "highlight.js/lib/common";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { MarkdownEditor, type MarkdownEditorHandle } from "../../../../packages/editor-react";

beforeAll(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Object.defineProperties(Range.prototype, {
    getClientRects: { configurable: true, value: () => [new DOMRect()] },
    getBoundingClientRect: { configurable: true, value: () => new DOMRect() },
  });
});
afterAll(() => {
  vi.unstubAllGlobals();
  Reflect.deleteProperty(Range.prototype, "getClientRects");
  Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
});

async function mount(value: string, convertLinks = false, lineNumbers = false) {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  let handle: MarkdownEditorHandle | null = null;
  flushSync(() => root.render(<Theme><MarkdownEditor entryId="probe" value={value} readOnly={false} convertLinks={convertLinks} lineNumbers={lineNumbers}
    ref={value => { handle = value; }} onDocumentChanged={() => {}} onBlur={() => {}} /></Theme>));
  await vi.waitFor(() => expect(handle).not.toBeNull());
  const focus = vi.spyOn(EditorView.prototype, "focus");
  handle!.focus();
  const view = focus.mock.contexts.at(-1) as EditorView;
  focus.mockRestore();
  return { root, container, handle: handle!, view, dispose() { flushSync(() => root.unmount()); container.remove(); } };
}

function enter(container: HTMLElement, label: string, value: string) {
  flushSync(() => {
    const field = container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
function click(container: HTMLElement, label: string) {
  flushSync(() => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click());
}

function type(view: EditorView, text: string) {
  for (const character of text) {
    const { from, to } = view.state.selection;
    const insert = () => view.state.tr.insertText(character, from, to);
    if (!view.someProp("handleTextInput", handler => handler(view, from, to, character, insert))) view.dispatch(insert());
  }
}

it.each([
  ["[普通标题](https://example.test/article)", "普通标题"],
  ["[**加粗标题**](https://example.test/article)", "加粗标题"],
  ["[前文 **加粗** 和 *斜体*](https://example.test/article)", "前文 加粗 和 斜体"],
  ["[标题 `code`](https://example.test/article)", "标题 code"],
  ["**[加粗标题](https://example.test/article)**", "加粗标题"],
])("recognizes a link typed character by character and preserves its marks: %s", async (source, label) => {
  const m = await mount("");
  try {
    type(m.view, source);
    expect(m.container.querySelector("a")?.getAttribute("href")).toBe("https://example.test/article");
    expect(m.view.state.doc.textContent).toBe(label);
    if (source.includes("**")) expect(m.container.querySelector("a strong, strong a")?.textContent).toContain("加粗");
    const saved = m.handle.captureMarkdown().markdown;
    expect(saved).not.toContain("\\[");
    const reopened = await mount(saved);
    try {
      expect(reopened.view.state.doc.toJSON()).toEqual(m.view.state.doc.toJSON());
    } finally { reopened.dispose(); }
  } finally { m.dispose(); }
});

it.each([true, false])("completes a link only after both fields are pasted (label first=%s)", async labelFirst => {
  const m = await mount("");
  const url = "https://example.test/a_(b)?x=1&y=2";
  const paste = async (position: number, text: string) => {
    m.view.dispatch(closeHistory(m.view.state.tr.setSelection(TextSelection.create(m.view.state.doc, position))));
    m.handle.clipboard("paste", { read: async () => text, write: vi.fn(), onError: error => { throw error; } });
    await m.handle.pendingEdits();
  };
  try {
    type(m.view, "前[]()后");
    if (labelFirst) await paste(3, "标题");
    else await paste(5, url);
    const incomplete = m.view.state.doc;
    expect(m.container.querySelector("a")).toBeNull();
    if (labelFirst) await paste(7, url);
    else await paste(3, "标题");
    expect(m.container.querySelector("a")?.getAttribute("href")).toBe(url);
    expect(m.view.state.doc.textContent).toBe("前标题后");
    m.handle.command("undo");
    expect(m.view.state.doc.eq(incomplete)).toBe(true);
    m.handle.command("redo");
    type(m.view, "续");
    expect(m.view.state.doc.textContent).toBe("前标题续后");
    expect(m.container.querySelector("a")?.textContent).toBe("标题");
  } finally { m.dispose(); }
});

it("completes a typed label at the original paste location without moving a later caret", async () => {
  const m = await mount("");
  try {
    type(m.view, "[**标题**]()后文");
    expect(m.view.state.doc.textContent).toBe("[标题]()后文");
    m.view.dispatch(m.view.state.tr.setSelection(TextSelection.create(m.view.state.doc, 6)));
    m.handle.clipboard("paste", { read: async () => "https://example.test/article", write: vi.fn(), onError: error => { throw error; } });
    m.view.dispatch(m.view.state.tr.setSelection(TextSelection.atEnd(m.view.state.doc)));
    await m.handle.pendingEdits();
    expect(m.container.querySelector("a strong, strong a")?.textContent).toBe("标题");
    type(m.view, "续");
    expect(m.view.state.doc.textContent).toBe("标题后文续");
  } finally { m.dispose(); }
});

it.each([
  ["裸网址：|", false],
  ["[标题](|)", true],
  ["[标题](|", false],
  ["\\[标题](|)", false],
  ["`[示例](|)", false],
  ["![图片](|)后文", false],
  ["[标题](https://example.test/other) 网址：|。", false],
] as const)("keeps literal text when pasting into %s (plain=%s)", async (source, plain) => {
  const m = await mount("");
  const url = "https://example.test/article";
  try {
    m.view.dispatch(m.view.state.tr.insertText(source.replace("|", "")));
    m.view.dispatch(m.view.state.tr.setSelection(TextSelection.create(m.view.state.doc, source.indexOf("|") + 1)));
    m.handle.clipboard("paste", { read: async () => url, write: vi.fn(), onError: error => { throw error; } }, undefined, plain);
    await m.handle.pendingEdits();
    expect(m.view.state.doc.textContent).toBe(source.replace("|", url));
    expect(m.container.querySelector("a")).toBeNull();
  } finally { m.dispose(); }
});

it("keeps inline formula positions intact before a newly completed link", async () => {
  const m = await mount("$x^2$ 前文");
  try {
    const formula = m.view.state.doc.firstChild!.firstChild!;
    m.view.dispatch(m.view.state.tr.setSelection(TextSelection.create(m.view.state.doc, m.view.state.doc.firstChild!.content.size + 1)));
    type(m.view, " [标题](https://example.test/article)");
    expect(m.view.state.doc.firstChild!.firstChild).toBe(formula);
    expect(m.container.querySelector("a")?.textContent).toBe("标题");
    expect(m.handle.captureMarkdown().markdown).toBe("$x^2$ 前文 [标题](https://example.test/article)");
  } finally { m.dispose(); }
});

it("preserves existing bold, italic and code marks when completing a link around formatted text", async () => {
  const m = await mount("**加粗** 和 *斜体* `code`");
  try {
    m.view.dispatch(m.view.state.tr.setSelection(TextSelection.create(m.view.state.doc, 1)));
    type(m.view, "[");
    m.view.dispatch(m.view.state.tr.setSelection(TextSelection.create(m.view.state.doc, m.view.state.doc.firstChild!.content.size + 1)));
    type(m.view, "](https://example.test/article)");
    expect(m.view.state.doc.textContent).toBe("加粗 和 斜体 code");
    for (const tag of ["strong", "em", "code"]) {
      expect(m.container.querySelector(`a ${tag}, ${tag} a`)).not.toBeNull();
    }
    expect(m.handle.captureMarkdown().markdown).not.toContain("\\[");
  } finally { m.dispose(); }
});

it("completes a titled link with balanced URL parentheses and keeps the following text outside the link", async () => {
  const m = await mount("前文 后文");
  try {
    m.view.dispatch(m.view.state.tr.setSelection(TextSelection.create(m.view.state.doc, 4)));
    type(m.view, '[标题](https://example.test/a_(b)?x=1&y=2 "提示")');
    expect(m.container.querySelector("a")?.getAttribute("href")).toBe("https://example.test/a_(b)?x=1&y=2");
    expect(m.container.querySelector("a")?.getAttribute("title")).toBe("提示");
    type(m.view, "新增");
    expect(m.container.querySelector("a")?.textContent).toBe("标题");
    expect(m.view.state.doc.textContent).toBe("前文 标题新增后文");
  } finally { m.dispose(); }
});

it("undoes and redoes completion together with its closing parenthesis", async () => {
  const m = await mount("");
  try {
    type(m.view, "[**标题**](https://example.test/article");
    const incomplete = m.view.state.doc;
    m.view.dispatch(closeHistory(m.view.state.tr));
    type(m.view, ")");
    const complete = m.view.state.doc;
    expect(m.container.querySelector("a strong, strong a")?.textContent).toBe("标题");
    m.handle.command("undo");
    expect(m.view.state.doc.eq(incomplete)).toBe(true);
    m.handle.command("redo");
    expect(m.view.state.doc.eq(complete)).toBe(true);
  } finally { m.dispose(); }
});

it.each([
  String.raw`\[文字](https://example.test/article)`,
  "[未完成](https://example.test/article",
  "https://example.test/a_(b)",
  "name@example.test",
  "`[代码](https://example.test/article)`",
])("leaves literal, incomplete or code content unlinked while typing: %s", async source => {
  const m = await mount("");
  try {
    type(m.view, source);
    expect(m.container.querySelector("a")).toBeNull();
  } finally { m.dispose(); }
});

it.each([
  ["官方 P2P 网络架构图", "https://github.com/LewisOrton/tailremote/raw/main/docs/assets/arch-light.svg", ""],
  ["", "https://example.test/a_(b).png?size=large&v=2", "标题"],
])("completes a typed Markdown image, preserving the cursor, history and source: %s", async (alt, src, title) => {
  const m = await mount("前后", true);
  try {
    m.view.dispatch(m.view.state.tr.setSelection(TextSelection.create(m.view.state.doc, 2)));
    const source = `![${alt}](${src}${title ? ` "${title}"` : ""})`;
    type(m.view, source.slice(0, -1));
    const incomplete = m.view.state.doc;
    expect(incomplete.textContent).toBe(`前${source.slice(0, -1)}后`);
    m.view.dispatch(closeHistory(m.view.state.tr));
    type(m.view, ")");
    const image = m.view.state.doc.firstChild!.child(1);
    expect(image.type.name).toBe("image");
    expect(image.attrs).toMatchObject({ src, alt, title });
    m.handle.command("undo");
    expect(m.view.state.doc.eq(incomplete)).toBe(true);
    m.handle.command("redo");
    type(m.view, "续");
    const saved = m.handle.captureMarkdown().markdown;
    if (alt) expect(saved).toBe(`前${source}续后`);
    expect(m.view.state.doc.textContent).toBe("前续后");
    const reopened = await mount(saved, true);
    try { expect(reopened.view.state.doc.toJSON()).toEqual(m.view.state.doc.toJSON()); }
    finally { reopened.dispose(); }
  } finally { m.dispose(); }
});

it.each(["`![示例](https://example.test/a.svg)`", String.raw`!\[示例](https://example.test/a.svg)`])(
  "leaves image syntax in code and escaped examples literal: %s", async source => {
    const m = await mount("");
    try {
      type(m.view, source);
      expect(m.container.querySelector(".rich-image")).toBeNull();
      expect(m.view.state.doc.textContent).toContain("示例");
    } finally { m.dispose(); }
  },
);

it("recognizes a complete image committed at once and keeps plain-text paste literal", async () => {
  const m = await mount("");
  const source = "![架构图](https://example.test/arch.svg)";
  try {
    m.view.dispatch(m.view.state.tr.insertText(source).setMeta("composition", 1));
    expect(m.view.state.doc.firstChild!.firstChild!.type.name).toBe("image");
    expect(m.handle.clipboard("paste", { read: async () => source, write: vi.fn(), onError: vi.fn() }, undefined, true)).toBe(true);
    await m.handle.pendingEdits();
    expect(m.view.state.doc.textContent).toBe(source);
    expect(m.container.querySelectorAll(".rich-image")).toHaveLength(1);
  } finally { m.dispose(); }
});

it("recognizes an existing incomplete image when its opening bracket is typed", async () => {
  const url = "https://static.disign.me/wechat/8866f92c-a2ef-401d-b010-020c1028f3aa/20261205-672d2d8b248576cec59ec235dd0b703d55a0d8cd3508bbe8621a6c1e61548db7.webp";
  const m = await mount(`!GPUI 原生界面]\\(https\\:${url.slice(6)})`);
  try {
    expect(m.view.state.doc.firstChild!.textContent).toBe(`!GPUI 原生界面](${url})`);
    m.view.dispatch(m.view.state.tr.setSelection(TextSelection.create(m.view.state.doc, 2)));
    const handled = m.view.someProp("handleTextInput", handler => handler(m.view, 2, 2, "[",
      () => m.view.state.tr.insertText("[")));
    if (!handled) m.view.dispatch(m.view.state.tr.insertText("["));
    expect(m.view.state.doc.firstChild!.firstChild!.type.name).toBe("image");
    expect(m.view.state.doc.firstChild!.firstChild!.attrs).toMatchObject({ src: url, alt: "GPUI 原生界面" });
    expect(m.handle.captureMarkdown().markdown).toBe(`![GPUI 原生界面](${url})`);
    m.handle.command("undo");
    expect(m.view.state.doc.textContent).toBe(`!GPUI 原生界面](${url})`);
    m.handle.command("redo");
    expect(m.view.state.doc.firstChild!.firstChild!.type.name).toBe("image");
  } finally { m.dispose(); }
});

it.each([false, true])("restores a pasted image after deleting and reinserting its opening bracket (composition=%s)", async composition => {
  const url = "https://static.disign.me/wechat/8866f92c-a2ef-401d-b010-020c1028f3aa/20261208-1da93cec0b3ebef9ad35f5562ed39575f2543874f65325da2b1274393a81e927.webp";
  const m = await mount("");
  try {
    m.handle.clipboard("paste", { read: async () => `![去结算](${url})`, write: async () => {}, onError: error => { throw error; } });
    await m.handle.pendingEdits();
    expect(m.container.querySelector(".rich-image")).not.toBeNull();
    click(m.container, "图片源码");
    const field = m.container.querySelector<HTMLTextAreaElement>("textarea[aria-label='图片 Markdown 源码']")!;
    field.value = `!去结算](${url})`;
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(m.view.state.doc.textContent).toBe(`!去结算](${url})`);
    m.view.dispatch(m.view.state.tr.setSelection(TextSelection.create(m.view.state.doc, 2)));
    m.view.dispatch(closeHistory(m.view.state.tr));
    if (composition) {
      m.view.dom.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      const text = m.view.dom.querySelector("p")!.firstChild as Text;
      text.insertData(1, "[");
      document.getSelection()!.collapse(text, 2);
      document.dispatchEvent(new Event("selectionchange"));
      await vi.waitFor(() => expect(m.view.state.doc.textContent).toBe(`![去结算](${url})`));
      expect(m.container.querySelector(".rich-image")).toBeNull();
      await new Promise(resolve => setTimeout(resolve, 550));
      m.view.dom.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "[" }));
    } else m.view.dispatch(m.view.state.tr.insertText("["));
    await vi.waitFor(() => expect(m.view.state.doc.firstChild!.firstChild!.type.name).toBe("image"));
    const saved = m.handle.captureMarkdown().markdown;
    expect(saved).toBe(`![去结算](${url})`);
    m.handle.command("undo");
    expect(m.view.state.doc.textContent).toBe(`!去结算](${url})`);
    m.handle.command("redo");
    expect(m.view.state.doc.firstChild!.firstChild!.type.name).toBe("image");
    const reopened = await mount(saved);
    try { expect(reopened.view.state.doc.toJSON()).toEqual(m.view.state.doc.toJSON()); }
    finally { reopened.dispose(); }
  } finally { m.dispose(); }
});

it("recognizes an incomplete image after a DOM edit without replacing surrounding text", async () => {
  const url = "https://images.example.test/a_(b).png?size=large&v=2";
  const m = await mount(`前文 !图片说明](${url} \"图片标题\") 后文`);
  try {
    const text = m.view.dom.querySelector("p")!.firstChild as Text;
    const offset = text.data.indexOf("!") + 1;
    text.insertData(offset, "[");
    document.getSelection()!.collapse(text, offset + 1);
    document.dispatchEvent(new Event("selectionchange"));
    await vi.waitFor(() => expect(m.view.state.doc.firstChild!.childCount).toBe(3));
    const paragraph = m.view.state.doc.firstChild!;
    expect(paragraph.child(0).text).toBe("前文 ");
    expect(paragraph.child(1).type.name).toBe("image");
    expect(paragraph.child(1).attrs).toMatchObject({ src: url, alt: "图片说明", title: "图片标题" });
    expect(paragraph.child(2).text).toBe(" 后文");
    expect(m.view.state.selection.empty).toBe(true);
    expect(m.view.state.selection.from).toBe(5);
  } finally { m.dispose(); }
});

it.each([
  "`!图片](https://images.example.test/a.png)`",
  "```\n!图片](https://images.example.test/a.png)\n```",
  "!图片](https://images.example.test/a.png",
])("keeps code and still-incomplete image syntax as text ($source)", async source => {
  const m = await mount(source);
  try {
    let position = 0;
    m.view.state.doc.descendants((node, pos) => {
      if (node.isText && node.text!.includes("!")) position = pos + node.text!.indexOf("!") + 1;
    });
    m.view.dispatch(m.view.state.tr.insertText("[", position));
    const types: string[] = [];
    m.view.state.doc.descendants(node => { types.push(node.type.name); });
    expect(types).not.toContain("image");
    expect(m.view.state.doc.textContent).toContain("![图片](https://images.example.test/a.png");
  } finally { m.dispose(); }
});

it("keeps escaped image examples literal when another part of the paragraph is edited", async () => {
  const m = await mount("\\!\\[图片\\]\\(https://images.example.test/a.png) 后文");
  try {
    m.view.dispatch(m.view.state.tr.insertText("补充", m.view.state.doc.content.size - 1));
    expect(m.view.state.doc.firstChild!.firstChild!.type.name).toBe("text");
    expect(m.view.state.doc.textContent).toBe("![图片](https://images.example.test/a.png) 后文补充");
  } finally { m.dispose(); }
});

it.each(["inlineCode", "link"])("keeps an opening bracket inserted with an explicit %s mark as text", async mark => {
  const m = await mount("!图片](https://images.example.test/a.png)");
  try {
    const stored = m.view.state.schema.marks[mark].create(mark === "link" ? { href: "https://example.test" } : undefined);
    m.view.dispatch(m.view.state.tr.setSelection(TextSelection.create(m.view.state.doc, 2)).setStoredMarks([stored]));
    m.view.dispatch(m.view.state.tr.insertText("["));
    expect(m.view.state.doc.textContent).toBe("![图片](https://images.example.test/a.png)");
    expect(m.view.state.doc.firstChild!.child(1).text).toBe("[");
    expect(m.view.state.doc.firstChild!.child(1).marks.some(value => value.type.name === mark)).toBe(true);
  } finally { m.dispose(); }
});

it.each(["**", "__"])("recognizes %s bold when a separator is added after its closing delimiter", async delimiter => {
  const source = `${delimiter}标题：${delimiter}不到两个月斩获 2.3K Star！`;
  const m = await mount(source);
  try {
    expect(m.container.querySelector("strong")).toBeNull();
    const pos = source.indexOf("不到") + 1;
    m.view.dispatch(m.view.state.tr.setSelection(TextSelection.create(m.view.state.doc, pos)));
    m.view.dispatch(m.view.state.tr.insertText(" "));
    expect(m.container.querySelector("strong")?.textContent).toBe("标题：");
    expect(m.view.state.doc.textContent).toBe("标题： 不到两个月斩获 2.3K Star！");
    expect(m.view.state.selection.from).toBe(5);
    const changed = m.handle.captureMarkdown().markdown;
    m.handle.command("undo");
    expect(m.container.querySelector("strong")).toBeNull();
    expect(m.view.state.doc.textContent).toBe(source);
    m.handle.command("redo");
    expect(m.handle.captureMarkdown().markdown).toBe(changed);
    expect(m.container.querySelector("strong")?.textContent).toBe("标题：");
  } finally { m.dispose(); }
});

it.each(["**", "__"])("still recognizes %s bold after removing invalid inner whitespace", async delimiter => {
  const source = `${delimiter}标题： ${delimiter} 后文`;
  const m = await mount(source);
  try {
    const pos = source.indexOf(" ") + 1;
    m.view.dispatch(m.view.state.tr.delete(pos, pos + 1));
    expect(m.container.querySelector("strong")?.textContent).toBe("标题：");
  } finally { m.dispose(); }
});

it.each([
  { source: "\\*\\*literal\\*\\*后文", needle: "后文" },
  { source: "`**标题：**后文`", needle: "后文" },
  { source: "**标题：**后文", needle: "文" },
  { source: "**标题： **后文", needle: "后文" },
])("keeps unrelated or still-invalid literal syntax when inserting a space ($source)", async ({ source, needle }) => {
  const m = await mount(source);
  try {
    const text = m.view.state.doc.textContent;
    m.view.dispatch(m.view.state.tr.insertText(" ", text.indexOf(needle) + 1));
    expect(m.container.querySelector("strong")).toBeNull();
    expect(m.view.state.doc.textContent).toBe(text.replace(needle, " " + needle));
  } finally { m.dispose(); }
});

const inlineSentence = "搜索 `ToysRust` 然后下载。";

it.each(["type", "right first", "paste ticks", "paste inside", "insert", "replace", "composition"])(
  "recognizes inline code in a sentence (%s)", async mode => {
    const plain = "搜索 ToysRust 然后下载。";
    const m = await mount(mode === "type" ? "搜索  然后下载。" : ["insert", "composition"].includes(mode) ? "" : plain);
    try {
      const { view } = m;
      const select = (from: number, to = from) =>
        view.dispatch(closeHistory(view.state.tr.setSelection(TextSelection.create(view.state.doc, from, to))));
      const paste = async (text: string) => {
        m.handle.clipboard("paste", { read: async () => text, write: vi.fn(), onError: error => { throw error; } });
        await m.handle.pendingEdits();
      };
      if (mode === "type") {
        select(4);
        type(view, "`ToysRust`");
      } else if (mode === "insert") view.dispatch(view.state.tr.insertText(inlineSentence));
      else if (mode === "composition") {
        view.dom.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
        view.dispatch(view.state.tr.insertText(inlineSentence).setMeta("composition", 1));
        expect(m.container.querySelector("p code")).toBeNull();
        view.dom.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
        await vi.waitFor(() => expect(m.container.querySelector("p code")).not.toBeNull());
      } else if (mode === "replace") {
        select(4, 12);
        const insert = () => view.state.tr.insertText("`ToysRust`", 4, 12);
        if (!view.someProp("handleTextInput", handler => handler(view, 4, 12, "`ToysRust`", insert))) view.dispatch(insert());
      } else if (mode === "paste inside") {
        view.dispatch(view.state.tr.insertText("``", 4, 12));
        select(5);
        await paste("ToysRust");
      } else {
        for (const position of [12, 4]) {
          select(position);
          if (mode === "paste ticks") await paste("`");
          else type(view, "`");
        }
      }
      expect(m.container.querySelector("p code")?.textContent).toBe("ToysRust");
      expect(view.state.doc.textContent).toBe(plain);
      const saved = m.handle.captureMarkdown().markdown;
      expect(saved).toBe(inlineSentence);
      const reopened = await mount(saved);
      try {
        expect(reopened.container.querySelector("p code")?.textContent).toBe("ToysRust");
      } finally { reopened.dispose(); }
      m.handle.command("undo");
      expect(m.container.querySelector("p code")).toBeNull();
      m.handle.command("redo");
      expect(m.container.querySelector("p code")?.textContent).toBe("ToysRust");
    } finally { m.dispose(); }
  },
);

it("only formats newly completed inline code and keeps escaped and plain-text examples literal", async () => {
  const m = await mount("&#x20;搜索 \\`示例\\` 和 ToysRust\\` 然后下载。");
  try {
    const { view } = m;
    const pos = view.state.doc.textContent.indexOf("ToysRust") + 1;
    view.dispatch(view.state.tr.insertText("`", pos));
    expect(m.handle.captureMarkdown().markdown).toBe("&#x20;搜索 \\`示例\\` 和 `ToysRust` 然后下载。");
    view.dispatch(view.state.tr.setSelection(TextSelection.atEnd(view.state.doc)));
    m.handle.clipboard("paste", { read: async () => "`literal`", write: vi.fn(), onError: vi.fn() }, undefined, true);
    await m.handle.pendingEdits();
    expect([...m.container.querySelectorAll("p code")].map(node => node.textContent)).toEqual(["ToysRust"]);
    expect(view.state.doc.textContent).toContain("`literal`");
  } finally { m.dispose(); }
});

const windowsPath = "%LOCALAPPDATA%\\Microsoft\\PowerToys";
const pathFence = "```" + windowsPath + "```";

it.each(["opening", "closing", "source", "insert", "paste", "rapid End"])("turns a standalone path into a code block (%s)", async mode => {
  const m = await mount(mode === "source" ? "`" + windowsPath + "`" : mode === "insert" || mode === "paste" ? "" : windowsPath);
  try {
    const { view } = m;
    if (mode === "paste") {
      m.handle.clipboard("paste", { read: async () => pathFence, write: vi.fn(), onError: error => { throw error; } });
      await m.handle.pendingEdits();
    } else if (mode === "insert") {
      view.dispatch(view.state.tr.insertText(pathFence));
    } else {
      if (mode === "source") {
        view.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
        expect(view.state.doc.firstChild!.type.name).toBe("markdown_source");
      }
      for (const start of mode === "closing" ? [false, true] : [true, false]) {
        const pos = start ? 1 : view.state.doc.firstChild!.nodeSize - 1;
        if (!start && mode === "rapid End") {
          // The browser reports the insertion at the end before its selectionchange arrives.
          view.someProp("handleTextInput", handler => handler(view, pos, pos, "`", () => view.state.tr.insertText("`", pos)));
          type(view, "``");
          continue;
        }
        view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, pos)));
        type(view, mode === "source" ? "``" : "```");
      }
    }
    expect(m.container.querySelector("pre > code")?.textContent).toBe(windowsPath);
    const saved = m.handle.captureMarkdown().markdown;
    expect(saved).toBe("```\n" + windowsPath + "\n```");
    const reopened = await mount(saved);
    try {
      expect(reopened.container.querySelector("pre > code")?.textContent).toBe(windowsPath);
    } finally { reopened.dispose(); }
    m.handle.command("undo");
    expect(m.container.querySelector("pre")).toBeNull();
    m.handle.command("redo");
    expect(m.container.querySelector("pre > code")?.textContent).toBe(windowsPath);
  } finally { m.dispose(); }
});

it("loads standalone triple ticks as a block without changing inline, escaped or literal code", async () => {
  const literal = pathFence.replaceAll("`", "\\`");
  const source = [pathFence, "路径 " + pathFence, "`x`", "``a`b``", literal, "````text\n" + pathFence + "\n````"].join("\n\n");
  const m = await mount(source);
  try {
    expect([...m.container.querySelectorAll("pre > code")].map(element => element.textContent)).toEqual([windowsPath, pathFence]);
    expect([...m.container.querySelectorAll("p > code")].map(element => element.textContent)).toEqual([windowsPath, "x", "a`b"]);
    expect(m.handle.captureMarkdown().markdown).toBe(source);
  } finally { m.dispose(); }
});

it.each([false, true])("keeps pasted literal fences as text (plainText=%s)", async plainText => {
  const m = await mount("");
  try {
    const text = plainText ? pathFence : pathFence.replaceAll("`", "\\`");
    m.handle.clipboard("paste", { read: async () => text, write: vi.fn(), onError: error => { throw error; } }, undefined, plainText);
    await m.handle.pendingEdits();
    expect(m.view.state.doc.firstChild!.type.name).toBe("paragraph");
    expect(m.view.state.doc.textContent).toBe(pathFence);
  } finally { m.dispose(); }
});

it.each([
  { closingFirst: false, surrounding: false }, { closingFirst: true, surrounding: false },
  { closingFirst: false, surrounding: true }, { closingFirst: true, surrounding: true },
])("promotes inline code when two backticks are added to each side ($closingFirst, $surrounding)", async ({ closingFirst, surrounding }) => {
  const m = await mount(surrounding ? "前文\n\n**说明** `const value = 1;` 后文\n\n末段" : "`const value = 1;`");
  try {
    for (const opening of closingFirst ? [false, true] : [true, false]) {
      for (let index = 0; index < 2; index++) {
        let from = 0, to = 0;
        m.view.state.doc.descendants((node, pos) => {
          if (node.isText && node.marks.some(mark => mark.type.name === "inlineCode")) {
            from = pos;
            to = pos + node.nodeSize;
          }
        });
        const position = opening ? from : to;
        m.view.dispatch(m.view.state.tr.setSelection(TextSelection.create(m.view.state.doc, position)));
        const handled = m.view.someProp("handleTextInput", handler => handler(m.view, position, position, "`",
          () => m.view.state.tr.insertText("`")));
        if (!handled) m.view.dispatch(m.view.state.tr.insertText("`"));
        if (index === 0) expect(m.container.querySelector("pre")).toBeNull();
      }
    }
    expect(m.container.querySelector("pre > code")?.textContent).toBe("const value = 1;");
    expect(m.handle.captureMarkdown().markdown).toBe(surrounding
      ? "前文\n\n**说明** \n\n```\nconst value = 1;\n```\n\n&#x20;后文\n\n末段" : "```\nconst value = 1;\n```");
    expect(m.view.state.selection.$from.parent.type.name).toBe("code_block");
    m.handle.command("undo");
    expect(m.container.querySelector("pre")).toBeNull();
    expect(m.container.querySelector("p code")?.textContent).toBe("const value = 1;");
  } finally { m.dispose(); }
});

it.each([false, true])("promotes the screenshot's fenced inline code after a DOM edit (composition=%s)", async composition => {
  const command = "npm i -g @el4cteo/fast-anything";
  const m = await mount("`" + command + "`");
  try {
    const code = m.container.querySelector("p > code")!;
    if (composition) m.view.dom.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    const leading = document.createTextNode("``");
    const trailing = document.createTextNode("``");
    code.before(leading);
    code.after(trailing);
    document.getSelection()!.collapse(trailing, 2);
    document.dispatchEvent(new Event("selectionchange"));
    if (composition) {
      await vi.waitFor(() => expect(m.view.state.doc.textContent).toBe("``" + command + "``"));
      expect(m.container.querySelector("pre")).toBeNull();
      m.view.dom.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    }
    await vi.waitFor(() => expect(m.container.querySelector("pre > code")?.textContent).toBe(command));
    expect(m.handle.captureMarkdown().markdown).toBe("```\n" + command + "\n```");
    m.handle.command("undo");
    expect(m.container.querySelector("pre")).toBeNull();
    expect(m.container.querySelector("p > code")?.textContent).toBe(command);
  } finally { m.dispose(); }
});

it("keeps escaped inline fences unchanged during initial document layout", async () => {
  const source = "\\`\\``npm i -g @el4cteo/fast-anything`\\`\\`\n\n```\nlast block\n```";
  const m = await mount(source);
  try {
    expect(m.container.querySelectorAll("pre")).toHaveLength(1);
    expect(m.container.querySelector("p > code")?.textContent).toBe("npm i -g @el4cteo/fast-anything");
    expect(m.handle.captureMarkdown().markdown).toBe(source);
  } finally { m.dispose(); }
});

it.each([false, true])("preserves escaped fences and the caret when editing elsewhere in their paragraph (composition=%s)", async composition => {
  const source = "\\`\\``literal`\\`\\` 后文";
  const m = await mount(source);
  try {
    const end = m.view.state.doc.firstChild!.nodeSize - 1;
    m.view.dispatch(m.view.state.tr.setSelection(TextSelection.create(m.view.state.doc, end)));
    if (composition) m.view.dom.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    m.view.dispatch(m.view.state.tr.insertText("新文字"));
    if (composition) {
      m.view.dom.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    expect(m.container.querySelector("pre")).toBeNull();
    expect(m.handle.captureMarkdown().markdown).toBe(source + "新文字");
    expect(m.view.state.selection.$from.parent.type.name).toBe("paragraph");
    expect(m.view.state.selection.from).toBe(end + 3);
  } finally { m.dispose(); }
});

it("only promotes the newly completed fence when an escaped fence shares its paragraph", async () => {
  const m = await mount("\\`\\``literal`\\`\\` and `new code`");
  try {
    for (const opening of [true, false]) {
      let position = 0;
      m.view.state.doc.descendants((node, pos) => {
        if (node.isText && node.text === "new code") position = opening ? pos : pos + node.nodeSize;
      });
      m.view.dispatch(m.view.state.tr.setSelection(TextSelection.create(m.view.state.doc, position)));
      m.view.someProp("handleTextInput", handler => handler(m.view, position, position, "``", () => m.view.state.tr.insertText("``")));
    }
    expect(m.container.querySelectorAll("pre")).toHaveLength(1);
    expect(m.container.querySelector("pre > code")?.textContent).toBe("new code");
    expect(m.container.querySelector("p > code")?.textContent).toBe("literal");
    expect(m.container.querySelector("p")?.textContent).toBe("``literal`` and ");
  } finally { m.dispose(); }
});

it("rescans only changed search blocks while preserving full counts and replacements", async () => {
  const m = await mount(Array.from({ length: 300 }, () => "第一处旧词，第二处旧词。").join("\n\n"));
  const find = vi.spyOn(SearchQuery.prototype, "findNext");
  try {
    flushSync(() => m.handle.search());
    enter(m.container, "查找", "旧词");
    find.mockClear();
    flushSync(() => m.view.dispatch(m.view.state.tr.insertText("前缀", 1)));
    expect(find.mock.calls.length).toBeLessThan(10);
    expect(m.container.querySelector("output")?.textContent).toContain("600");
    find.mockClear();
    flushSync(() => m.view.dispatch(m.view.state.tr.setSelection(TextSelection.create(m.view.state.doc, 2))));
    expect(find).not.toHaveBeenCalled();
    click(m.container, "展开替换");
    enter(m.container, "替换", "新词");
    click(m.container, "全部替换");
    expect(m.handle.captureMarkdown().markdown.match(/新词/g)).toHaveLength(600);
    expect(m.handle.captureMarkdown().markdown).not.toContain("旧词");
  } finally { find.mockRestore(); m.dispose(); }
});

it.each([false, true])("defers code recoloring until typing pauses while preserving code and line numbers (numbers=%s)", async numbers => {
  const m = await mount("```javascript\nconst original = 1;\n```", false, numbers);
  const highlight = vi.spyOn(highlighter, "highlight");
  vi.useFakeTimers();
  try {
    for (const source of ["let draft = 2;", "let final = 3;\nreturn final;"]) {
      m.view.dispatch(m.view.state.tr.insertText(source, 1, 1 + m.view.state.doc.firstChild!.content.size));
    }
    expect(m.container.querySelector("code")?.textContent).toBe("let final = 3;\nreturn final;");
    expect(highlight).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(150);
    expect(highlight).toHaveBeenCalledOnce();
    expect([...m.container.querySelectorAll(".hljs-keyword")].map(node => node.textContent)).toContain("let");
    if (numbers) expect([...m.container.querySelectorAll(".rich-code-line-number")].map(node => node.getAttribute("data-editor-line"))).toEqual(["1", "2"]);
    m.view.dispatch(m.view.state.tr.insertText(" ", 2));
    m.dispose();
    await vi.advanceTimersByTimeAsync(200);
    expect(highlight).toHaveBeenCalledOnce();
  } finally { highlight.mockRestore(); vi.useRealTimers(); if (m.container.isConnected) m.dispose(); }
});

it("reuses link footnotes across plain paragraph splits and refreshes numbering for new links", async () => {
  const m = await mount("普通段落\n\n[链接](https://example.com)", true);
  try {
    const notes = m.container.querySelector(".rich-link-notes")!;
    m.view.dispatch(m.view.state.tr.split(3));
    expect(m.container.querySelector(".rich-link-notes")).toBe(notes);
    m.view.dispatch(m.view.state.tr.insertText("https://example.com/new", 1));
    expect(m.container.querySelector(".rich-link-notes")).toBe(notes);
    expect([...m.container.querySelectorAll(".rich-link-citation")].map(node => node.textContent)).toEqual(["[^1]"]);
    m.handle.insert("<https://example.com/explicit>");
    expect(m.container.querySelector(".rich-link-notes")).not.toBe(notes);
    expect([...m.container.querySelectorAll(".rich-link-citation")].map(node => node.textContent)).toEqual(["[^1]", "[^2]"]);
  } finally { m.dispose(); }
});

it("checks replace after asynchronous editor updates and direct same-task reentrancy", async () => {
  for (const sameTask of [false, true]) {
    const m = await mount("old old");
    const coords = vi.spyOn(EditorView.prototype, "coordsAtPos").mockReturnValue({ left: 0, right: 0, top: 0, bottom: 0 });
    const input = (label: string, value: string) => flushSync(() => {
      const field = m.container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    try {
      flushSync(() => m.handle.search());
      input("查找", "old");
      flushSync(() => m.container.querySelector<HTMLButtonElement>('button[aria-label="展开替换"]')!.click());
      input("替换", "new");
      await Promise.resolve().then(async () => {
        m.view.dispatch(m.view.state.tr.insertText("prefix ", 1));
        if (!sameTask) await new Promise(done => setTimeout(done, 0));
        m.container.querySelector<HTMLButtonElement>('button[aria-label="全部替换"]')!.click();
      });
      expect(m.handle.captureMarkdown().markdown).toBe("prefix new new");
    } finally { coords.mockRestore(); m.dispose(); }
  }
});

it("checks switching an existing footnote draft without unmounting the editor", async () => {
  const m = await mount("甲[^a]乙[^b]\n\n[^a]: 第一条\n\n[^b]: 第二条");
  const coords = vi.spyOn(EditorView.prototype, "coordsAtPos").mockReturnValue({ left: 0, right: 0, top: 0, bottom: 0 });
  try {
    for (const label of ["a", "b"]) {
      flushSync(() => m.container.querySelector<HTMLElement>(`sup[data-label="${label}"]`)!.click());
      expect(document.querySelector<HTMLTextAreaElement>('textarea[aria-label="脚注内容"]')!.value).toBe(label === "a" ? "第一条" : "第二条");
    }
  } finally { coords.mockRestore(); m.dispose(); }
});

it("preserves search and replacement settings when reopening the same document", async () => {
  const m = await mount("Word word");
  try {
    flushSync(() => m.handle.search());
    enter(m.container, "查找", "Word");
    click(m.container, "展开替换");
    enter(m.container, "替换", "Changed");
    for (const label of ["区分大小写", "全词匹配", "正则表达式"]) click(m.container, label);
    click(m.container, "关闭查找");
    flushSync(() => m.handle.search());
    expect(m.container.querySelector<HTMLInputElement>('input[aria-label="查找"]')!.value).toBe("Word");
    expect(m.container.querySelector<HTMLInputElement>('input[aria-label="替换"]')!.value).toBe("Changed");
    for (const label of ["区分大小写", "全词匹配", "正则表达式"]) {
      expect(m.container.querySelector(`[aria-label="${label}"]`)!.getAttribute("aria-pressed")).toBe("true");
    }
    click(m.container, "全部替换");
    expect(m.handle.captureMarkdown().markdown).toBe("Changed word");
  } finally { m.dispose(); }
  const another = await mount("另一个文稿");
  try {
    flushSync(() => another.handle.search());
    expect(another.container.querySelector<HTMLInputElement>('input[aria-label="查找"]')!.value).toBe("");
  } finally { another.dispose(); }
});

it("keeps cached regex replacement groups aligned when an earlier block changes length", async () => {
  const m = await mount("first\n\nsecond 12-34");
  try {
    flushSync(() => m.handle.search());
    enter(m.container, "查找", "(\\d+)-(\\d+)");
    click(m.container, "正则表达式");
    click(m.container, "展开替换");
    enter(m.container, "替换", "$2/$1");
    flushSync(() => m.view.dispatch(m.view.state.tr.insertText("long prefix ", 1)));
    click(m.container, "全部替换");
    expect(m.handle.captureMarkdown().markdown).toBe("long prefix first\n\nsecond 34/12");
  } finally { m.dispose(); }
});

it.each([["heading4", 4], ["heading5", 5], ["heading6", 6]] as const)("applies %s through commands with undo and redo", async (command, level) => {
  const m = await mount("标题");
  try {
    m.handle.command(command);
    expect(m.container.querySelector(`h${level}`)).not.toBeNull();
    expect(m.view.state.doc.firstChild!.textContent).toBe("标题");
    expect(m.handle.captureMarkdown().markdown).toBe("#".repeat(level) + " 标题");
    m.handle.command("undo");
    expect(m.handle.captureMarkdown().markdown).toBe("标题");
    m.handle.command("redo");
    expect(m.container.querySelector(`h${level}`)).not.toBeNull();
    expect(m.view.state.doc.firstChild!.textContent).toBe("标题");
  } finally { m.dispose(); }
});

it.each([5, 6])("inserts heading %s through the filtered slash menu", async level => {
  const m = await mount("");
  try {
    m.handle.insert(`/h${level}`);
    const menu = m.container.querySelector<HTMLElement>(".rich-slash-menu")!;
    await vi.waitFor(() => expect(menu.hidden).toBe(false));
    expect(menu.querySelector("button")?.textContent).toContain(`标题 ${level}`);
    m.container.querySelector(".ProseMirror")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    m.handle.insert("深层标题");
    expect(m.handle.captureMarkdown().markdown).toBe("#".repeat(level) + " 深层标题");
  } finally { m.dispose(); }
});

it.each([false, true])("retains invalid formula drafts on blur and saves corrected source (block=%s)", async block => {
  const original = block ? "$$\nx^2\n$$" : "$x^2$";
  const m = await mount(original);
  try {
    m.container.querySelector<HTMLButtonElement>(".rich-formula-trigger")!.focus();
    const field = m.container.querySelector<HTMLInputElement | HTMLTextAreaElement>(".rich-formula-source")!;
    field.value = "未完成的公式";
    field.blur();
    expect(field.hidden).toBe(false);
    expect(field.value).toBe("未完成的公式");
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(m.container.querySelector<HTMLElement>(".rich-formula-error")!.hidden).toBe(false);
    expect(m.handle.captureMarkdown().markdown).toBe(original);
    field.focus();
    field.value = block ? "$$\nx^3\n$$" : "$x^3$";
    field.dispatchEvent(new Event("input", { bubbles: true }));
    field.blur();
    expect(m.handle.captureMarkdown().markdown).toBe(original.replace("x^2", "x^3"));
  } finally { m.dispose(); }
});

it.each(["", "![", "未完成的图片"])("allows replacing image Markdown with %j, undoing, and cancelling", async replacement => {
  const original = "![图片](asset://original)";
  const m = await mount(original);
  try {
    const button = () => m.container.querySelector<HTMLButtonElement>(".rich-image-source-toggle")!;
    const field = () => m.container.querySelector<HTMLTextAreaElement>(".rich-image-source-editor textarea")!;
    button().click();
    field().value = replacement;
    field().blur();
    expect(m.container.querySelector(".rich-image")).toBeNull();
    expect(m.container.querySelector('[role="alert"]')).toBeNull();
    expect(m.view.state.doc.textContent).toBe(replacement);
    expect(m.handle.captureMarkdown().markdown).not.toContain("asset://original");
    m.handle.command("undo");
    expect(m.handle.captureMarkdown().markdown).toBe(original);
    button().click();
    field().value = "取消的修改";
    field().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(field().parentElement!.hidden).toBe(true);
    expect(m.handle.captureMarkdown().markdown).toBe(original);
    button().click();
    field().value = "![新图](asset://corrected)";
    field().dispatchEvent(new Event("input", { bubbles: true }));
    field().blur();
    expect(m.handle.captureMarkdown().markdown).toBe("![新图](asset://corrected)");
  } finally { m.dispose(); }
});
