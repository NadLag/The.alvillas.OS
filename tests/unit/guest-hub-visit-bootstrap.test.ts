import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { guestStyles } from "@/app/(guest-hub)/guest-styles";
import { guestHubVisitBootstrapScript } from "@/modules/guest-hub/ui/guest-hub-visit-bootstrap";

const token = "alvillas-guest-v1.fictional.payload.signature";
const marker = "local-entry-id";
type Visit = { controller: AbortController; response: Promise<Response> };
type Entry = { initial?: Visit; submit: (signal: AbortSignal) => Promise<Response | null> };

function browser(pathname: string, hash: string) {
  const response = new Response("{}", { headers: { "content-type": "application/json" } });
  const fetch = vi.fn<(url: string, input: RequestInit) => Promise<Response>>().mockResolvedValue(response);
  const document = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const events = new EventTarget();
  const window: {
    alvillasInitialGuestVisit?: (token: string) => Visit | undefined;
    alvillasClaimGuestEntry?: (marker: string) => Entry | undefined;
  } = {};
  const location = { pathname, hash };
  const history = {
    state: { next: "keep" } as Record<string, unknown>,
    replaceState: vi.fn((state: Record<string, unknown>, _title: string, url?: string) => {
      history.state = state;
      if (url === pathname) location.hash = "";
    })
  };
  const globals = { fetch, document, window, location, history, crypto: { randomUUID: () => marker }, navigator: { onLine: true }, AbortController,
    setTimeout: vi.fn<(callback: () => void, delay: number) => number>(() => 1),
    clearTimeout: vi.fn(), addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events) };
  return { window, document, fetch, response, globals, events, start: () => { runInNewContext(guestHubVisitBootstrapScript, globals); } };
}

