import { isHistoryTransaction } from "@milkdown/kit/prose/history";
import { Fragment, type Node as ProseNode } from "@milkdown/kit/prose/model";
import { TextSelection, type EditorState, type Transaction } from "@milkdown/kit/prose/state";
import { Mapping, ReplaceStep } from "@milkdown/kit/prose/transform";
import type { EditorView } from "@milkdown/kit/prose/view";
import { singleLineCodeFence } from "../markdown-core";

const classified = new WeakMap<Transaction, number[] | null>();

type InlineSyntax = {
  type: string;
  value?: string;
  url?: string;
  alt?: string | null;
  title?: string | null;
  children?: InlineSyntax[];
  position?: { start: { offset?: number }; end: { offset?: number } };
};

function imageNode(state: EditorState, image: InlineSyntax) {
  return state.schema.nodes.image.create({ src: image.url!, alt: image.alt ?? "", title: image.title ?? "" });
}

function repairImageOpeningBracket(step: ReplaceStep, transaction: Transaction, state: EditorState, parse: (source: string) => InlineSyntax) {
  if (step.slice.content.firstChild!.marks.some(mark => mark.type.spec.code || mark.type.name === "link")) return null;
  const point = transaction.before.resolve(step.from);
  if (!point.textOffset || point.parent.type.spec.code) return null;
  const node = point.parent.child(point.index());
  if (!node.isText || node.marks.some(mark => mark.type.spec.code || mark.type.name === "link")) return null;
  const start = point.textOffset - 1;
  if (node.text![start] !== "!") return null;
  const source = "![" + node.text!.slice(point.textOffset);
  const image = parse(source).children?.[0]?.children?.[0];
  if (image?.type !== "image" || image.position?.start.offset !== 0) return null;
  const from = step.from - 1;
  return state.tr.replaceWith(from, from + image.position.end.offset!, imageNode(state, image));
}

function completeInlineCode(step: ReplaceStep, state: EditorState, paste: boolean, parse: (source: string) => InlineSyntax) {
  const point = state.doc.resolve(step.from);
  const node = point.parent.maybeChild(point.index());
  if (point.parent.type.spec.code || !node?.isText || node.marks.some(mark => mark.type.spec.code)) return null;
  const text = node.text!;
  const start = point.textOffset, end = start + step.slice.size;
  if (!text.includes("`") || (paste && start === 0 && end === text.length)) return null;
  const offset = step.from - start;
  const tr = state.tr;
  const visit = (syntax: InlineSyntax) => {
    if (syntax.type !== "inlineCode") {
      syntax.children?.forEach(visit);
      return;
    }
    const from = syntax.position!.start.offset!, to = syntax.position!.end.offset!;
    if (!syntax.value?.trim() || text.startsWith("``", from)) return;
    const opening = start <= from && from < end;
    const closing = start < to && to <= end;
    // Markdown paste has already parsed complete spans, including escaped examples.
    if (paste ? opening === closing && !(start === from + 1 && end === to - 1) : !opening && !closing) return;
    const pos = tr.mapping.map(offset + from);
    tr.delete(pos + to - from - 1, pos + to - from).delete(pos, pos + 1)
      .addMark(pos, pos + to - from - 2, state.schema.marks.inlineCode.create());
  };
  visit(parse(text));
  return tr.docChanged ? tr : null;
}

