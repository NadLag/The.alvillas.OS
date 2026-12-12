import { z } from "zod";
import { configSlugSchema } from "@/platform/config/identifiers";
import { taxCategoryPolicySchema } from "@/platform/config/tax-hook-policy";

const id = z.uuid().transform(value => value.toLowerCase());
const instant = z.iso.datetime({ offset: true });
const context = { occurredAt: instant };

export const taxHookInputSchema = z.discriminatedUnion("kind", [
  z.object({ ...context, kind: z.literal("PROPERTY"), propertyId: id }).strict(),
  z.object({ ...context, kind: z.literal("SERVICE"), propertyId: id.nullable(), serviceKey: configSlugSchema }).strict(),
  z.object({ ...context, kind: z.literal("TRANSACTION"), propertyId: id.nullable(), transactionType: configSlugSchema }).strict()
]);

export type TaxHookContext = z.infer<typeof taxHookInputSchema>;

export const taxHookLookupResultSchema = z.object({
  status: z.enum(["MATCHED", "NO_MATCH", "NO_POLICY", "DEFERRED"]),
  source: z.object({ id, version: z.number().int().positive(), effectiveFrom: instant, effectiveTo: instant.nullable() }).nullable(),
  context: taxHookInputSchema,
  categories: z.array(taxCategoryPolicySchema),
  rates: z.array(z.object({ key: configSlugSchema, amount: z.string().regex(/^(?:0|[1-9]\d{0,15})(?:\.\d{1,2})?$/u).nullable(),
    currency: z.string().regex(/^[A-Z]{3}$/u).nullable(), rateBps: z.number().int().min(0).max(10000).nullable() })),
  rules: z.array(z.object({ categoryKey: configSlugSchema, rateKey: configSlugSchema })),
  assessedLiability: z.null()
});
