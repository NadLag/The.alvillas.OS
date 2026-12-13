import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { registerPayoutMethodSchema } from "@/modules/core/domain/owner-property";
import { canRegisterOwnerPayoutMethod } from "@/modules/core/application/core-service";
import type { AuthAssignment } from "@/platform/authz/authorize";

const organizationId = randomUUID(), ownerId = randomUUID(), actorId = randomUUID();
const scope = { organizationId, scopeType: "owner" as const, scopeId: ownerId };
const owner = {scope, permissions: new Set(["owner:view","owner:edit"])};
const finance = {scope, permissions: new Set(["financial_transaction:view","financial_transaction:create"])};
function allowed(...assignments: AuthAssignment[]) {
  return canRegisterOwnerPayoutMethod({organizationId, actorId, authContext: {
    organizationId, userAccountId: actorId,
    permissions: new Set(assignments.flatMap(row => [...row.permissions])),
    assignments, scopes: assignments.map(row => row.scope)
  }}, ownerId);
}

describe("owner payout instructions", () => {
  it("requires independent owner administration and unconditional financial authority over this owner", () => {
    expect(allowed(owner, finance)).toBe(true);
    expect(allowed(owner)).toBe(false);
    expect(allowed(finance)).toBe(false);
    for (const entry of [owner, finance]) {
      const other = entry === owner ? finance : owner;
      expect(allowed(other, {...entry, scope: {...scope, scopeId: randomUUID()}})).toBe(false);
      expect(allowed(other, {...entry, scope: {...scope, scopeType: "property"}})).toBe(false);
      expect(allowed(other, {...entry, scope: {organizationId, scopeType:"owner"}})).toBe(false);
      expect(allowed(other, {...entry, scope: {...scope, scopeType:"financial_record"}})).toBe(false);
      expect(allowed(other, {...entry, conditions: {assignedToMe: true}})).toBe(false);
      expect(allowed(other, {...entry, validTo: new Date(0)})).toBe(false);
    }
  });

  const command = {ownerId, commandId: randomUUID(), confirmed: true, method: {
    label: "Bénéficiaire", methodType: "BANK_TRANSFER", accountHolderName: "المالك",
    detailsPlaintext: "Fictional bank instruction", currency: " mad ", countryCode: "ma"
  }};
  it("normalizes explicit recipient codes and accepts multilingual beneficiary names", () => {
    expect(registerPayoutMethodSchema.parse(command).method).toEqual({...command.method,currency:"MAD",countryCode:"MA"});
  });
  it("rejects destination replacement, missing confirmation, misleading labels and invalid codes", () => {
    for (const changes of [{label:" "},{label:"hidden\u202edirection"},{detailsPlaintext:" "},{methodType:undefined},
      {isDefault:true},{id:randomUUID()},{currency:"123"},{countryCode:"Ø1"},{currency:undefined},{countryCode:undefined}]) {
      expect(registerPayoutMethodSchema.safeParse({...command,method:{...command.method,...changes}}).success).toBe(false);
    }
    for (const changes of [{confirmed:false},{confirmed:undefined},{ownerId:""},{commandId:""},{payoutId:randomUUID()}]) {
      expect(registerPayoutMethodSchema.safeParse({...command,...changes}).success).toBe(false);
    }
  });
});
