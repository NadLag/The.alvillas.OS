import en from "../../../messages/en.json" with {type:"json"};
import fr from "../../../messages/fr.json" with {type:"json"};
import ar from "../../../messages/ar.json" with {type:"json"};
import type {AppLocale} from "@/i18n/routing";
import type {EmailProvider} from "@/platform/providers";
import {jsonbFingerprint} from "@/platform/http/command-fingerprint";
import {escapeHtml} from "@/platform/encoding/html";
import {onboardingOwnerDeliverySourceSchema} from "@/modules/onboarding/domain/onboarding-owner-delivery";
import {renderEmailDocument} from "./email-layout";

const catalogs={en,fr,ar};
type OriginalEmail=Pick<Parameters<EmailProvider["send"]>[0],"to"|"subject"|"html"|"text"|"locale"|"template">;

export function onboardingOwnerPackageAttachmentFilename(locale: AppLocale): string {
  return `owner-package-${locale}.pdf`;
}

/** Generate every approved original; delivery selects the actual owner's configured language without fallback. */
export function renderOnboardingOwnerPackageEmails(raw: unknown) {
  const source = onboardingOwnerDeliverySourceSchema.parse(raw);
  const variants: OriginalEmail[] = source.policy.locales.map(locale => {
    const {emailTemplates, OnboardingWizard} = catalogs[locale];
    const labels = emailTemplates.ownerPackage;
    const subject = labels.subject.replace("{property}", () => source.propertyName.replace(/[\r\n\u2028\u2029]+/gu, " "));
    const greeting = labels.greeting.replace("{owner}", () => source.ownerName);
    const attachments = source.documents.map(document => ({
      label: OnboardingWizard.languages[document.locale],
      filename: onboardingOwnerPackageAttachmentFilename(document.locale),
    }));
    const attachmentLines = attachments.map(({label, filename}) => `- ${label} (${filename})`);
    const text = [greeting, labels.body, attachmentLines.join("\n"), labels.footer].join("\n\n");
    const attachmentItems = attachments.map(({label, filename}) =>
      `<li>${escapeHtml(label)} (<bdi dir="ltr">${escapeHtml(filename)}</bdi>)</li>`,
    );
    const content = `<p>${escapeHtml(greeting)}</p><p>${escapeHtml(labels.body)}</p><ul>${attachmentItems.join("")}</ul><p>${escapeHtml(labels.footer)}</p>`;
    const html = renderEmailDocument(locale, subject, content);
    return {to: source.ownerEmail, subject, text, html, locale, template: "onboarding.owner_package"};
  });
  const selected = variants.find(row => row.locale === source.ownerLocale);
  if (!selected) throw Error("Approved original owner email language required");
  return {source, variants, selected, fingerprint: jsonbFingerprint({source, variants})};
}
