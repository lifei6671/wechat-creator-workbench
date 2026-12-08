import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { Group, Panel, Separator, useGroupRef, usePanelRef } from "react-resizable-panels";
import { persist, SidebarToggleIcon, Tool } from "../../ui";
import { fitAnalyticsNavigation, minimumAnalyticsAccountWidth, minimumAnalyticsArticleWidth, minimumAnalyticsReportWidth, readAnalyticsNavigation } from "./analytics-layout";

export type AnalyticsNavigationOptions = {
  navigationVisible: boolean;
  onAccountWidth?(width: number): void;
  onArticleWidth?(width: number): void;
  onAccountVisibility?(visible: boolean): void;
  onWarning?(message: string): void;
};
type AccountMode = "shown" | "manual" | "auto";

export function AnalyticsNavigation(props: AnalyticsNavigationOptions & {
  hasArticles: boolean; account(toggle: ReactNode): ReactNode;
  articles?: (toggle: ReactNode) => ReactNode; report?: ReactNode;
}) {
  const [initial] = useState(readAnalyticsNavigation);
  const preferred = useRef({ account: initial.account, article: initial.article });
  const [mode, setMode] = useState(initial.mode);
  const initialRequestedWidth = initial.requestedWidth;
  const requestedWidth = useRef(initialRequestedWidth);
  const accountMode = useRef(mode);
  const [accountWidth, setAccountWidth] = useState(initial.account);
  const accountShown = !props.hasArticles || mode === "shown";
  const root = useRef<HTMLDivElement>(null);
  const navigation = useRef<HTMLDivElement>(null);
  const group = useGroupRef();
  const panel = usePanelRef();
  const motionTimer = useRef(0);
  const dragging = useRef(false);
  const resizePointer = useRef<number | null>(null);
  const accountDrag = useRef<{ pointerId: number; startX: number; width: number; current: number; article: number } | null>(null);
  const wasVisible = useRef(props.navigationVisible);
  const [presented, setPresented] = useState(props.navigationVisible);

  function changeMode(next: AccountMode) {
    if (accountMode.current === next) return;
    accountMode.current = next;
    setMode(next);
    persist("analytics-account-mode", next);
  }
  function fitAccount(total: number) {
    if (accountMode.current === "manual") return false;
    const fits = Math.round(total) >= preferred.current.account + 1 + minimumAnalyticsArticleWidth;
    changeMode(fits ? "shown" : "auto");
    return fits;
  }
  function beginMotion() {
    window.clearTimeout(motionTimer.current);
    root.current!.dataset.sidebarMoving = "true";
    motionTimer.current = window.setTimeout(() => { delete root.current!.dataset.sidebarMoving; }, 300);
  }
  useLayoutEffect(() => {
    wasVisible.current = props.navigationVisible;
    dragging.current = false;
    resizePointer.current = null;
    accountDrag.current = null;
    delete root.current!.dataset.sidebarMoving;
    return () => window.clearTimeout(motionTimer.current);
  }, []);
  useLayoutEffect(() => {
    props.onAccountVisibility?.(accountShown);
  }, [accountShown, props.onAccountVisibility]);
  const reportWidths = useEffectEvent(() => {
    const element = root.current!;
    const account = element.querySelector<HTMLElement>("#analytics-accounts")!;
    const article = element.querySelector<HTMLElement>("#analytics-articles");
    const accountPixels = account.getBoundingClientRect().width;
    const articlePixels = article?.getBoundingClientRect().width ?? 0;
    if (!props.navigationVisible || !accountShown || accountPixels > 0) props.onAccountWidth?.(accountPixels);
    if (!props.navigationVisible || !props.hasArticles || articlePixels > 0) props.onArticleWidth?.(articlePixels);
  });
  useLayoutEffect(() => {
    const observer = new ResizeObserver(reportWidths);
    root.current!.querySelectorAll("#analytics-accounts, #analytics-articles").forEach(element => observer.observe(element));
    return () => observer.disconnect();
  }, [props.hasArticles]);

  const restore = useEffectEvent(() => {
    const element = root.current!;
    if (dragging.current || !element.clientWidth || !element.clientHeight) return;
    if (!props.navigationVisible) {
      group.current!.setLayout({ "analytics-navigation": 0, "analytics-report": 100 });
      return;
    }
    const available = element.clientWidth - 1;
    const minimum = props.hasArticles ? minimumAnalyticsArticleWidth + minimumAnalyticsReportWidth : minimumAnalyticsAccountWidth;
    if (available < minimum) return;
    const fitted = fitAnalyticsNavigation(element.clientWidth, preferred.current.account, requestedWidth.current, accountMode.current === "manual");
    if (props.hasArticles && accountMode.current !== "manual") changeMode(fitted.account ? "shown" : "auto");
    const width = props.hasArticles ? fitted.total : Math.min(preferred.current.account, available);
    setAccountWidth(props.hasArticles ? preferred.current.account : width);
    group.current!.setLayout({ "analytics-navigation": width / available * 100, "analytics-report": (available - width) / available * 100 });
  });
  useLayoutEffect(() => {
    if (wasVisible.current !== props.navigationVisible) beginMotion();
    wasVisible.current = props.navigationVisible;
    let frame = 0;
    let disposed = false;
    const apply = () => { flushSync(() => { setPresented(props.navigationVisible); restore(); }); };
    const schedule = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        apply();
      });
    };
    const observer = new ResizeObserver(schedule);
    observer.observe(root.current!);
    queueMicrotask(() => { if (!disposed) apply(); });
    return () => { disposed = true; observer.disconnect(); cancelAnimationFrame(frame); };
  }, [props.hasArticles, props.navigationVisible]);

  function toggleAccount(keyboard: boolean) {
    const opening = accountMode.current !== "shown";
    const article = root.current!.dataset.sidebarMoving ? preferred.current.article
      : root.current!.querySelector<HTMLElement>("#analytics-articles")!.getBoundingClientRect().width;
    const limit = root.current!.clientWidth - 1 - minimumAnalyticsReportWidth;
    if (opening && limit < minimumAnalyticsAccountWidth + 1 + minimumAnalyticsArticleWidth) {
      props.onWarning?.("窗口宽度不足，无法展开公众号栏");
      return;
    }
    const width = opening ? Math.min(preferred.current.account, limit - minimumAnalyticsArticleWidth - 1) : preferred.current.account;
    if (opening) {
      preferred.current.account = width;
      persist("analytics-account-width", width);
      setAccountWidth(width);
    }
    preferred.current.article = Math.min(article, limit - (opening ? width + 1 : 0));
    persist("analytics-article-width", preferred.current.article);
    requestedWidth.current = preferred.current.article + (opening ? width + 1 : 0);
    persist("analytics-navigation-width", requestedWidth.current);
    beginMotion();
    flushSync(() => {
      changeMode(opening ? "shown" : "manual");
      panel.current!.resize(requestedWidth.current);
    });
    if (keyboard) requestAnimationFrame(() => {
      document.getElementById(opening ? "hide-analytics-accounts" : "show-analytics-accounts")?.focus({ preventScroll: true });
    });
  }
  function resizeAccount(requested: number, article: number) {
    article = Math.max(minimumAnalyticsArticleWidth, article);
    const limit = root.current!.clientWidth - 2 - article - minimumAnalyticsReportWidth;
    const width = Math.round(Math.max(minimumAnalyticsAccountWidth, Math.min(requested, limit)));
    preferred.current.account = width;
    setAccountWidth(width);
    requestedWidth.current = width + 1 + article;
    panel.current!.resize(requestedWidth.current);
    return width;
  }
  function interruptMotion() {
    if (!root.current!.dataset.sidebarMoving) return true;
    const total = navigation.current!.getBoundingClientRect().width;
    const directory = root.current!.querySelector<HTMLElement>("#analytics-accounts")!.getBoundingClientRect().width;
    const minimum = props.hasArticles ? minimumAnalyticsArticleWidth : minimumAnalyticsAccountWidth;
    if (total < minimum || accountShown && directory < minimumAnalyticsAccountWidth) return false;
    const available = root.current!.clientWidth - 1;
    delete root.current!.dataset.sidebarMoving;
    flushSync(() => {
      if (accountShown) {
        preferred.current.account = directory;
        setAccountWidth(preferred.current.account);
        persist("analytics-account-width", preferred.current.account);
      }
      group.current!.setLayout({ "analytics-navigation": total / available * 100, "analytics-report": (available - total) / available * 100 });
    });
    return true;
  }
  function rememberLayout() {
    if (!props.navigationVisible || root.current!.dataset.sidebarMoving) return;
    const total = (root.current!.clientWidth - 1) * group.current!.getLayout()["analytics-navigation"] / 100;
    if (props.hasArticles) {
      requestedWidth.current = total;
      persist("analytics-navigation-width", total);
      preferred.current.article = Math.round(total - (fitAccount(total) ? preferred.current.account + 1 : 0));
      persist("analytics-article-width", preferred.current.article);
    } else {
      preferred.current.account = Math.round(total);
      setAccountWidth(preferred.current.account);
      persist("analytics-account-width", preferred.current.account);
    }
  }
  function resizeHandleAtPoint(x: number, y: number) {
    const minimum = matchMedia("(pointer: coarse)").matches ? 24 : 16;
    return [...root.current!.querySelectorAll<HTMLElement>('[role="separator"]')].find(handle => {
      const rect = handle.getBoundingClientRect();
      const inset = (minimum - rect.width) / 2;
      return x >= rect.left - inset && x <= rect.right + inset && y >= rect.top && y <= rect.bottom;
    });
  }
  useEffect(() => {
    const interrupt = (event: PointerEvent) => {
      if (event.button !== 0 || !root.current!.dataset.sidebarMoving) return;
      const hit = resizeHandleAtPoint(event.clientX, event.clientY);
      if (hit && !interruptMotion()) { event.preventDefault(); event.stopPropagation(); }
    };
    const finish = (event: PointerEvent) => {
      if (resizePointer.current !== event.pointerId) return;
      rememberLayout();
      resizePointer.current = null;
      dragging.current = false;
    };
    window.addEventListener("pointerdown", interrupt, true);
    window.addEventListener("pointerup", finish, true);
    window.addEventListener("pointercancel", finish, true);
    return () => {
      window.removeEventListener("pointerdown", interrupt, true);
      window.removeEventListener("pointerup", finish, true);
      window.removeEventListener("pointercancel", finish, true);
    };
  }, [props.hasArticles, accountShown]);

  const toggle = <Tool id={accountShown ? "hide-analytics-accounts" : "show-analytics-accounts"}
    label={accountShown ? "隐藏公众号栏" : "展开公众号栏"} className="chrome-icon sidebar-toggle"
    aria-expanded={accountShown} aria-controls="analytics-accounts" onClick={event => toggleAccount(event.detail === 0)}>
    <SidebarToggleIcon expanded={accountShown} />
  </Tool>;
  return <Group orientation="horizontal" className="analytics-panels" elementRef={root} groupRef={group}
    resizeTargetMinimumSize={{ fine: 16, coarse: 24 }}
    onPointerDownCapture={event => {
      if (resizeHandleAtPoint(event.clientX, event.clientY)?.hasAttribute("data-separator")) {
        dragging.current = true; resizePointer.current = event.pointerId;
      }
    }}
    onKeyDownCapture={event => {
      const handle = (event.target as Element).closest('[role="separator"]');
      if (!handle || !["ArrowLeft", "ArrowRight", "Home", "End", "Enter"].includes(event.key)) return;
      if (!interruptMotion()) { event.preventDefault(); event.stopPropagation(); return; }
      if (!handle.hasAttribute("data-separator")) return;
      dragging.current = true;
      requestAnimationFrame(() => { dragging.current = false; });
    }}
    onKeyUpCapture={event => {
      if ((event.target as Element).closest("[data-separator]") && ["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) rememberLayout();
      dragging.current = false;
    }}
    onLayoutChange={layout => {
      if (!dragging.current || !props.navigationVisible) return;
      const total = (root.current!.clientWidth - 1) * layout["analytics-navigation"] / 100;
      if (props.hasArticles) fitAccount(total);
    }}>
    <Panel id="analytics-navigation" defaultSize={`${props.navigationVisible ? (props.hasArticles ? initialRequestedWidth : initial.account) : 0}px`}
      minSize={`${props.hasArticles ? minimumAnalyticsArticleWidth : minimumAnalyticsAccountWidth}px`} collapsible={!props.navigationVisible}
      collapsedSize="0px" panelRef={panel} elementRef={navigation} groupResizeBehavior="preserve-pixel-size">
      <div className="analytics-navigation">
        <div id="analytics-accounts" style={{ flexBasis: !props.hasArticles ? "100%" : presented && accountShown ? accountWidth : 0 }} inert={!props.navigationVisible || !accountShown}>
          {props.account(props.hasArticles && accountShown ? toggle : null)}
        </div>
        {props.hasArticles && props.navigationVisible && accountShown && <div id="resize-analytics-accounts" role="separator" tabIndex={0}
          className="divider sidebar-divider navigation-divider timeline-directory-divider" aria-label="调整公众号栏宽度" aria-controls="analytics-accounts"
          aria-orientation="vertical" aria-valuenow={Math.round(accountWidth / window.innerWidth * 100)} aria-valuetext={`${Math.round(accountWidth)} 像素`}
          onPointerDown={event => {
            if (!event.isPrimary || event.button !== 0) return;
            event.preventDefault();
            event.currentTarget.focus({ preventScroll: true });
            event.currentTarget.setPointerCapture(event.pointerId);
            const width = root.current!.querySelector<HTMLElement>("#analytics-accounts")!.getBoundingClientRect().width;
            accountDrag.current = { pointerId: event.pointerId, startX: event.clientX, width, current: width,
              article: navigation.current!.getBoundingClientRect().width - width - 1 };
          }}
          onPointerMove={event => {
            const drag = accountDrag.current;
            if (drag?.pointerId !== event.pointerId) return;
            const width = drag.width + event.clientX - drag.startX;
            if (width < minimumAnalyticsAccountWidth / 2) {
              persist("analytics-account-width", drag.current);
              accountDrag.current = null;
              toggleAccount(true);
            } else drag.current = resizeAccount(width, drag.article);
          }}
          onLostPointerCapture={() => {
            if (!accountDrag.current) return;
            persist("analytics-account-width", accountDrag.current.current);
            persist("analytics-navigation-width", requestedWidth.current);
            accountDrag.current = null;
          }}
          onKeyDown={event => {
            if (event.key === "Enter") { event.preventDefault(); toggleAccount(true); return; }
            if (!["ArrowLeft", "ArrowRight"].includes(event.key)) return;
            event.preventDefault();
            const article = root.current!.querySelector<HTMLElement>("#analytics-articles")!.getBoundingClientRect().width;
            const current = root.current!.querySelector<HTMLElement>("#analytics-accounts")!.getBoundingClientRect().width;
            persist("analytics-account-width", resizeAccount(current + (event.key === "ArrowLeft" ? -1 : 1) * (event.shiftKey ? 40 : 16), article));
            persist("analytics-navigation-width", requestedWidth.current);
          }} />}
        {props.articles && <div id="analytics-articles" className="analytics-articles-container" hidden={!props.hasArticles} inert={!props.navigationVisible || !props.hasArticles}>
          {props.articles(accountShown ? null : toggle)}
        </div>}
      </div>
    </Panel>
    {props.navigationVisible && <Separator className="divider sidebar-divider navigation-divider" disableDoubleClick aria-label={props.hasArticles ? "调整文章栏宽度" : "调整公众号栏宽度"} />}
    <Panel id="analytics-report" minSize={props.hasArticles ? `${minimumAnalyticsReportWidth}px` : "0px"}><div className="analytics-report-content">{props.report}</div></Panel>
  </Group>;
}
