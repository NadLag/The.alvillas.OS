import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { notFound } from "next/navigation";
import { describe, expect, it } from "vitest";
import en from "../../messages/en.json";
import fr from "../../messages/fr.json";
import ar from "../../messages/ar.json";
import { handleStatementError, StatementUnavailable } from "@/app/[locale]/app/owner-portal/properties/[propertyId]/statement-unavailable";
import { OwnerPortalAuthorizationError, OwnerPortalNotFoundError } from "@/modules/owner-portal/application/owner-portal-service";
import { LedgerCalendarConfigurationError } from "@/platform/ledger/ledger-calendar-repository";

describe("owner statement availability", () => {
  it("handles only missing calendar configuration, preserving concealed access and unexpected failures", () => {
    expect.assertions(4);
    expect(handleStatementError(new LedgerCalendarConfigurationError())).toBeNull();
    for (const error of [new OwnerPortalNotFoundError(), new OwnerPortalAuthorizationError()]) {
      try { notFound(); } catch (missing) {
        if (!(missing instanceof Error)) throw missing;
        expect(() => handleStatementError(error)).toThrow(missing);
      }
    }
    const unexpected = new Error(new LedgerCalendarConfigurationError().message);
    expect(() => handleStatementError(unexpected)).toThrow(unexpected);
  });

  it.each(["en", "fr", "ar"] as const)("keeps %s navigation available without presenting empty or zero balances", locale => {
    const messages = { en, fr, ar }[locale];
    const html = renderToStaticMarkup(createElement(NextIntlClientProvider, {
      locale, messages, timeZone: "UTC",
      children: createElement(StatementUnavailable, { locale, propertyId: "property" })
    }));
    expect(html).toContain(messages.OwnerPortal.statementUnavailable);
    expect(html).toContain(messages.OwnerPortal.statementDatesUnavailable);
    expect(html).toContain('role="status"');
    expect(html).toContain(`href="/${locale}/app/owner-portal"`);
    expect(html).not.toContain(messages.OwnerPortal.emptyStatement);
    expect(html).not.toContain("data-amount");
    expect(html).not.toContain("ledger_calendar_configuration_unavailable");
  });
});
