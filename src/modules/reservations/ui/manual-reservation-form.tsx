"use client";

import { useActionState, useMemo } from "react";
import { z } from "zod";
import { useTranslations } from "next-intl";
import { optionalGuestPhoneSchema } from "@/platform/notifications/whatsapp";
import { useServerActionValidation, useZodForm } from "@/design-system/forms";
import { createManualReservationAction, type ReservationFormState } from "@/modules/reservations/application/reservation-actions";
import { messageForState, type FormLabels } from "./reservation-form-messages";

type ReservationLabels = FormLabels & {
  property: string;
  noProperties: string;
  guestName: string;
  guestEmail: string;
  source: string;
  externalId: string;
  sources: Record<string, string>;
  checkIn: string;
  checkOut: string;
  adultCount: string;
  childCount: string;
  notes: string;
  saveReservation: string;
};

type PropertyOption = {
  id: string;
  name: string;
  city: string;
};

const initialReservationFormState: ReservationFormState = { status: "idle" };

function fieldError(state: ReservationFormState, field: string): string | null {
  return state.fieldErrors?.[field]?.[0] ?? null;
}

function ErrorText({ children, testId }: { children: string | null; testId: string }) {
  if (!children) {
    return null;
  }

  return (
    <p className="field-error" data-testid={testId}>
      {children}
    </p>
  );
}

function firstClientError(error: unknown): string | null {
  return typeof error === "object" && error !== null && "message" in error
    ? String(error.message)
    : null;
}

