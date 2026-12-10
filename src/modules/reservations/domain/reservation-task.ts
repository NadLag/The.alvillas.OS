import { z } from "zod";
import {
  reservationTaskConfigSchema,
  reservationTaskTemplateSchema,
  taskChecklistTemplateSchema,
  taskDueAnchorSchema,
  taskTypeSchema
} from "@/platform/config/rule-registry";
import { localizedText } from "@/i18n/content";
import { safeLocale } from "@/i18n/routing";
import { optionalGuestPhoneSchema } from "@/platform/notifications/whatsapp";
import { reservationSourceSchema, stayDateSchema, quoteSchema } from "./reservation";
export { reservationSourceSchema } from "./reservation";

const requiredText = (max: number) => z.string().trim().min(1).max(max);
const optionalText = (max: number) =>
  z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z.string().trim().max(max).optional()
  );
const optionalEmail = z.preprocess(
  (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
  z
    .string()
    .trim()
    .email()
    .max(320)
    .transform((value) => value.toLowerCase())
    .optional()
);


export {
  reservationTaskConfigSchema,
  reservationTaskTemplateSchema,
  taskChecklistTemplateSchema,
  taskDueAnchorSchema,
  taskTypeSchema
};

export type ReservationTaskTemplate = z.infer<typeof reservationTaskTemplateSchema>;
export type ReservationTaskConfig = z.infer<typeof reservationTaskConfigSchema>;

const dateStringSchema = stayDateSchema;

export const manualReservationInputSchema = z
  .object({
    propertyId: z.string().uuid(),
    guestName: requiredText(160),
    guestEmail: optionalEmail,
    guestPhone: optionalGuestPhoneSchema,
    guestPreferredLocale: z.enum(["en", "fr", "ar"]).optional(),
    source: reservationSourceSchema.default("MANUAL"),
    externalId: optionalText(160),
    checkIn: dateStringSchema,
    checkOut: dateStringSchema,
    adultCount: z.coerce.number().int().min(0).default(1),
    childCount: z.coerce.number().int().min(0).default(0),
    notes: optionalText(1000),
    quote: quoteSchema.optional(),
    idempotencyKey: z.string().uuid()
  })
  .superRefine((input, ctx) => {
    if (dateToUtc(input.checkOut).getTime() <= dateToUtc(input.checkIn).getTime()) {
      ctx.addIssue({
        code: "custom",
        path: ["checkOut"],
        message: "Check-out must be after check-in"
      });
    }
  });

export type ManualReservationInput = z.infer<typeof manualReservationInputSchema>;

export type ReservationSummary = {
  id: string;
  reference: string;
  propertyId: string;
  propertyName: string;
  city?: string;
  region?: string | null;
  guestName: string;
  source: z.infer<typeof reservationSourceSchema>;
  status: string;
  checkIn: Date;
  checkOut: Date;
  nights: number;
  conflictCount: number;
  createdAt: Date;
};

export type OperationTaskSummary = {
  id: string;
  propertyId: string;
  propertyName: string;
  reservationReference: string | null;
  guestName: string | null;
  type: z.infer<typeof taskTypeSchema>;
  state: string;
  priority: string;
  dueDate: Date;
  title: Record<string, string>;
  assignedToUserAccountId: string | null;
  completedByUserAccountId: string | null;
  completionIdempotencyKey: string | null;
  completedAt: Date | null;
  createdAt: Date;
  city?: string;
  region?: string | null;
  assignedToPersonId?: string | null;
};

export type OperationTaskChecklistItemSummary = {
  id: string;
  key: string;
  label: Record<string, string>;
  completedAt: Date | null;
};

export type FieldTaskSummary = OperationTaskSummary & {
  checklistItems: OperationTaskChecklistItemSummary[];
};

type FieldTaskProperty = { addressLine1: string; addressLine2: string | null; city: string; timezone: string };

export function fieldTaskPropertyDetails(property: FieldTaskProperty) {
  return {
    propertyAddress: [property.addressLine1, property.addressLine2, property.city].filter(Boolean).join(", "),
    propertyTimezone: property.timezone
  };
}

export type FieldTaskDetail = FieldTaskSummary & ReturnType<typeof fieldTaskPropertyDetails>;

export type ManualReservationResult = {
  reservation: ReservationSummary;
  tasks: OperationTaskSummary[];
  conflictCount: number;
  idempotent: boolean;
};

export function dateToUtc(value: string): Date {
  return new Date(`${value}T00:00:00.000Z`);
}

export function nightsBetween(checkIn: string, checkOut: string): number {
  const milliseconds = dateToUtc(checkOut).getTime() - dateToUtc(checkIn).getTime();
  return Math.round(milliseconds / 86_400_000);
}

export function localizedTaskTitle(
  title: Record<string, string>,
  locale: string
): string {
  return localizedText(title, safeLocale(locale));
}

export function localizedChecklistLabel(
  label: Record<string, string>,
  locale: string
): string {
  return localizedText(label, safeLocale(locale));
}

export const completeTaskInputSchema = z.object({
  taskId: z.string().uuid(),
  idempotencyKey: z.string().uuid(),
  checklistItemIds: z.array(z.string().uuid()).min(1).max(50),
  note: optionalText(1000)
});

export type CompleteTaskInput = z.infer<typeof completeTaskInputSchema>;
