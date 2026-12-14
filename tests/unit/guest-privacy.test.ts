import { randomUUID } from "node:crypto";
import { describe, it, expect } from "vitest";
import { approvedContacts, contactPrivacyPlan, guestPrivacyIntent, guestPrivacyPolicySchema, guestPrivacyDecision } from "@/modules/reservations/domain/guest-privacy";

const guest = { id: randomUUID(), displayName: "Guest", email: "guest@example.test", phone: null,
  lastActivity: new Date("2026-02-28T23:59:00.000Z"), protectedReferences: false };
const policy = guestPrivacyPolicySchema.parse({ approval_reference: "Test policy", scope: "GUEST_DIRECTORY_CONTACT_ONLY",
  export_fields: ["email", "phone"], erase_fields: ["displayName"], minimum_retention_seconds: 60,
  request_validity_seconds: 300, hold_guest_ids: [] });
const boundary = new Date("2026-03-01T00:00:00.000Z");
const ids = { caseId: randomUUID(), reservationId: randomUUID(), review: "1".repeat(64) };

describe("F-SEC-05 approved guest contact policy", () => {
  it("only serializes the exact approved contact fields", () => {
    const contacts = { displayName: guest.displayName, email: guest.email };
    expect(approvedContacts(contacts, ["email", "displayName"])).toEqual(contacts);
    expect(approvedContacts({}, [])).toBeNull();
    expect(approvedContacts(contacts, ["email", "email"])).toBeNull();
    for (const invalid of [contacts, {}, { email: null }, { email: 7 }, { email: [guest.email] },
      { email: guest.email, passport: "unapproved" }, { phone: "000" }]) {
      expect(approvedContacts(invalid, ["email"])).toBeNull();
    }
  });
  it("filters empty and unapproved fields and observes the exact UTC retention boundary", () => {
    expect(contactPrivacyPlan(policy, guest, new Date(+boundary - 1))).toEqual({ EXPORT: ["email"], ERASE: [], retained: true });
    expect(contactPrivacyPlan(policy, guest, boundary)).toEqual({ EXPORT: ["email"], ERASE: ["displayName"], retained: false });
  });
  it("honours holds, linked records and explicit opt-outs", () => {
    const hold = guestPrivacyPolicySchema.parse({ ...policy, hold_guest_ids: [guest.id.toUpperCase()] });
    expect(contactPrivacyPlan(hold, guest, boundary).ERASE).toEqual([]);
    expect(contactPrivacyPlan(policy, { ...guest, protectedReferences: true }, boundary).ERASE).toEqual([]);
    expect(contactPrivacyPlan({ ...policy, export_fields: [], erase_fields: [] }, guest, boundary)).toEqual({ EXPORT: [], ERASE: [], retained: false });
  });
  it.each([{ scope: "ALL" }, { approval_reference: " " }, { minimum_retention_seconds: 0 }, { request_validity_seconds: -1 },
    { hold_guest_ids: [guest.id, guest.id.toUpperCase()] }, { erase_fields: ["phone", "phone"] }, { erase_fields: ["audit"] },
    { export_fields: ["passport"] }, { export_all: true }])("rejects unsupported rules %#", changes => {
      expect(guestPrivacyPolicySchema.safeParse({ ...policy, ...changes }).success).toBe(false);
    });
  it("rejects self-supplied guest targets, unchecked requests and ambiguous review evidence", () => {
    const request = { ...ids, operation: "ERASE", identityChecked: true };
    expect(guestPrivacyIntent.safeParse(request).success).toBe(true);
    expect(guestPrivacyIntent.safeParse({ ...request, identityChecked: false }).success).toBe(false);
    expect(guestPrivacyIntent.safeParse({ ...request, guestId: guest.id }).success).toBe(false);
    expect(guestPrivacyDecision.safeParse({ ...ids, decision: "APPROVE", reference: guest.email }).success).toBe(false);
  });
});
