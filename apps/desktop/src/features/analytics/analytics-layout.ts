import { macTitleBar } from "../../desktop";
import { useStoredInitial } from "../../ui";

export const minimumAnalyticsAccountWidth = macTitleBar ? 300 : 192;
export const minimumAnalyticsArticleWidth = 416;
export const minimumAnalyticsReportWidth = 280;

export function fitAnalyticsNavigation(width: number, accountWidth: number, requestedWidth: number, accountHidden: boolean) {
  const total = Math.min(requestedWidth, width - 1 - minimumAnalyticsReportWidth);
  const account = !accountHidden && Math.round(total) >= accountWidth + 1 + minimumAnalyticsArticleWidth ? accountWidth : 0;
  return { account, article: total - (account ? account + 1 : 0), total };
}

export function readAnalyticsNavigation() {
  const widths = readAnalyticsWidths();
  const mode = useStoredInitial<"shown" | "manual" | "auto">("analytics-account-mode", "shown");
  const requestedWidth = useStoredInitial("analytics-navigation-width", widths.article + (mode === "shown" ? widths.account + 1 : 0));
  return { ...widths, mode, requestedWidth };
}

export function readAnalyticsWidths() {
  const defaultAccount = macTitleBar ? 300 : 248;
  const account = useStoredInitial("analytics-account-width", defaultAccount);
  const article = useStoredInitial("analytics-article-width", 416);
  return {
    account: account < minimumAnalyticsAccountWidth ? defaultAccount : account,
    article: article < minimumAnalyticsArticleWidth ? 416 : article,
  };
}
