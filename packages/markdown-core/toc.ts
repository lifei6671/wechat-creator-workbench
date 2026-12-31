import type MarkdownIt from "markdown-it";

export const tocMarker = "[TOC]";

export function tocRows<T extends { title: string; children: readonly T[] }>(items: readonly T[]) {
  const rows: { item: T; label: string }[] = [];
  function visit(items: readonly T[], prefix: string, indent: string) {
    items.forEach((item, index) => {
      const number = prefix + (index + 1);
      rows.push({ item, label: indent + number + "　" + (item.title || "空标题") });
      visit(item.children, number + ".", indent + "　");
    });
  }
  visit(items, "", "");
  return rows;
}

type Heading = { level: number; scope: number; title: string; children: Heading[] };

export function renderToc(parser: MarkdownIt) {
  parser.core.ruler.push("workbench_toc", state => {
    if (!state.src.includes(tocMarker)) return;
    const { tokens } = state;
    const markers: number[] = [];
    tokens.forEach((token, index) => {
      if (token.type !== "paragraph_open" || token.level !== 0) return;
      const inline = tokens[index + 1];
      if (inline.content === tocMarker && inline.children?.[0]?.type === "text") markers.push(index);
    });
    if (!markers.length) return;

    const roots: Heading[] = [], open: Heading[] = [];
    let count = 0;
    for (const [index, token] of tokens.entries()) {
      if (token.type === "footnote_block_open") break;
      // A heading inside a quote or list belongs to that container only.
      if (token.nesting === -1) {
        while (open.length && open.at(-1)!.scope > token.level) open.pop();
      }
      if (token.type !== "heading_open") continue;
      const level = Number(token.tag[1]);
      while (open.length && open.at(-1)!.scope === token.level && open.at(-1)!.level >= level) open.pop();
      const title = tokens[index + 1].children!.map(child => {
        if (child.type === "softbreak" || child.type === "hardbreak") return " ";
        return ["text", "code_inline", "image", "math_inline", "math_inline_double"].includes(child.type) ? child.content : "";
      }).join("").trim();
      const heading: Heading = { level, scope: token.level, title, children: [] };
      (open.at(-1)?.children ?? roots).push(heading);
      open.push(heading);
      token.attrSet("id", "toc-" + ++count);
    }
    const rows = tocRows(roots).map(({ label }, index) =>
      `<section><a href="#toc-${index + 1}">${parser.utils.escapeHtml(label)}</a></section>`);
    const html = rows.length
      ? `<section class="workbench-toc"><section class="workbench-toc-title">目录</section>\n${rows.join("\n")}</section>\n`
      : "";
    for (const index of markers.reverse()) {
      const toc = new state.Token("html_block", "", 0);
      toc.content = html;
      tokens.splice(index, 3, toc);
    }
  });
}
