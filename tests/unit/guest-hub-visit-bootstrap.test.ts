import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { guestHubVisitBootstrapScript } from "@/modules/guest-hub/ui/guest-hub-visit-bootstrap";

const token = "alvillas-guest-v1.fictional.payload.signature";

function browser(pathname: string, hash: string) {
  const response = new Response("{}", { headers: { "content-type": "application/json" } });
  const fetch = vi.fn<(url: string, input: RequestInit) => Promise<Response>>().mockResolvedValue(response);
  const document = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const events = new EventTarget();
  const window: { alvillasInitialGuestVisit?: (token: string) => { controller: AbortController; response: Promise<Response> } | undefined } = {};
  const globals = { fetch, document, window, location: { pathname, hash }, navigator: { onLine: true }, AbortController,
    setTimeout: vi.fn<(callback: () => void, delay: number) => number>(() => 1),
    clearTimeout: vi.fn(), addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events) };
  return { window, document, fetch, response, globals, events, start: () => { runInNewContext(guestHubVisitBootstrapScript, globals); } };
}

describe("initial Guest Hub visit", () => {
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
