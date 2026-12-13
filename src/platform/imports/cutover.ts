import { z } from "zod";
import { propertyInputSchema, propertySharesSchema } from "@/modules/core/domain/owner-property";
import { countedStockQuantitySchema } from "@/modules/inventory/domain/stocktake";
import { supplierPriceListPolicySchema } from "@/platform/config/supplier-price-list-policy";
import { commandFingerprint } from "@/platform/http/command-fingerprint";
import { Money } from "@/platform/money/money";
import { csvTable } from "./csv";

const uuid = z.uuid().transform(v => v.toLowerCase());
const reference = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/u);
const amount = z.string().regex(/^(?:0|[1-9]\d{0,15})(?:\.\d{1,2})?$/u);
const currency = z.string().regex(/^[A-Z]{3}$/u);
const count = z.string().regex(/^(?:0|[1-9]\d{0,8})$/u);
const bool = z.enum(["true", "false"]).transform(v => v === "true");
const source = { organization_id: uuid, source_id: reference };
const properties = z.strictObject({
  ...source, owner_id: uuid, name: z.string(), address: z.string(), city_id: uuid, country: z.string().regex(/^[A-Z]{2}$/u),
  timezone: z.string().min(1), property_type: z.string(), bedrooms: count, bathrooms: count, living_spaces: count,
  max_guests: count, parking_spaces: count, has_pool: bool, has_garden: bool
});
const ownership = z.strictObject({
  ...source, property_source: reference, owner_id: uuid, share_bps: count, is_primary: bool
});
const openings = z.strictObject({
  ...source, account_id: uuid, kind: z.enum(["BANK", "WALLET", "OWNER", "COUNTERPART"]),
  property_source: reference.or(z.literal("")), party_id: uuid.or(z.literal("")),
  side: z.enum(["CREDIT", "DEBIT"]), currency, amount
});
const stock = z.strictObject({
  ...source, item_id: uuid, location_id: uuid, usable: countedStockQuantitySchema, damaged: countedStockQuantitySchema
});
const prices = z.strictObject({
  ...source, supplier_id: uuid, expected_version: count, effective_on: z.iso.date(), currency,
  code: z.string(), name: z.string(), unit: z.string(), amount
});
export const cutoverSource = z.strictObject({
  manifest: z.strictObject({
    organizationId: uuid, batch: reference, asOf: z.iso.datetime(), reason: z.string().trim().min(6).max(500),
    properties: z.number().int().nonnegative(), ownership: z.number().int().nonnegative(), stockRows: z.number().int().nonnegative(),
    usable: z.string().regex(/^\d+$/u), damaged: z.string().regex(/^\d+$/u),
    prices: z.number().int().nonnegative(), openingRows: z.number().int().nonnegative(),
    controls: z.array(z.strictObject({currency, debit: amount, credit: amount}))
  }),
  properties: z.string(), ownership: z.string(), openings: z.string(), stock: z.string(), prices: z.string()
});
export type CutoverSource = z.infer<typeof cutoverSource>;
export const cutoverHeaders = {
  properties: Object.keys(properties.shape).join(","),
  ownership: Object.keys(ownership.shape).join(","),
  openings: Object.keys(openings.shape).join(","),
  stock: Object.keys(stock.shape).join(","),
  prices: Object.keys(prices.shape).join(",")
};
export class CutoverInputError extends Error {
  constructor(readonly file: string, readonly row?: number) {super("Invalid migration input");}
}

function rows<S extends z.ZodRawShape>(key: Exclude<keyof CutoverSource, "manifest">, schema: z.ZodObject<S>, packet: CutoverSource) {
  const fail = (row?: number): never => { throw new CutoverInputError(key, row); };
  let table;
  try { table = csvTable(packet[key], {maxRows: 5001, allowEmptyRows: true}); }
  catch { return fail(); }
  if (table.columns.length !== Object.keys(schema.shape).length ||
      table.columns.some(column=>!Object.hasOwn(schema.shape,column))) fail(1);
  const seen = new Set<string>();
  return table.records.map((raw, index) => {
    const result = schema.safeParse(raw);
    if (!result.success || raw.organization_id.toLowerCase() !== packet.manifest.organizationId ||
        seen.has(raw.source_id) || Object.values(raw).some(v => v.includes("\0") || v.includes("\uFFFD"))) return fail(index + 2);
    seen.add(raw.source_id);
    return result.data;
  });
}