export function completeInlineMarkdown(transaction: Transaction, state: EditorState, parse: (source: string) => InlineSyntax) {
  const [step] = transaction.steps;
  const event = transaction.getMeta("uiEvent");
  const paste = event === "paste" && !transaction.getMeta("plainText");
  if (transaction.steps.length !== 1 || !(step instanceof ReplaceStep)
    || step.slice.openStart || step.slice.openEnd || step.slice.content.childCount !== 1
    || (!paste && event) || isHistoryTransaction(transaction)) return null;
  const inserted = step.slice.content.firstChild?.text;
  if (inserted && (paste || inserted.includes("`"))) {
    const code = completeInlineCode(step, state, paste, parse);
    if (code) return code;
  }
  if (!paste && step.from !== step.to) return null;
  if (!paste && inserted === "[") return repairImageOpeningBracket(step, transaction, state, parse);
  if (!inserted || (!paste && !inserted.endsWith(")"))) return null;
  const point = paste ? state.doc.resolve(step.from + inserted.length) : state.selection.$from;
  if (!point.parent.isTextblock || point.parent.type.spec.code || (!paste && !state.selection.empty)) return null;
  // A paste may fill either field of an existing [](), with the closing delimiter after the caret.
  const limit = paste ? point.parent.content.size : point.parentOffset;
  if (paste && (point.parentOffset === limit || point.parentOffset === inserted.length)) return null;
  let source = "";
  point.parent.forEach((node, offset) => {
    if (offset >= limit) return;
    const text = node.isText ? node.text!.slice(0, limit - offset)
      : "\ufffc".repeat(Math.min(node.nodeSize, limit - offset));
    source += node.marks.some(mark => mark.type.spec.code) ? "\ufffc".repeat(text.length) : text;
  });
  const allowLink = paste || (inserted === ")" && transaction.getMeta("composition") == null);
  if (!source.includes("](") || (!allowLink && !source.includes("!["))) return null;
  let link: InlineSyntax | undefined;
  const visit = (node: InlineSyntax) => {
    const start = node.position?.start.offset, end = node.position?.end.offset;
    const matches = paste
      ? start !== undefined && end !== undefined && start < point.parentOffset - inserted.length && end > point.parentOffset
      : end === source.length;
    if (matches && ((!paste && node.type === "image")
      || (allowLink && node.type === "link" && source[start!] === "["))) link = node;
    else if (node.type !== "link") node.children?.forEach(visit);
  };
  visit(parse(source));
  if (!link) return null;
  const start = link.position!.start.offset!;
  const end = link.position!.end.offset!;
  // An unfinished code span is still being typed; do not consume its contents.
  let backticks = 0;
  for (const match of source.slice(0, start).matchAll(/(\\*)(`+)/g)) {
    if (backticks === match[2].length) backticks = 0;
    else if (!backticks && match[1].length % 2 === 0) backticks = match[2].length;
  }
  if (backticks) return null;
  const image = link.type === "image";
  const labelEnd = link.children?.at(-1)?.position?.end.offset ?? start;
  if (!image && (!link.url || labelEnd <= start + 1 || source.slice(labelEnd, labelEnd + 2) !== "](")) return null;
  let textOnly = true, literalSyntax = true;
  point.parent.nodesBetween(start, end, (node, offset) => {
    textOnly &&= node.isText && !node.marks.some(mark => mark.type.name === "link");
    if (offset < start + 1 || offset + node.nodeSize > labelEnd) {
      literalSyntax &&= !node.marks.some(mark => mark.type.spec.code);
    }
  });
  if (!textOnly || !literalSyntax) return null;
  const from = point.start() + start;
  if (image) return state.tr.replaceWith(from, point.pos, imageNode(state, link));
  const size = labelEnd - start - 1;
  const mark = state.schema.marks.link.create({ href: link.url!, title: link.title ?? null });
  // Keep the label's existing marks: typing ** may have already made it bold.
  const tr = state.tr.delete(point.start() + labelEnd, point.start() + end).delete(from, from + 1)
    .addMark(from, from + size, mark);
  if (paste && (!state.selection.empty || state.selection.from !== point.pos)) return tr;
  return tr.setSelection(TextSelection.create(tr.doc, from + size))
    .setStoredMarks(state.storedMarks ?? point.marks());
}

export function insertCodeFence(view: EditorView, from: number, to: number, text: string) {
  if (from !== to || !/^`+$/.test(text) || view.composing) return false;
  const { state } = view;
  const point = state.doc.resolve(from);
  const block = point.parent;
  if (block.type.name !== "paragraph") return false;
  // Keep the cursor at the end of a partially closed fence even before selectionchange.
  let adjacent = point.depth === 1 && point.parentOffset === block.content.size && block.childCount === 1
    && block.firstChild!.isText && !block.firstChild!.marks.length && /^```[^`\r\n]+`{0,2}$/.test(block.firstChild!.text!);
  block.forEach((node, offset, index) => {
    if (!node.isText || node.text!.includes("`") || !node.marks.some(mark => mark.type.name === "inlineCode")) return;
    const leading = block.maybeChild(index - 1)?.text?.match(/`+$/)?.[0].length ?? 0;
    const trailing = block.maybeChild(index + 1)?.text?.match(/^`+/)?.[0].length ?? 0;
    const cursor = point.parentOffset;
    const opening = cursor >= offset - leading && cursor <= offset;
    if (opening || (cursor >= offset + node.nodeSize && cursor <= offset + node.nodeSize + trailing)) {
      adjacent = true;
    }
  });
  if (!adjacent) return false;
  // Do not extend the inline code mark over added fence characters.
  const tr = state.tr.replaceWith(from, to, state.schema.text(text));
  view.dispatch(tr.setSelection(TextSelection.create(tr.doc, from + text.length)).scrollIntoView());
  return true;
}

