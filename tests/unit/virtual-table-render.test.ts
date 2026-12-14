import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DataTable } from "@/design-system/data-table";
import en from "../../messages/en.json";

describe("virtualized directory server render", () => {
  it.each([0, 1, 500, 1000])("renders the count and headings before measuring %i rows", (count) => {
    const labels = en.DesignSystem.dataTable;
    const entries = Array.from({ length: count }, (_, id) => ({ id: String(id), name: "Private property " + id }));
    const reads: string[] = [];
    const rows = new Proxy(entries, {
      get(target, key, receiver): unknown {
        if (typeof key === "string" && /^\d+$/u.test(key)) reads.push(key);
        return Reflect.get(target, key, receiver);
      },
    });
    const html = renderToStaticMarkup(createElement(DataTable<(typeof entries)[number]>, {
      rows, labels, storageKey: "properties",
      columns: [{ id: "name", header: labels.property, value: row => row.name }],
    }));
    expect(html).toContain(count + " " + labels.rows);
    expect(html).toContain(labels.property);
    expect(html).toContain(labels.exportCsv);
    expect(html.includes("data-table-empty")).toBe(count === 0);
    expect(html).not.toContain("Private property");
    expect(reads).toEqual([]);
  });
});