export function ManualReservationForm({
  locale,
  labels,
  properties,
  idempotencyKey
}: {
  locale: string;
  labels: ReservationLabels;
  properties: PropertyOption[];
  idempotencyKey: string;
}) {
  const whatsapp = useTranslations("Whatsapp");
  const management = useTranslations("ReservationManagement");
  const schema = useMemo(
    () =>
      z.object({
        amount: z.string().regex(/^(?:|(?:0|[1-9]\d*)(?:\.\d{1,2})?)$/u, labels.validation).optional(),
        currency: z.string().regex(/^(?:|[A-Z]{3})$/u, labels.validation).optional(),
        adultCount: z.coerce.number().min(0, labels.validation),
        checkIn: z.string().trim().min(1, labels.validation),
        checkOut: z.string().trim().min(1, labels.validation),
        childCount: z.coerce.number().min(0, labels.validation),
        externalId: z.string().optional(),
        guestEmail: z.string().trim().email(labels.validation).or(z.literal("")),
        guestPhone: optionalGuestPhoneSchema,
        guestPreferredLocale: z.enum(["en", "fr", "ar"]),
        guestName: z.string().trim().min(1, labels.validation),
        notes: z.string().optional(),
        propertyId: z.string().trim().min(1, labels.validation),
        source: z.enum(["MANUAL", "DIRECT", "AGENCY", "AIRBNB", "BOOKING", "VRBO"])
      }),
    [labels.validation]
  );
  const form = useZodForm(schema, {
    defaultValues: {
      adultCount: 2,
      checkIn: "",
      checkOut: "",
      childCount: 0,
      externalId: "",
      guestEmail: "",
      guestPhone: "",
      guestPreferredLocale: "fr",
      guestName: "",
      notes: "",
      source: "MANUAL"
    }
  });
  const [state, formAction, pending] = useActionState(
    createManualReservationAction.bind(null, locale),
    initialReservationFormState
  );
  const validateSubmit = useServerActionValidation(form, formAction);
  const message = messageForState(state, labels);
  const hasProperties = properties.length > 0;

  return (
    <form
      className="resource-form"
      action={formAction}
      data-testid="reservation-create-form"
      onSubmit={validateSubmit}
    >
      <input name="idempotencyKey" type="hidden" value={idempotencyKey} />
      <label className="field">
        <span>{labels.property}</span>
        <select
          data-testid="reservation-property"
          defaultValue={properties[0]?.id ?? ""}
          required
          disabled={!hasProperties}
          {...form.register("propertyId")}
        >
          {properties.map((property) => (
            <option key={property.id} label={`${property.name} - ${property.city}`} value={property.id}>
              {property.name} - {property.city}
            </option>
          ))}
        </select>
        {!hasProperties ? <p className="field-hint">{labels.noProperties}</p> : null}
        <ErrorText testId="reservation-property-error">
          {firstClientError(form.formState.errors.propertyId) ?? fieldError(state, "propertyId")}
        </ErrorText>
      </label>
      <label className="field">
        <span>{labels.guestName}</span>
        <input data-testid="reservation-guest-name" required {...form.register("guestName")} />
        <ErrorText testId="reservation-guest-name-error">
          {firstClientError(form.formState.errors.guestName) ?? fieldError(state, "guestName")}
        </ErrorText>
      </label>
      <label className="field">
        <span>{labels.guestEmail}</span>
        <input autoComplete="email" data-testid="reservation-guest-email" type="email" {...form.register("guestEmail")} />
        <ErrorText testId="reservation-guest-email-error">
          {firstClientError(form.formState.errors.guestEmail) ?? fieldError(state, "guestEmail")}
        </ErrorText>
      </label>
      <label className="field">
        <span>{whatsapp("guestPhone")}</span>
        <input type="tel" autoComplete="tel" data-testid="reservation-guest-phone" aria-describedby="guest-phone-hint" {...form.register("guestPhone")} />
        <small id="guest-phone-hint">{whatsapp("phoneHint")}</small>
        {form.formState.errors.guestPhone || fieldError(state, "guestPhone") ? <span role="alert">{labels.validation}</span> : null}
      </label>
      <label className="field"><span>{whatsapp("language")}</span>
        <select data-testid="reservation-guest-locale" {...form.register("guestPreferredLocale")}>
          {(["en", "fr", "ar"] as const).map((language) => <option key={language} value={language}>{whatsapp(`languages.${language}`)}</option>)}
        </select>
      </label>
      <div className="form-grid two">
        <label className="field">
          <span>{labels.source}</span>
          <select data-testid="reservation-source" required {...form.register("source")}>
            {Object.entries(labels.sources).map(([value, label]) => (
              <option key={value} label={label} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>{labels.externalId}</span>
          <input data-testid="reservation-external-id" {...form.register("externalId")} />
          <ErrorText testId="reservation-external-id-error">{fieldError(state, "externalId")}</ErrorText>
        </label>
      </div>
      <div className="form-grid two">
        <label className="field">
          <span>{labels.checkIn}</span>
          <input data-testid="reservation-check-in" required type="date" {...form.register("checkIn")} />
          <ErrorText testId="reservation-check-in-error">
            {firstClientError(form.formState.errors.checkIn) ?? fieldError(state, "checkIn")}
          </ErrorText>
        </label>
        <label className="field">
          <span>{labels.checkOut}</span>
          <input data-testid="reservation-check-out" required type="date" {...form.register("checkOut")} />
          <ErrorText testId="reservation-check-out-error">
            {firstClientError(form.formState.errors.checkOut) ?? fieldError(state, "checkOut")}
          </ErrorText>
        </label>
      </div>
      <div className="form-grid two">
        <label className="field">
          <span>{labels.adultCount}</span>
          <input data-testid="reservation-adults" type="number" min={0} {...form.register("adultCount")} />
        </label>
        <label className="field">
          <span>{labels.childCount}</span>
          <input data-testid="reservation-children" type="number" min={0} {...form.register("childCount")} />
        </label>
      </div>
      <label className="field">
        <span>{labels.notes}</span>
        <textarea rows={3} {...form.register("notes")} />
      </label>
      <div className="form-grid two"><label className="field"><span>{management("amountOptional")}</span><input inputMode="decimal" {...form.register("amount")} /></label><label className="field"><span>{management("currency")}</span><input minLength={3} maxLength={3} {...form.register("currency")} /></label></div>
      {message ? (
        <p className="form-error" data-testid="reservation-form-error" role="alert">
          {message}
        </p>
      ) : null}
      <button
        className="primary-button"
        data-testid="reservation-submit"
        disabled={pending || !hasProperties}
        type="submit"
      >
        {pending ? labels.saving : labels.saveReservation}
      </button>
    </form>
  );
}
