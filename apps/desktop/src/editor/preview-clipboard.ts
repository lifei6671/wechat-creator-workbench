import { prepareWechatClipboardLinks } from "../../../../packages/wechat-renderer";

type Preview = { article: HTMLElement; lightStyles: WeakMap<HTMLElement, string> };
const previews = new Map<ShadowRoot, Preview>();

export function registerPreviewClipboard(root: ShadowRoot, article: HTMLElement, lightStyles: Preview["lightStyles"]) {
  previews.set(root, { article, lightStyles });
  return () => previews.delete(root);
}

// Record the first included or first excluded child at each level. Checking
// intersectsNode for every sibling is expensive even for a one-word selection.
function boundary(article: HTMLElement, node: Node, offset: number, end: boolean) {
  const children = new Map<Node, Node | null>();
  if (node instanceof Element) children.set(node, node.childNodes.item(offset));
  while (node !== article) {
    const parent = node.parentNode!;
    children.set(parent, end ? node.nextSibling : node);
    node = parent;
  }
  return children;
}

export function previewSelection(selection: Selection) {
  if (!previews.size) return;
  // WebKit may expose a collapsed range at the shadow host to document.getSelection().
  const bounds = selection.getComposedRanges?.({ shadowRoots: [...previews.keys()] })[0]
    ?? (selection.rangeCount ? selection.getRangeAt(0) : null);
  if (!bounds || bounds.collapsed) return;
  const preview = previews.get(bounds.startContainer.getRootNode() as ShadowRoot);
  if (!preview || !preview.article.contains(bounds.startContainer) || !preview.article.contains(bounds.endContainer)) return;
  const { startContainer, startOffset, endContainer, endOffset } = bounds;
  const { article, lightStyles } = preview;
  const starts = boundary(article, startContainer, startOffset, false);
  const ends = boundary(article, endContainer, endOffset, true);
  const result = document.createElement("div");

  function appendChildren(node: HTMLElement, parent: HTMLElement) {
    const first = starts.get(node);
    const stop = ends.get(node);
    for (let child = first === undefined ? node.firstChild : first; child && child !== stop; child = child.nextSibling) {
      append(child, parent);
    }
  }

  // Keep the renderer's ancestors even when both endpoints are in the same text node.
  function append(node: Node, parent: HTMLElement) {
    if (node instanceof Text) {
      const text = node.data.slice(node === startContainer ? startOffset : 0, node === endContainer ? endOffset : node.length);
      if (text) parent.append(text);
      return;
    }
    if (!(node instanceof HTMLElement)) return;
    if ((node.parentElement === article && node.tagName === "DIV") || node.classList.contains("preview-table-scroll")) {
      appendChildren(node, parent);
      return;
    }
    const clone = node.cloneNode(false) as HTMLElement;
    appendChildren(node, clone);
    if (!clone.hasChildNodes() && node.hasChildNodes()) return;
    const style = lightStyles.get(node);
    if (style !== undefined) clone.setAttribute("style", style);
    if (clone instanceof HTMLOListElement) {
      const first = starts.get(node);
      if (first instanceof HTMLLIElement && first !== node.firstElementChild) {
        clone.start += Array.prototype.indexOf.call(node.children, first);
      }
    }
    if (node instanceof HTMLTableElement) clone.style.margin = node.parentElement!.style.margin;
    if (node.dataset.previewHref !== undefined) {
      clone.setAttribute("href", node.dataset.previewHref);
      delete clone.dataset.previewHref;
    }
    clone.removeAttribute("class");
    clone.removeAttribute("data-line");
    parent.append(clone);
  }
  appendChildren(article, result);
  prepareWechatClipboardLinks(result);
  return result;
}
