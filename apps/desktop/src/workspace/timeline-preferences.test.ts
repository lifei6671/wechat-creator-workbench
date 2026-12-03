// @vitest-environment jsdom
import { afterEach, expect, it } from "vitest";
import { readWorkspaceNavigation, saveWorkspaceNavigation } from "./preferences";

afterEach(() => localStorage.clear());

it("restores only article statuses and keeps workspace preferences separate", () => {
  for (const status of ["draft", "ready", "published", "archived"]) {
    localStorage.setItem("workspace-navigation:first", JSON.stringify({ timelineStatus: status }));
    expect(readWorkspaceNavigation("first").timelineStatus).toBe(status);
    expect(readWorkspaceNavigation("second").timelineStatus).toBeUndefined();
  }
  for (const status of [undefined, "all", "unread", "invalid", 1, null]) {
    localStorage.setItem("workspace-navigation:first", JSON.stringify({ timelineStatus: status }));
    expect(readWorkspaceNavigation("first").timelineStatus).toBeUndefined();
  }
});

it("saves and clears the status without discarding the current directory", () => {
  const navigation = { ...readWorkspaceNavigation("first"), timelineSelection: { kind: "folder", id: "folder" } as const, timelineStatus: "ready" as const };
  saveWorkspaceNavigation("first", navigation);
  expect(readWorkspaceNavigation("first")).toMatchObject({ timelineSelection: navigation.timelineSelection, timelineStatus: "ready" });
  saveWorkspaceNavigation("first", { ...navigation, timelineStatus: undefined });
  expect(readWorkspaceNavigation("first")).toMatchObject({ timelineSelection: navigation.timelineSelection, timelineStatus: undefined });
});
