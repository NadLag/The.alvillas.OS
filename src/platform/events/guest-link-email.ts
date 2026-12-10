export const guestLinkEmailEvent = "guest_hub.link_email_requested";

export function guestLinkEmailKey(linkId: string) {
  return `guest-hub-link-email:${linkId}`;
}
