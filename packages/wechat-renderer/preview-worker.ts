import { highlightCode, inlineStyles, type CodeBlock } from "./format";

type Task = { html: string; css: string } | { blocks: CodeBlock[] };

self.onmessage = async ({ data }: MessageEvent<Task>) => {
  try {
    const result = "blocks" in data ? await highlightCode(data.blocks) : inlineStyles(data.html, data.css);
    self.postMessage({ result });
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : String(error) });
  }
};
