import { describe, expect, it, vi } from "vitest";
import { renderDashboard } from "../src/dashboard";
import type { Env, Manifest } from "../src/types";

function renderEmptyDashboard(): string {
  const manifest: Manifest = {
    version: 1,
    updatedAt: "2026-09-24T00:00:00.000Z",
    videos: {},
  };
  return renderDashboard({} as Env, [], manifest);
}

// 只提供內嵌腳本需要的控制項，讓測試能觸發實際事件與模擬派工回覆。
function dashboardClient(result: Record<string, unknown> = {}) {
  const script = renderEmptyDashboard().match(/<script>([\s\S]*?)<\/script>/)![1];
  const card = { dataset: { group: "library", privacy: "private", search: "alpha" }, hidden: false, style: {} };
  function control() {
    const events: Record<string, (event?: unknown) => void | Promise<void>> = {};
    return {
      events, dataset: {} as Record<string, string>, value: "", textContent: "", disabled: false,
      addEventListener(name: string, handler: typeof events[string]) { events[name] = handler; },
      classList: { toggle: vi.fn(), contains: () => false, add() {}, remove() {} },
      setAttribute() {}, querySelector: () => null,
      querySelectorAll: (selector: string) => selector === ".video-card" ? [card] : [],
    };
  }
  const controls: Record<string, ReturnType<typeof control>> = {};
  const get = (id: string) => controls[id] ??= control();
  const privateFilter = control();
  privateFilter.dataset.filter = "private";
  const document = {
    documentElement: {}, addEventListener() {}, getElementById: get, querySelector: control,
    querySelectorAll: (selector: string) => selector === ".filter" ? [privateFilter] : [],
  };
  const window = { addEventListener() {}, matchMedia: () => ({ matches: true }) };
  const storage = { getItem: () => null, setItem() {} };
  const fetch = async (url: string) => Response.json(url === "/dashboard/data"
    ? { counts: { all: 1, action: 0, active: 0, failed: 0 }, lastScan: result }
    : result);
  const noop = () => {};
  new Function("document", "window", "localStorage", "sessionStorage", "fetch", "requestAnimationFrame", "setInterval", "setTimeout", script)(
    document, window, storage, storage, fetch, noop, noop, noop,
  );
  return { card, privateFilter, get };
}

describe("dashboard embedded client script", () => {
  it("parses as browser JavaScript", () => {
    const html = renderEmptyDashboard();
    const match = html.match(/<script>([\s\S]*?)<\/script>/);

    expect(match?.[1]).toBeTruthy();
    expect(() => new Function(match![1])).not.toThrow();
  });

  it("keeps the state-driven motion hooks in the rendered dashboard", () => {
    const html = renderEmptyDashboard();

    expect(html).toContain("captureCardMotionState");
    expect(html).toContain("animateCardChanges");
    expect(html).toContain("startViewTransition");
    expect(html).toContain("syncBreath");
    expect(html).toContain("prefers-reduced-motion");
  });

  it("finds private completed videos via search and Private, but hides them in the default work view", () => {
    const { card, privateFilter, get } = dashboardClient();
    const search = get("search");
    expect(card.hidden).toBe(true);
    search.value = "Alpha";
    search.events.input();
    expect(card.hidden).toBe(false);
    search.value = "";
    search.events.input();
    expect(card.hidden).toBe(true);
    privateFilter.events.click();
    expect(card.hidden).toBe(false);
  });

  it("reports partial scans and cooldowns even after refresh without treating zero eligible as success", async () => {
    const { get } = dashboardClient({
      scanned: 500, eligible: 0, claimed: 0, dispatched: [], skipped: [], failed: [],
      groqCooldownUntil: "2026-09-15T08:30:00Z", playlistPartial: true,
    });
    await get("run-now").events.click();
    expect(get("run-status").textContent).toContain("500 scanned this pass · 0 candidates across pages · 0 dispatched");
    expect(get("last-scan").textContent).toMatch(/Groq quota cooldown until .*16:30.*more pages to sync/);
    expect(get("run-now").classList.toggle).not.toHaveBeenCalledWith("success", true);
    get("language-toggle").events.click();
    expect(get("run-status").textContent).toContain("下次掃描會從下一頁繼續");
  });

  it("counts dispatches separately from claims and explains skipped and failed jobs", async () => {
    const { get } = dashboardClient({
      scanned: 9, eligible: 3, claimed: 2, dispatched: ["sent"],
      skipped: [{ reason: "already completed" }], failed: [{ error: "resolver unavailable" }],
    });
    await get("run-now").events.click();
    const message = get("run-status").textContent;
    expect(message).toContain("1 dispatched · 1 skipped · 1 failed");
    expect(message).toContain("already completed");
    expect(message).toContain("resolver unavailable");
    expect(get("run-now").classList.toggle).not.toHaveBeenCalledWith("success", true);
  });

  it("distinguishes the current scan from a larger set of cross-page candidates in both languages", async () => {
    const { get } = dashboardClient({ scanned: 500, eligible: 501, dispatched: ["video501"], playlistPartial: true });
    await get("run-now").events.click();
    expect(get("run-status").textContent).toContain("500 scanned this pass · 501 candidates across pages");
    get("language-toggle").events.click();
    expect(get("last-scan").textContent).toContain("本輪掃描 500 支 · 跨頁候選 501 支 · 已派工 1 支");
  });

  it.each([
    [{ skipped: [{ reason: "private" }] }, "Retry skipped: private", false],
    [{ failed: [{ error: "offline" }] }, "Retry failed: offline", false],
    [{ dispatched: ["video01"] }, "Retry dispatched.", true],
  ] as const)("only acknowledges a retry that was actually dispatched: %s", async (result, message, sent) => {
    const { get } = dashboardClient(result);
    const retry = get("retry");
    retry.dataset.retryVideo = "video01";
    await get("list").events.click({ target: { closest: (selector: string) => selector === "[data-retry-video]" ? retry : null } });
    expect(get("run-status").textContent).toBe(message);
    expect(retry.disabled).toBe(sent);
  });
});
