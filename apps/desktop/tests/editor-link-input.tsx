import { useState } from "react";
import { createRoot } from "react-dom/client";
import { Theme } from "@radix-ui/themes";
import "@radix-ui/themes/styles.css";
import "../src/styles/tokens.css";
import { MarkdownEditor, type MarkdownEditorHandle } from "../../../packages/editor-react";

let handle: MarkdownEditorHandle | null = null;
declare global {
  interface Window {
    editorLinkInput: {
      markdown(): string | null;
      reload(): void;
      paste(source: string): void;
    };
  }
}

function Fixture() {
  const [document, setDocument] = useState({ id: 0, value: "" });
  window.editorLinkInput = {
    markdown: () => handle?.captureMarkdown().markdown ?? null,
    reload: () => setDocument(current => ({ id: current.id + 1, value: handle!.captureMarkdown().markdown })),
    paste: source => handle!.clipboard("paste", {
      read: async () => source, async write() {}, onError: error => { throw error; },
    }),
  };
  return <Theme><MarkdownEditor key={document.id} entryId={`links-${document.id}`} value={document.value}
    ref={value => { handle = value; }} readOnly={false} convertLinks={false} onDocumentChanged={() => {}} onBlur={() => {}} /></Theme>;
}

createRoot(document.getElementById("root")!).render(<Fixture />);
