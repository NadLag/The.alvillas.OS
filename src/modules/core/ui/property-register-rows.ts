import type { PropertyDirectoryEntry } from "@/modules/core/domain/owner-property";

export type PropertyRegisterRow = {
  id: string;
  name: string;
  meta: string;
  status: string;
};

export function propertyRegisterRows(
  properties: readonly PropertyDirectoryEntry[],
  location: (city: string, propertyType: string) => string,
  status: (value: PropertyDirectoryEntry["status"]) => string
): PropertyRegisterRow[] {
  // These strings belong only to this render's locale and authorized rows.
  const locations = new Map<string, string>();
  const statuses = new Map<PropertyDirectoryEntry["status"], string>();
  return properties.map((property) => {
    const key = JSON.stringify([property.city, property.propertyType]);
    let meta = locations.get(key);
    if (meta === undefined) {
      meta = location(property.city, property.propertyType);
      locations.set(key, meta);
    }
    let label = statuses.get(property.status);
    if (label === undefined) {
      label = status(property.status);
      statuses.set(property.status, label);
    }
    return { id: property.id, name: property.name, meta, status: label };
  });
}
