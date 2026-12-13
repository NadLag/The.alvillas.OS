import type { Metadata } from "next";
import { NextIntlClientProvider } from "next-intl";
import { getMessages, getTranslations, setRequestLocale } from "next-intl/server";
import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import { WorkspaceMessages } from "./workspace-messages";
import { defaultTimeZone } from "@/i18n/format";
import { localeDirection, routing, type AppLocale } from "@/i18n/routing";

export type LocaleDocumentProps = Readonly<{
  children: ReactNode;
  params: Promise<{ locale: string }>;
}>;

export async function generateMetadata({ params }: Pick<LocaleDocumentProps, "params">): Promise<Metadata> {
  const { locale } = await params;
  const appLocale = routing.locales.includes(locale as AppLocale) ? (locale as AppLocale) : routing.defaultLocale;
  const t = await getTranslations({ locale: appLocale, namespace: "Metadata" });
  return { title: t("title"), description: t("description") };
}

export function generateStaticParams() {
  return routing.locales.map(locale => ({ locale }));
}

export async function LocaleDocument({ children, params, messageScopes }: LocaleDocumentProps & {
  messageScopes?: readonly string[];
}) {
  const { locale } = await params;
  if (!routing.locales.includes(locale as AppLocale)) notFound();

  const appLocale = locale as AppLocale;
  setRequestLocale(appLocale);
  const content = <main className="shell">{children}</main>;
  let localized;
  if (messageScopes) {
    const messages = await getMessages({ locale: appLocale });
    const scoped = Object.fromEntries(messageScopes.map(scope => [scope, messages[scope]]));
    localized = <NextIntlClientProvider locale={appLocale} messages={scoped} timeZone={defaultTimeZone}>
      {content}
    </NextIntlClientProvider>;
  } else {
    localized = <WorkspaceMessages locale={appLocale} timeZone={defaultTimeZone}>{content}</WorkspaceMessages>;
  }

  return (
    <html lang={appLocale} dir={localeDirection(appLocale)}>
      <body>{localized}</body>
    </html>
  );
}
