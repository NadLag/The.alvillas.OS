import * as z from "zod/mini";
import { guestHubPropertyInformationSchema, guestHubCheckInReadinessSchema } from "@/platform/config/guest-hub-disclosed-information";

export const guestHubTokenMaximumBytes = 4096;
export const guestHubTokenPattern = /^alvillas-guest-v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u;

export function guestHubPublicPhotoOrigin(value: string) {
  const url = new URL(value), host = url.hostname;
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/" ||
      !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/iu.test(host) ||
      /^[\d.]+$/u.test(host) || /(?:^|\.)(?:localhost|local|internal|invalid)$/iu.test(host)) {
    throw new Error("explicit_public_image_origin_required");
  }
  return url.origin;
}

export function guestHubPublicPhotoUrl(value: string) {
  const url = new URL(value);
  guestHubPublicPhotoOrigin(url.origin);
  if (url.username || url.password || url.search || url.hash || !/\.(?:avif|jpe?g|png|webp)$/iu.test(url.pathname)) {
    throw new Error("public_property_image_required");
  }
  return url;
}

export const guestHubHomeSchema = z.strictObject({
  propertyName: z.string().check(z.trim(), z.minLength(1), z.maxLength(2000)),
  photoUrl: z.nullable(z.url().check(z.maxLength(2000), z.refine(value => {
    try { guestHubPublicPhotoUrl(value); return true; }
    catch { return false; }
  }))),
  adultCount: z.int().check(z.nonnegative()),
  childCount: z.int().check(z.nonnegative()),
  checkedAt: z.iso.datetime(),
  calendarStage: z.enum(["UPCOMING", "ARRIVAL_DAY", "STAY_DAYS", "DEPARTURE_DAY", "PAST"]),
  profileAvailable: z.optional(z.literal(true)),
  stayDetailsAvailable: z.optional(z.literal(true)),
  identityDocumentsAvailable: z.optional(z.literal(true)),
  houseRulesAvailable: z.optional(z.literal(true)),
  agreementAvailable: z.optional(z.literal(true)),
  serviceOrdersAvailable: z.optional(z.literal(true)),
  propertyInformation: z.optional(guestHubPropertyInformationSchema),
  checkInReadiness: z.optional(guestHubCheckInReadinessSchema)
});

const visitId = z.uuid().check(z.toLowerCase());
export const guestHubPublicViewSchema = z.strictObject({
  id: visitId, reservationId: visitId, propertyId: visitId,
  checkIn: z.iso.date(), checkOut: z.iso.date(), expiresAt: z.iso.datetime(),
  timezone: z.string().check(z.minLength(1), z.maxLength(120)),
  state: z.literal("ACTIVE"), locale: z.enum(["en", "fr", "ar"]), home: guestHubHomeSchema
});
