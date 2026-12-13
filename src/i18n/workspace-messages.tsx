"use client";

import dynamic from "next/dynamic";
import { NextIntlClientProvider } from "next-intl";
import type { ComponentProps, ReactNode } from "react";
import type { AppLocale } from "./routing";

type Props = { locale: AppLocale; timeZone: string; children: ReactNode };

function withMessages(messages: ComponentProps<typeof NextIntlClientProvider>["messages"]) {
  return function LocalizedWorkspace(props: Props) {
    return <NextIntlClientProvider {...props} messages={messages} />;
  };
}

// Keep SSR and hydration on the same versioned locale chunk. Only static translations
// are shared across requests. The workspace and its data remain request-specific.
const catalogs = {
  en: dynamic<Props>(() => import("../../messages/en.json").then(file => withMessages(file.default))),
  fr: dynamic<Props>(() => import("../../messages/fr.json").then(file => withMessages(file.default))),
  ar: dynamic<Props>(() => import("../../messages/ar.json").then(file => withMessages(file.default)))
} satisfies Record<AppLocale, React.ComponentType<Props>>;

export function WorkspaceMessages(props: Props) {
  const Catalog = catalogs[props.locale];
  return <Catalog {...props} />;
}
