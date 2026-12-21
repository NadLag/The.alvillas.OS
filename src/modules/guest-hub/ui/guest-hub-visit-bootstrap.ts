import { guestHubTokenMaximumBytes, guestHubTokenPattern } from "../domain/guest-hub-token-text";
import { file } from "./guest-view-file.generated.json";

export const guestHubVisitBootstrapScript = `(() => {
  if (window.alvillasInitialGuestVisit || !/^\\/(?:en|fr|ar)\\/guest\\/?$/.test(location.pathname) || document.visibilityState !== "visible" || !navigator.onLine) return;
  const token = location.hash.slice(1);
  if (!token || token.length > ${guestHubTokenMaximumBytes} || !new RegExp(${JSON.stringify(guestHubTokenPattern.source)}, "u").test(token)) return;

  // Replace the fragment before the request, even if hydration is delayed.
  // The local marker cannot authorize a visit and never accompanies a request.
  const path = location.pathname;
  if (window.alvillasClaimGuestEntry || typeof crypto.randomUUID !== "function") return;
  const marker = crypto.randomUUID();
  try {
    history.replaceState({ ...history.state, alvillasGuestEntry: marker }, "", path);
  } catch { return; }
  if (location.hash || history.state?.alvillasGuestEntry !== marker) return;
  const submit = signal => fetch("/api/guest-hub/visit", {
    method: "POST", priority: "high", credentials: "same-origin", cache: "no-store", redirect: "error", referrerPolicy: "no-referrer", signal,
    headers: { "content-type": "application/json" }, body: JSON.stringify({ token })
  }).catch(() => null);
  const controller = new AbortController();
  let response = submit(controller.signal);
  let active = true;
  const expires = Date.now() + 20_000;
  let heading;
  const clearHeading = () => {
    if (heading) heading.textContent = "";
    heading = undefined;
  };
  const cancelResponse = () => {
    clearHeading();
    if (!response) return;
    delete window.alvillasInitialGuestVisit;
    response = null;
    controller.abort();
    clearTimeout(deadline);
    deadline = setTimeout(release, Math.max(0, expires - Date.now()));
  };
  const release = () => {
    active = false;
    delete window.alvillasInitialGuestVisit;
    delete window.alvillasClaimGuestEntry;
    clearTimeout(deadline);
    removeEventListener("pagehide", abort);
    removeEventListener("hashchange", abort);
    removeEventListener("popstate", abort);
    window.navigation?.removeEventListener("currententrychange", changed);
    removeEventListener("offline", cancelResponse);
    document.removeEventListener("visibilitychange", visibility);
    if (history.state?.alvillasGuestEntry === marker) {
      const state = { ...history.state };
      delete state.alvillasGuestEntry;
      try { history.replaceState(state, ""); } catch { /* Already retired in memory. */ }
    }
  };
  const abort = () => { clearHeading(); response = null; controller.abort(); release(); };
  const changed = () => { if (!current()) abort(); };
  const visibility = () => { if (document.visibilityState !== "visible") cancelResponse(); };
  let deadline = setTimeout(abort, 20_000);
  addEventListener("pagehide", abort);
  addEventListener("hashchange", abort);
  addEventListener("popstate", abort);
  window.navigation?.addEventListener("currententrychange", changed);
  addEventListener("offline", cancelResponse);
  document.addEventListener("visibilitychange", visibility);
  const current = () => active && Date.now() < expires && location.pathname === path && !location.hash && history.state?.alvillasGuestEntry === marker;
  const visible = () => response && current() && document.visibilityState === "visible" && navigator.onLine;
  // The controller and history marker still own this heading until handover.
  // A slow module, an interrupted response or a failed validation cannot paint.
  const showHeading = async () => {
    const [reader, received] = await Promise.all([import("/guest-view/${file}"), response]);
    if (!received || !visible()) return;
    const name = await reader.readGuestHeading(received, controller.signal, expires);
    if (!name || !visible()) return;
    heading = document.getElementById("guest-stay-title");
    if (heading) heading.textContent = name;
  };
  void showHeading().catch(() => { /* The full visit remains authoritative. */ });
  const take = candidate => {
    if (candidate !== token || !current() || !response) return undefined;
    const initial = { controller, response };
    response = null;
    release();
    return initial;
  };
  Object.defineProperty(window, "alvillasInitialGuestVisit", { configurable: true, value: take });
  Object.defineProperty(window, "alvillasClaimGuestEntry", { configurable: true, value: candidate => {
    if (candidate !== marker || !current()) return undefined;
    if (response) return { initial: take(token), submit };
    release();
    return { submit };
  } });
})();`;