export function promoteCodeFence(state: EditorState, transactions: readonly Transaction[]) {
  const mapping = new Mapping(transactions.flatMap(transaction => transaction.mapping.maps));
  const ranges: { from: number; to: number }[] = [];
  let mapIndex = 0;
  for (const transaction of transactions) {
    transaction.steps.forEach((step, index) => {
      const after = transaction.docs[index + 1] ?? transaction.doc;
      step.getMap().forEach((_from, _to, from, to) => {
        if (from === to || !after.textBetween(from, to).includes("`")) return;
        ranges.push({ from: mapping.slice(mapIndex + 1).map(from, 1), to: mapping.slice(mapIndex + 1).map(to, -1) });
      });
      mapIndex++;
    });
  }
  if (!ranges.length) return null;
  const point = state.selection.$from;
  const block = point.parent;
  function promote(code: string, offset: number, ticks: number) {
    const start = point.start() + offset - ticks;
    const end = point.start() + offset + code.length + ticks;
    if (!ranges.some(({ from, to }) => from < to && (from < start + ticks && to > start || from < end && to > end - ticks))) return null;
    const before = block.content.cut(0, offset - ticks);
    const after = block.content.cut(offset + code.length + ticks);
    const content = Fragment.fromArray([
      ...(before.size ? [block.copy(before)] : []),
      state.schema.nodes.code_block.create(null, state.schema.text(code)),
      ...(after.size ? [block.copy(after)] : []),
    ]);
    if (!point.node(-1).canReplace(point.index(-1), point.index(-1) + 1, content)) return null;
    const tr = state.tr.replaceWith(point.before(), point.after(), content);
    const caret = point.before() + (before.size ? before.size + 2 : 0) + 1 + code.length;
    return tr.setSelection(TextSelection.create(tr.doc, caret)).scrollIntoView();
  }
  if (point.depth === 1 && (block.type.name === "paragraph" || block.type.name === "markdown_source")
    && block.childCount === 1 && block.firstChild!.isText && !block.firstChild!.marks.length
    && !transactions.some(tr => tr.getMeta("uiEvent") === "paste")) {
    const match = singleLineCodeFence.exec(block.firstChild!.text!);
    if (match) return promote(match[1], 3, 3);
  }
  if (block.type.name !== "paragraph") return null;
  let result: Transaction | null = null;
  block.forEach((node, offset, index) => {
    if (result || !node.isText || node.text!.includes("`") || !node.marks.some(mark => mark.type.name === "inlineCode")) return;
    const leading = block.maybeChild(index - 1)?.text?.match(/`+$/)?.[0].length ?? 0;
    const trailing = block.maybeChild(index + 1)?.text?.match(/^`+/)?.[0].length ?? 0;
    if (leading === 2 && trailing === 2) result = promote(node.text!, offset, 2);
  });
  return result;
}

