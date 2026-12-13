import { guestHubTokenMaximumBytes, guestHubTokenPattern } from "../domain/guest-hub-public-view";

export const guestHubVisitBootstrapScript = `(() => {
  if (window.alvillasInitialGuestVisit || !/^\\/(?:en|fr|ar)\\/guest\\/?$/.test(location.pathname) || document.visibilityState !== "visible" || !navigator.onLine) return;
  const token = location.hash.slice(1);
  if (!token || token.length > ${guestHubTokenMaximumBytes} || !new RegExp(${JSON.stringify(guestHubTokenPattern.source)}, "u").test(token)) return;

  const controller = new AbortController();
  const response = fetch("/api/guest-hub/visit", {
    method: "POST", credentials: "same-origin", cache: "no-store", referrerPolicy: "no-referrer", signal: controller.signal,
    headers: { "content-type": "application/json" }, body: JSON.stringify({ token })
  }).catch(() => null);
  const release = () => {
    delete window.alvillasInitialGuestVisit;
    clearTimeout(deadline);
    removeEventListener("pagehide", abort);
    removeEventListener("offline", abort);
    document.removeEventListener("visibilitychange", visibility);
  };
  const abort = () => { release(); controller.abort(); };
  const visibility = () => { if (document.visibilityState !== "visible") abort(); };
  const deadline = setTimeout(abort, 20_000);
  addEventListener("pagehide", abort);
  addEventListener("offline", abort);
  document.addEventListener("visibilitychange", visibility);
  Object.defineProperty(window, "alvillasInitialGuestVisit", { configurable: true, value: candidate => {
    if (candidate !== token) return undefined;
    release();
    return { controller, response };
  } });
})();`;
