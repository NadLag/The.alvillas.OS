import { describe, expect, it, vi } from "vitest";
import type { PropertyDirectoryEntry } from "@/modules/core/domain/owner-property";
import { propertyRegisterRows } from "@/modules/core/ui/property-register-rows";

describe("property directory rendering", () => {
  it("sends each property ID once and formats each distinct label once per render", () => {
    const properties: PropertyDirectoryEntry[] = Array.from({ length: 500 }, (_, i) => ({
      id: "03e89589-2809-475c-b0b2-" + String(i).padStart(12, "0"),
      city: i % 2 ? "A-B" : "A", propertyType: i % 2 ? "C" : "B-C",
      name: "Fictional villa " + i, regionId: null, cityId: "private-city-id",
      status: i % 3 ? "ACTIVE" : "DRAFT"
    }));
    const location = vi.fn((city: string, type: string) => city + " / " + type);
    const status = vi.fn((state: string) => "EN " + state);
    const rows = propertyRegisterRows(properties, location, status);
    expect(location).toHaveBeenCalledTimes(2);
    expect(status).toHaveBeenCalledTimes(2);
    expect(rows).toEqual(properties.map(p => ({
      id: p.id, name: p.name, meta: p.city + " / " + p.propertyType, status: "EN " + p.status
    })));
    expect(JSON.stringify(rows)).not.toContain("private-city-id");
    const fresh = propertyRegisterRows(properties, (city, type) => type + " / " + city, state => "FR " + state);
    expect(fresh[1]).toEqual({ ...rows[1], meta: "C / A-B", status: "FR ACTIVE" });
    expect(rows[1].status).toBe("EN ACTIVE");
  });
});
