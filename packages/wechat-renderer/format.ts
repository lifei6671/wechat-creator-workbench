import juice from "juice";

export type CodeBlock = { language: string; text: string };

export function inlineStyles(html: string, css: string) {
  return juice.inlineContent(html, css, { removeStyleTags: true, preserveImportant: true });
}

export async function highlightCode(blocks: CodeBlock[]) {
  const { default: highlighter } = await import("highlight.js/lib/common");
  return blocks.map(({ language, text }) => language && highlighter.getLanguage(language)
    ? highlighter.highlight(text, { language, ignoreIllegals: true }).value
    : null);
}
