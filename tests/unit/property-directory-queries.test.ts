import { beforeEach, describe, expect, it, vi } from "vitest";
import PropertiesPage from "@/app/[locale]/app/properties/page";
import type { CoreActorContext } from "@/modules/core/application/core-access";
import { permissionKey } from "@/platform/authz/authorize";

const directory = vi.hoisted(() => ({
  actorFromSession: vi.fn(),
  organizationFromSession: vi.fn(),
  listGeography: vi.fn(),
  listOwners: vi.fn(),
  listOwnerChoices: vi.fn(),
  listProperties: vi.fn()
}));

vi.mock("server-only", () => ({}));
vi.mock("next-intl/server", () => ({
  getTranslations: () => Promise.resolve((key: string) => key),
  setRequestLocale: vi.fn()
}));
vi.mock("@/platform/auth/session", () => ({ auth: () => Promise.resolve(null) }));
vi.mock("@/modules/core/application/core-access", () => ({
  coreActorContextFromSession: directory.actorFromSession
}));
vi.mock("@/modules/core/application/core-service", () => ({
  CoreAuthorizationError: class extends Error {},
  listOwners: directory.listOwners,
  listOwnerChoices: directory.listOwnerChoices,
  listProperties: directory.listProperties
}));
vi.mock("@/modules/organization/application/organization-access", () => ({
  organizationActorContextFromSession: directory.organizationFromSession
}));
vi.mock("@/modules/organization/application/geography-service", () => ({
  listGeography: directory.listGeography
}));

const organizationId = "03e89589-2809-475c-b0b2-d84473f67d70";
const actorId = "aabe3628-51fe-40cc-967e-0380ee57c83c";
const personId = "83cbe9ed-0562-4f51-861e-67f981132bfe";
const propertyRead = permissionKey("property", "view");
const propertyCreate = permissionKey("property", "create");
const ownerRead = permissionKey("owner", "view");

function actorWith(...permissions: string[]): CoreActorContext {
  return {
    organizationId,
    actorId,
    authContext: {
      organizationId,
      personId,
      permissions: new Set([propertyRead, ...permissions]),
      scopes: [{ organizationId }]
    }
  };
}

describe("property directory reads", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    directory.listProperties.mockResolvedValue([]);
    directory.listOwnerChoices.mockResolvedValue([]);
    directory.organizationFromSession.mockResolvedValue({ organizationId, actorId });
    directory.listGeography.mockResolvedValue({ cities: [], regions: [] });
  });

  it.each([ownerRead, propertyCreate])("skips creation lookups for a directory reader with only %s", async (permission) => {
    const actor = actorWith(permission);
    directory.actorFromSession.mockResolvedValue(actor);

    await PropertiesPage({ params: Promise.resolve({ locale: "en" }) });

    expect(directory.listProperties).toHaveBeenCalledExactlyOnceWith(actor);
    expect(directory.listOwners).not.toHaveBeenCalled();
    expect(directory.listOwnerChoices).not.toHaveBeenCalled();
    expect(directory.organizationFromSession).not.toHaveBeenCalled();
    expect(directory.listGeography).not.toHaveBeenCalled();
  });

  it("loads scoped owner and geography choices for the permitted create form", async () => {
    const actor = actorWith(ownerRead, propertyCreate);
    directory.actorFromSession.mockResolvedValue(actor);

    await PropertiesPage({ params: Promise.resolve({ locale: "fr" }) });

    expect(directory.listProperties).toHaveBeenCalledExactlyOnceWith(actor);
    expect(directory.listOwnerChoices).toHaveBeenCalledExactlyOnceWith(actor);
    expect(directory.listOwners).not.toHaveBeenCalled();
    expect(directory.actorFromSession).toHaveBeenCalledTimes(1);
    expect(directory.organizationFromSession).not.toHaveBeenCalled();
    expect(directory.listGeography).toHaveBeenCalledExactlyOnceWith({ ...actor, personId });
  });

  it("does not load geography without a verified person", async () => {
    const actor = actorWith(ownerRead, propertyCreate);
    delete actor.authContext.personId;
    directory.actorFromSession.mockResolvedValue(actor);

    await PropertiesPage({ params: Promise.resolve({ locale: "ar" }) });

    expect(directory.listProperties).toHaveBeenCalledExactlyOnceWith(actor);
    expect(directory.organizationFromSession).not.toHaveBeenCalled();
    expect(directory.listGeography).not.toHaveBeenCalled();
  });
});
