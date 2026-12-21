import { guestHubPublicViewSchema } from "../domain/guest-hub-public-view";
import { guestHubRequest, guestHubResponseMaxBytes } from "./guest-hub-browser";

export { guestHubPublicViewSchema };

// Use the same bounded decoder and closed schema as the full visit. Never consume
// the response that belongs to hydration, or make a second request for a title.
export async function readGuestHeading(response: Response, signal: AbortSignal, deadline = Date.now()) {
  const cache = response.headers.get("cache-control")?.toLowerCase().split(",").map(value => value.trim());
  if (response.status !== 200 || response.redirected || response.url !== location.origin + "/api/guest-hub/visit" ||
      !cache?.includes("private") || !cache.includes("no-store") || signal.aborted) return;
  // Reject a declared overrun before teeing. Cancelling one stream can wait
  // for the other consumer, which may still be waiting for application code.
  const length = response.headers.get("content-length");
  if (length && (!/^\d+$/u.test(length) || Number(length) > guestHubResponseMaxBytes)) {
    throw new Error("response_size_invalid");
  }
  const input = await guestHubRequest("visit", {}, signal, undefined, { initialVisit: Promise.resolve(response.clone()) });
  const view = guestHubPublicViewSchema.parse(input);
  if (!signal.aborted && Date.parse(view.expiresAt) > Math.max(deadline, Date.now())) return view.home.propertyName;
}
