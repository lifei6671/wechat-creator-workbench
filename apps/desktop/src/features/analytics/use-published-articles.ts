import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from "react";
import type { AnalyticsImportFilter, AnalyticsPublishedArticle } from "../../../../../packages/shared-types";
import { errorMessage } from "../../desktop";
import { analytics } from "./api";

const pageSize = 50;
type Page = { scope: string; items: AnalyticsPublishedArticle[]; nextOffset: number | null };

export function usePublishedArticles(accountId: string, revision: number, filter?: AnalyticsImportFilter) {
  const scope = JSON.stringify([accountId, filter?.window, filter?.imported]);
  const requestedScope = useRef(scope);
  const [page, setPage] = useState<Page>();
  const [pending, setPending] = useState(true);
  const [failure, setFailure] = useState<{ scope: string; message: string; more: boolean }>();
  const [retry, setRetry] = useState(0);
  const generation = useRef(0);
  const busy = useRef(false);
  const loaded = useRef(pageSize);
  const inFlight = useRef(new Map<string, Promise<AnalyticsPublishedArticle[]>>());
  const focusRow = useRef<{ id: string; trigger: HTMLElement } | null>(null);

  async function fetchPage(offset: number, current: number) {
    const previous = inFlight.current.get(accountId);
    if (previous) await previous.then(() => undefined, () => undefined);
    if (generation.current !== current) return;
    const request = analytics.publishedArticles(accountId, offset, filter);
    inFlight.current.set(accountId, request);
    try { return await request; }
    finally { if (inFlight.current.get(accountId) === request) inFlight.current.delete(accountId); }
  }

  useLayoutEffect(() => {
    const target = focusRow.current;
    if (!target) return;
    focusRow.current = null;
    if (document.activeElement === target.trigger || document.activeElement === document.body) {
      document.getElementById(`analytics-article-${target.id}`)?.focus();
    }
  }, [page]);

  useEffect(() => {
    const current = ++generation.current;
    if (requestedScope.current !== scope) {
      requestedScope.current = scope;
      loaded.current = pageSize;
      focusRow.current = null;
      setPage(undefined);
    }
    busy.current = true;
    setPending(true);
    setFailure(undefined);
    void (async () => {
      try {
        const items: AnalyticsPublishedArticle[] = [];
        let nextOffset: number | null = 0;
        while (nextOffset !== null && nextOffset < loaded.current) {
          const batch = await fetchPage(nextOffset, current);
          if (!batch || generation.current !== current) return;
          items.push(...batch);
          nextOffset = batch.length === pageSize ? nextOffset + pageSize : null;
        }
        const unique = [...new Map(items.map(item => [item.entryId, item])).values()];
        setPage({ scope, items: unique, nextOffset });
      } catch (error) {
        if (generation.current === current) setFailure({ scope, message: errorMessage(error), more: false });
      } finally {
        if (generation.current === current) { busy.current = false; setPending(false); }
      }
    })();
    return () => { generation.current++; };
  }, [scope, revision, retry]);

  function more(event?: MouseEvent<HTMLButtonElement>) {
    if (!page || page.scope !== scope || page.nextOffset == null || busy.current) return;
    const offset = page.nextOffset;
    const current = ++generation.current;
    const trigger = event?.detail === 0 ? event.currentTarget : null;
    busy.current = true;
    setPending(true);
    void fetchPage(offset, current).then(batch => {
      if (!batch || generation.current !== current) return;
      const seen = new Set(page.items.map(item => item.entryId));
      const added = batch.filter(item => !seen.has(item.entryId));
      loaded.current = offset + batch.length;
      const first = added[0] ?? page.items.at(-1);
      if (trigger && trigger === document.activeElement && first) focusRow.current = { id: first.entryId, trigger };
      setFailure(undefined);
      setPage({ scope, items: [...page.items, ...added], nextOffset: batch.length === pageSize ? offset + pageSize : null });
    }, error => {
      if (generation.current === current) setFailure({ scope, message: errorMessage(error), more: true });
    }).finally(() => {
      if (generation.current === current) { busy.current = false; setPending(false); }
    });
  }

  const committed = page?.scope === scope ? page : undefined;
  const failed = failure?.scope === scope ? failure : undefined;
  return { data: committed?.items, nextOffset: committed?.nextOffset, pending: pending || requestedScope.current !== scope, more,
    error: failed && !failed.more ? failed.message : undefined,
    moreError: failed?.more ? failed.message : undefined,
    retry: () => setRetry(value => value + 1) };
}
