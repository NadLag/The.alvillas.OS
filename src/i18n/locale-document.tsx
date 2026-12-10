import type { Metadata } from "next";
import { NextIntlClientProvider } from "next-intl";
import { getMessages, getTranslations, setRequestLocale } from "next-intl/server";
import { notFound } from "next/navigation";
import type { ReactNode } from "react";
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
  const messages = await getMessages({ locale: appLocale });
  const clientMessages = messageScopes
    ? Object.fromEntries(messageScopes.map(scope => [scope, messages[scope]]))
    : messages;

  return (
    <html lang={appLocale} dir={localeDirection(appLocale)}>
      <body>
        <NextIntlClientProvider locale={appLocale} messages={clientMessages} timeZone={defaultTimeZone}>
          <main className="shell">{children}</main>
        </NextIntlClientProvider>
      </body>
    </html>
  );
}
