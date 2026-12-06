// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import type { AnalyticsImportFilter, AnalyticsPublishedArticle } from "../../../../../packages/shared-types";
import { analytics } from "./api";
import { usePublishedArticles } from "./use-published-articles";

afterEach(() => vi.restoreAllMocks());

it("loads a new account while an old request is held and keeps the new account's refreshes coalesced", async () => {
  const completions: ((rows: AnalyticsPublishedArticle[]) => void)[] = [];
  const requests = vi.spyOn(analytics, "publishedArticles").mockImplementation(() => new Promise(resolve => completions.push(resolve)));
  const container = document.createElement("div");
  const root = createRoot(container);
  let current!: ReturnType<typeof usePublishedArticles>;
  function List({ account, revision }: { account: string; revision: number }) {
    current = usePublishedArticles(account, revision);
    return null;
  }
  const row = (id: string): AnalyticsPublishedArticle => ({ entryId: id, title: id, publishedOn: null,
    publicationId: null, hasReport: false, importedWindows: [], preview: { summary: "", image: null, tags: [] } });
  try {
    flushSync(() => root.render(<List account="old" revision={0} />));
    await vi.waitFor(() => expect(requests).toHaveBeenCalledTimes(1));
    flushSync(() => root.render(<List account="new" revision={0} />));
    await vi.waitFor(() => expect(requests).toHaveBeenCalledTimes(2));
    expect(requests.mock.calls[1]).toEqual(["new", 0, undefined]);
    flushSync(() => root.render(<List account="old" revision={1} />));
    expect(requests).toHaveBeenCalledTimes(2);
    flushSync(() => root.render(<List account="new" revision={0} />));
    expect(requests).toHaveBeenCalledTimes(2);
    completions[0]([row("stale")]);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(current.data).toBeUndefined();
    flushSync(() => root.render(<List account="new" revision={1} />));
    expect(requests).toHaveBeenCalledTimes(2);
    completions[1]([row("superseded")]);
    await vi.waitFor(() => expect(requests).toHaveBeenCalledTimes(3));
    expect(requests.mock.calls[2]).toEqual(["new", 0, undefined]);
    completions[2]([row("latest")]);
    await vi.waitFor(() => expect(current.data?.map(item => item.entryId)).toEqual(["latest"]));
  } finally {
    flushSync(() => root.unmount());
    container.remove();
  }
});

it("coalesces refreshes while a native page is in flight and only commits the latest result", async () => {
  const completions: ((rows: AnalyticsPublishedArticle[]) => void)[] = [];
  const requests = vi.spyOn(analytics, "publishedArticles").mockImplementation(() =>
    new Promise(resolve => completions.push(resolve)));
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  let current!: ReturnType<typeof usePublishedArticles>;
  function List({ revision }: { revision: number }) {
    current = usePublishedArticles("account", revision);
    return null;
  }
  const row = (id: string): AnalyticsPublishedArticle => ({
    entryId: id, title: id, publishedOn: null, publicationId: null, hasReport: false, importedWindows: [],
    preview: { summary: "", image: null, tags: [] },
  });
  try {
    flushSync(() => root.render(<List revision={0} />));
    await vi.waitFor(() => expect(requests).toHaveBeenCalledTimes(1));
    for (const revision of [1, 2, 3]) flushSync(() => root.render(<List revision={revision} />));
    expect(requests).toHaveBeenCalledTimes(1);
    completions[0]([row("old")]);
    await vi.waitFor(() => expect(requests).toHaveBeenCalledTimes(2));
    expect(current.data).toBeUndefined();
    completions[1]([row("latest")]);
    await vi.waitFor(() => expect(current.data?.map(item => item.entryId)).toEqual(["latest"]));
    expect(requests.mock.calls).toEqual([["account", 0, undefined], ["account", 0, undefined]]);
    expect(current.pending).toBe(false);
  } finally {
    flushSync(() => root.unmount());
    container.remove();
  }
});

it("resets the offset on filter changes and ignores an old automatic page", async () => {
  const completions: ((rows: AnalyticsPublishedArticle[]) => void)[] = [];
  const requests = vi.spyOn(analytics, "publishedArticles").mockImplementation(() => new Promise(resolve => completions.push(resolve)));
  const container = document.createElement("div");
  const root = createRoot(container);
  let current!: ReturnType<typeof usePublishedArticles>;
  function List({ filter }: { filter?: AnalyticsImportFilter }) {
    current = usePublishedArticles("account", 0, filter);
    return null;
  }
  const row = (id: string): AnalyticsPublishedArticle => ({ entryId: id, title: id, publishedOn: null,
    publicationId: null, hasReport: false, importedWindows: [], preview: { summary: "", image: null, tags: [] } });
  try {
    flushSync(() => root.render(<List />));
    await vi.waitFor(() => expect(requests).toHaveBeenCalledTimes(1));
    completions[0](Array.from({ length: 50 }, (_, index) => row(`all-${index}`)));
    await vi.waitFor(() => expect(current.data).toHaveLength(50));
    current.more();
    await vi.waitFor(() => expect(requests).toHaveBeenCalledTimes(2));
    flushSync(() => root.render(<List filter={{ window: 7, imported: true }} />));
    expect(current.data).toBeUndefined();
    expect(current.pending).toBe(true);
    completions[1]([row("stale")]);
    await vi.waitFor(() => expect(requests).toHaveBeenCalledTimes(3));
    expect(requests.mock.calls[2]).toEqual(["account", 0, { window: 7, imported: true }]);
    completions[2]([row("filtered")]);
    await vi.waitFor(() => expect(current.data?.map(item => item.entryId)).toEqual(["filtered"]));
    expect(current.nextOffset).toBeNull();
    flushSync(() => root.render(<List />));
    await vi.waitFor(() => expect(requests).toHaveBeenCalledTimes(4));
    expect(requests.mock.calls[3]).toEqual(["account", 0, undefined]);
    completions[3]([row("reset")]);
    await vi.waitFor(() => expect(current.data?.map(item => item.entryId)).toEqual(["reset"]));
  } finally {
    flushSync(() => root.unmount());
    container.remove();
  }
});
