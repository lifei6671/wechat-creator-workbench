import { TextSelection, type Command } from "@milkdown/kit/prose/state";
import type { NodeView } from "@milkdown/kit/prose/view";
import { $nodeSchema } from "@milkdown/kit/utils";
import { tocMarker, tocRows } from "../markdown-core/toc";
import type { editorOutline, OutlineItem } from "./outline";

export const tableOfContents = $nodeSchema("table_of_contents", () => ({
  group: "block",
  atom: true,
  toDOM: () => ["div", { "data-type": "toc" }, tocMarker],
  parseDOM: [{ tag: 'div[data-type="toc"]' }],
  parseMarkdown: {
    match: node => node.type === "tableOfContents",
    runner: (state, _node, type) => { state.addNode(type); },
  },
  toMarkdown: {
    match: node => node.type.name === "table_of_contents",
    runner: state => { state.addNode("html", undefined, tocMarker); },
  },
}));

// Wait for Enter so [TOC](url) can still be typed as a link.
export const insertToc: Command = (state, dispatch, view) => {
  if (!view?.editable || view.composing || !(state.selection instanceof TextSelection)) return false;
  const cursor = state.selection.$cursor;
  if (!cursor || cursor.depth !== 1 || cursor.parent.type.name !== "paragraph") return false;
  const block = cursor.parent;
  if (cursor.parentOffset !== block.content.size || block.childCount !== 1 || block.firstChild!.marks.length
    || block.firstChild!.text?.trim() !== tocMarker) return false;
  if (dispatch) {
    const from = cursor.before();
    const tr = state.tr.replaceWith(from, cursor.after(), [state.schema.nodes.table_of_contents.create(), block.type.create()]);
    dispatch(tr.setSelection(TextSelection.create(tr.doc, from + 2)).scrollIntoView());
  }
  return true;
};

type Outline = ReturnType<typeof editorOutline>["actions"];

export function tocView(outline: () => Outline | undefined, listeners: Set<() => void>): NodeView {
  const dom = document.createElement("div");
  dom.className = "rich-toc";
  let rows: ReturnType<typeof tocRows<OutlineItem>> = [];
  function update() {
    const actions = outline();
    if (!actions) return;
    const previous = rows;
    rows = tocRows(actions.getOutline());
    if (!rows.length) {
      if (dom.textContent !== tocMarker) dom.textContent = tocMarker;
      return;
    }
    // Body edits move heading positions without changing any visible labels.
    if (rows.length === previous.length && rows.every((row, i) => row.label === previous[i].label)) return;
    const title = document.createElement("div");
    title.className = "rich-toc-title";
    title.textContent = "目录";
    dom.replaceChildren(title, ...rows.map(({ label }, index) => {
      const link = document.createElement("a");
      link.href = "#toc-" + (index + 1);
      link.textContent = label;
      link.onmousedown = event => event.preventDefault();
      link.onclick = event => {
        event.preventDefault();
        actions.scrollToHeading(rows[index].item);
      };
      return link;
    }));
  }
  listeners.add(update);
  update();
  return {
    dom,
    stopEvent: event => event.target instanceof HTMLAnchorElement,
    ignoreMutation: () => true,
    destroy() { listeners.delete(update); },
  };
}