// Inline replacements keep the same top-level block indices and node types.
export function inlineChangedBlocks(transaction: Transaction): number[] | null {
  const cached = classified.get(transaction);
  if (cached !== undefined) return cached;
  const indices = new Set<number>();
  const inline = transaction.steps.every((step, index) => {
    if (!(step instanceof ReplaceStep) || step.slice.openStart || step.slice.openEnd) return false;
    let inlineContent = true;
    step.slice.content.forEach(node => { inlineContent &&= node.isInline; });
    if (!inlineContent) return false;
    const before = transaction.docs[index];
    const from = before.resolve(step.from), to = before.resolve(step.to);
    if (!from.parent.isTextblock || !from.sameParent(to)) return false;
    indices.add(from.index(0));
    return true;
  });
  const result = inline ? [...indices] : null;
  classified.set(transaction, result);
  return result;
}

// Input rules run when the closing delimiter is typed. A whitespace edit can
// also turn existing literal delimiters into valid Markdown.
export function repairInlineStrong(transaction: Transaction, state: EditorState, parse: (source: string) => ProseNode) {
  const [step] = transaction.steps;
  if (transaction.steps.length !== 1 || !(step instanceof ReplaceStep)
    || transaction.getMeta("uiEvent") || transaction.getMeta("composition") != null || isHistoryTransaction(transaction)) return null;
  const $from = transaction.before.resolve(step.from);
  if (!$from.textOffset || $from.parent.type.spec.code) return null;
  const { parent } = $from;
  const index = $from.index();
  const node = parent.child(index);
  if (!node.isText || node.marks.some(mark => mark.type.spec.code || mark.type.name === "link")) return null;
  const text = node.text!;
  const start = $from.textOffset;
  const end = start + step.to - step.from;
  if (end > text.length || (!text.includes("**") && !text.includes("__"))) return null;
  const inserted = step.slice.content.firstChild;
  if (step.slice.size && (step.slice.openStart || step.slice.openEnd
    || step.slice.content.childCount !== 1 || !inserted?.isText)) return null;
  const replacement = inserted?.text ?? "";

  for (const match of text.matchAll(/(?<![\\*_])(\*\*|__)(?![*_])([^\r\n]+?)\1(?![*_])/g)) {
    const [source, delimiter, body] = match;
    const inner = match.index + delimiter.length;
    const close = match.index + source.length - delimiter.length;
    const trimsBody = start >= inner && end <= close && body !== body.trim();
    const separatesClosing = start === close + delimiter.length && /^\s/.test(replacement);
    if (!trimsBody && !separatesClosing) continue;
    const repaired = trimsBody ? text.slice(inner, start) + replacement + text.slice(end, close) : body;
    if (!repaired || repaired !== repaired.trim()) continue;
    const before = text.charAt(match.index - 1) || parent.maybeChild(index - 1)?.text?.slice(-1) || "";
    const oldAfter = text.charAt(close + delimiter.length) || parent.maybeChild(index + 1)?.text?.charAt(0) || "";
    const prefix = "x " + before;
    if (separatesClosing) {
      const original = parse(prefix + delimiter + body + delimiter + oldAfter + " x").firstChild;
      const content = original?.childCount === 3 ? original.child(1) : null;
      if (content?.text === body && content.marks.some(mark => mark.type.name === "strong")) continue;
    }
    const after = separatesClosing ? replacement.charAt(0) : oldAfter;
    const suffix = after + " x";
    const paragraph = parse(prefix + delimiter + repaired + delimiter + suffix).firstChild;
    const content = paragraph?.childCount === 3 ? paragraph.child(1) : null;
    const strong = content?.marks.find(mark => mark.type.name === "strong");
    if (content?.text !== repaired || !strong) continue;
    const from = step.from - start + match.index;
    const to = from + repaired.length + 2 * delimiter.length;
    return state.tr.delete(to - delimiter.length, to).delete(from, from + delimiter.length)
      .addMark(from, from + repaired.length, strong);
  }
  return null;
}