describe("initial Guest Hub visit", () => {
  it("retains the shared form and agreement controls without importing Office styles", () => {
    expect(guestStyles).toContain(".guest-stay-tools");
    expect(guestStyles).toContain(":is(.guest-house-rules-form, .guest-agreement-form)");
    expect(guestStyles).toContain(".service-catalog-list");
    expect(guestStyles).not.toMatch(/@import|\.compensation-page|<\/style/iu);
  });

  it("clears the fragment before sending and hands over only once to the same history entry", async () => {
    const page = browser("/ar/guest", `#${token}`);
    const { history, location } = page.globals;
    page.fetch.mockImplementationOnce(() => {
      expect(location.hash === "").toBe(true);
      expect(history.state).toEqual({ next: "keep", alvillasGuestEntry: marker });
      return Promise.resolve(page.response);
    });
    page.start();
    expect(page.fetch.mock.calls[0][1]).toMatchObject({ priority: "high", cache: "no-store", referrerPolicy: "no-referrer" });
    const claim = page.window.alvillasClaimGuestEntry;
    expect(claim?.("another entry")).toBeUndefined();
    const visit = claim?.(marker);
    expect(await visit?.initial?.response).toBe(page.response);
    expect(history.state).toEqual({ next: "keep" });
    expect(page.window.alvillasClaimGuestEntry).toBeUndefined();
    history.state.alvillasGuestEntry = marker;
    expect(claim?.(marker)).toBeUndefined();
    expect(page.fetch).toHaveBeenCalledTimes(1);
  });

  it.each(["path", "fragment", "state"])("rejects a changed %s before handover", field => {
    const page = browser("/en/guest", `#${token}`);
    page.start();
    if (field === "path") page.globals.location.pathname = "/fr/guest";
    if (field === "fragment") page.globals.location.hash = "#different";
    if (field === "state") page.globals.history.state.alvillasGuestEntry = "different";
    expect(page.window.alvillasClaimGuestEntry?.(marker)).toBeUndefined();
    expect(page.window.alvillasInitialGuestVisit?.(token)).toBeUndefined();
    page.events.dispatchEvent(new Event("hashchange"));
    expect(page.fetch.mock.calls[0][1].signal?.aborted).toBe(true);
    expect(page.window.alvillasClaimGuestEntry).toBeUndefined();
    if (field === "state") expect(page.globals.history.state.alvillasGuestEntry).toBe("different");
  });

  it("does not start a request if history replacement is denied", () => {
    const page = browser("/fr/guest", `#${token}`);
    page.globals.history.replaceState.mockImplementation(() => { throw new Error("denied"); });
    page.start();
    expect(page.fetch).not.toHaveBeenCalled();
    expect(page.window.alvillasClaimGuestEntry).toBeUndefined();
  });

  it("discards an interrupted response and keeps only an explicit retry until expiry", async () => {
    const page = browser("/fr/guest", `#${token}`);
    page.start();
    page.events.dispatchEvent(new Event("offline"));
    page.events.dispatchEvent(new Event("online"));
    expect(page.fetch).toHaveBeenCalledTimes(1);
    const entry = page.window.alvillasClaimGuestEntry?.(marker);
    expect(entry?.initial).toBeUndefined();
    const controller = new AbortController();
    expect(await entry?.submit(controller.signal)).toBe(page.response);
    expect(page.fetch.mock.calls[1][1].signal).toBe(controller.signal);
    expect(page.fetch.mock.calls[1][1].body).toBe(page.fetch.mock.calls[0][1].body);
    expect(page.window.alvillasClaimGuestEntry).toBeUndefined();
  });

  it("retires the retry at the original deadline even after cancellation", () => {
    const page = browser("/en/guest", `#${token}`);
    page.start();
    page.events.dispatchEvent(new Event("offline"));
    const [expire, remaining] = page.globals.setTimeout.mock.calls[1];
    expect(remaining).toBeLessThanOrEqual(20_000);
    expire();
    expect(page.window.alvillasClaimGuestEntry).toBeUndefined();
    expect(page.globals.history.state).toEqual({ next: "keep" });
  });

  it("hands the browser one original response for the exact fragment", async () => {
    const page = browser("/fr/guest", `#${token}`);
    page.start();
    page.start();
    expect(page.fetch).toHaveBeenCalledTimes(1);
    expect(page.fetch).toHaveBeenCalledWith("/api/guest-hub/visit", expect.objectContaining({
      method: "POST", credentials: "same-origin", cache: "no-store", referrerPolicy: "no-referrer", body: JSON.stringify({ token })
    }));
    expect(page.window.alvillasInitialGuestVisit?.("different fragment")).toBeUndefined();
    const visit = page.window.alvillasInitialGuestVisit?.(token);
    expect(visit).toBeDefined();
    expect(await visit?.response).toBe(page.response);
    expect(visit?.controller.signal).toBe(page.fetch.mock.calls[0][1].signal);
    expect(page.window.alvillasInitialGuestVisit).toBeUndefined();
  });

  it("cancels the request if the page becomes hidden before the component claims it", () => {
    const page = browser("/ar/guest", `#${token}`);
    page.start();
    page.document.visibilityState = "hidden";
    page.document.dispatchEvent(new Event("visibilitychange"));
    expect(page.fetch.mock.calls[0][1].signal?.aborted).toBe(true);
    expect(page.window.alvillasInitialGuestVisit).toBeUndefined();
  });

  it.each(["offline", "pagehide"])("retires the unclaimed response on %s", event => {
    const page = browser("/en/guest", `#${token}`);
    page.start();
    page.events.dispatchEvent(new Event(event));
    expect(page.fetch.mock.calls[0][1].signal?.aborted).toBe(true);
    expect(page.window.alvillasInitialGuestVisit).toBeUndefined();
    expect(page.globals.clearTimeout).toHaveBeenCalledWith(1);
  });

  it("aborts unclaimed visits after twenty seconds", () => {
    const page = browser("/fr/guest/", `#${token}`);
    page.start();
    const [expire, delay] = page.globals.setTimeout.mock.calls[0];
    expect(delay).toBe(20_000);
    expire();
    expect(page.fetch.mock.calls[0][1].signal?.aborted).toBe(true);
    expect(page.window.alvillasInitialGuestVisit).toBeUndefined();
  });

  it("does not submit a capability while offline or hidden", () => {
    const page = browser("/en/guest", `#${token}`);
    page.globals.navigator.onLine = false;
    page.start();
    page.globals.navigator.onLine = true;
    page.document.visibilityState = "hidden";
    page.start();
    expect(page.fetch).not.toHaveBeenCalled();
  });

  it.each([["/en/guest", "#other"], ["/en/guest", `#${token}${"a".repeat(4096)}`], ["/en/app", `#${token}`], ["/ar/guest/retained-link", `#${token}`]])(
    "leaves the standard flow in charge for %s and an ineligible fragment", (path, fragment) => {
      const page = browser(path, fragment);
      page.start();
      expect(page.fetch).not.toHaveBeenCalled();
      expect(page.window.alvillasInitialGuestVisit).toBeUndefined();
    }
  );
});