/** All totals come from a separate operator control sheet. Never fill missing controls from the source export. */
export function planCutover(input: unknown) {
  const parsed = cutoverSource.safeParse(input);
  if (!parsed.success) throw new CutoverInputError("manifest");
  const packet = parsed.data, {manifest} = packet;
  const owners = rows("ownership", ownership, packet);
  if (owners.length !== manifest.ownership) throw new CutoverInputError("manifest");
  const byProperty = new Map<string, typeof owners>();
  for (const owner of owners) {
    const group = byProperty.get(owner.property_source) ?? [];
    group.push(owner);
    byProperty.set(owner.property_source,group);
  }
  const villas = rows("properties", properties, packet).map((v, i) => {
    try {
      new Intl.DateTimeFormat("en", { timeZone: v.timezone });
      const property = propertyInputSchema.parse({
        ownerId: v.owner_id, cityId: v.city_id, name: v.name, addressLine1: v.address, countryCode: v.country,
        timezone: v.timezone, propertyType: v.property_type, bedrooms: v.bedrooms, bathrooms: v.bathrooms,
        livingSpaces: v.living_spaces, maxGuests: v.max_guests, parkingSpaces: v.parking_spaces,
        hasPool: v.has_pool, hasGarden: v.has_garden, status: "DRAFT"
      });
      const shares = (byProperty.get(v.source_id) ?? []).map(s => ({
        ownerId:s.owner_id, shareBps:Number(s.share_bps), isPrimary:s.is_primary
      }));
      const valid = propertySharesSchema.safeParse({shares});
      if (!valid.success || shares.find(s=>s.isPrimary)?.ownerId!==v.owner_id) throw new CutoverInputError("ownership");
      return {key: v.source_id, property, shares};
    } catch (error) {
      if (error instanceof CutoverInputError) throw error;
      throw new CutoverInputError("properties", i+2);
    }
  });
  if (byProperty.size!==villas.length) throw new CutoverInputError("ownership");
  const lines = rows("openings", openings, packet);
  const totals = new Map<string, {DEBIT: Money; CREDIT: Money}>();
  const accounts = new Set<string>();
  for (const [index, line] of lines.entries()) {
    const value = Money.of(line.amount, line.currency);
    const key = JSON.stringify([line.currency,line.account_id,line.party_id,line.property_source]);
    if (accounts.has(key) || !value.amount.gt(0) || (line.kind==="OWNER") !== Boolean(line.property_source) ||
        (line.kind==="OWNER" || line.kind==="WALLET") !== Boolean(line.party_id) ||
        (line.kind==="OWNER" && !byProperty.get(line.property_source)?.some(o=>o.owner_id===line.party_id))) {
      throw new CutoverInputError("openings", index+2);
    }
    accounts.add(key);
    const sum = totals.get(line.currency) ?? {DEBIT: Money.zero(line.currency), CREDIT: Money.zero(line.currency)};
    sum[line.side] = sum[line.side].add(value);
    totals.set(line.currency, sum);
  }
  const inventory = rows("stock", stock, packet);
  const units = inventory.reduce((t,row) => ({usable:t.usable+BigInt(row.usable),damaged:t.damaged+BigInt(row.damaged)}), {usable:0n,damaged:0n});
  const tariffs = rows("prices", prices, packet);
  if (!lines.length && !villas.length && !inventory.length && !tariffs.length) throw new CutoverInputError("manifest");
  if (villas.length!==manifest.properties || lines.length!==manifest.openingRows || tariffs.length!==manifest.prices ||
      inventory.length!==manifest.stockRows || units.usable!==BigInt(manifest.usable) || units.damaged!==BigInt(manifest.damaged) ||
      totals.size!==manifest.controls.length || new Set(manifest.controls.map(c=>c.currency)).size!==totals.size) throw new CutoverInputError("manifest");
  for (const control of manifest.controls) {
    const t = totals.get(control.currency);
    if (!t || !t.CREDIT.equals(t.DEBIT) || !t.CREDIT.equals(Money.of(control.credit,control.currency)) ||
        !t.DEBIT.equals(Money.of(control.debit,control.currency))) throw new CutoverInputError("openings");
  }
  if (new Set(inventory.map(v => v.item_id+":"+v.location_id)).size!==inventory.length ||
      inventory.some(row=>BigInt(row.usable)+BigInt(row.damaged)===0n ||
        !countedStockQuantitySchema.safeParse(String(BigInt(row.usable)+BigInt(row.damaged))).success)) throw new CutoverInputError("stock");
  const grouped = new Map<string, typeof tariffs>();
  for (const line of tariffs) {
    const group = grouped.get(line.supplier_id) ?? [];
    group.push(line);
    grouped.set(line.supplier_id, group);
  }
  const priceLists = Array.from(grouped, ([supplierId, group]) => {
    const first = group[0];
    const list = supplierPriceListPolicySchema.safeParse({currency:first.currency, items:group.map(({code,name,unit,amount})=>({code,name,unit,amount}))});
    if (!list.success || group.some(row=>row.currency!==first.currency || row.expected_version!==first.expected_version || row.effective_on!==first.effective_on)) throw new CutoverInputError("prices");
    return {supplierId, effectiveOn:first.effective_on, expectedVersion:Number(first.expected_version), priceList:list.data, reason:manifest.reason};
  });
  return { manifest, villas, inventory, priceLists, lines, digest:commandFingerprint(packet) };
}
