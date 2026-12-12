import type { Metadata } from "next";
import { setRequestLocale } from "next-intl/server";
import { safeLocale } from "@/i18n/routing";
import { OfflineFieldApp } from "@/platform/offline/offline-field-app";
import en from "../../../../../../messages/en.json";
import fr from "../../../../../../messages/fr.json";
import ar from "../../../../../../messages/ar.json";

function fieldMessages(messages: typeof en) {
  return { Transfers: messages.Transfers, Groceries: messages.Groceries, ChefMenu: messages.ChefMenu,
    ChefShopping: messages.ChefShopping, Field: messages.Field, FieldProxy: messages.FieldProxy,
    FieldLinen: messages.FieldLinen, FieldInventory: messages.FieldInventory, FieldCash: messages.FieldCash,
    FieldCache: messages.FieldCache, FieldPwa: messages.FieldPwa, FieldPhoto: messages.FieldPhoto,
    FieldIssue: messages.FieldIssue, FieldWallet: messages.FieldWallet, Operations: { manage: messages.Operations.manage } };
}

const catalogs = { en: fieldMessages(en), fr: fieldMessages(fr), ar: fieldMessages(ar) };

export const dynamic = "force-static";
export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }): Promise<Metadata> {
  const locale = safeLocale((await params).locale);
  return { manifest: `/${locale}/manifest.webmanifest`, robots: { index: false, follow: false } };
}
export default async function OfflineFieldPage({ params }: { params: Promise<{ locale: string }> }) {
  const locale = safeLocale((await params).locale); setRequestLocale(locale);
  return <OfflineFieldApp initialLocale={locale} catalogs={catalogs} />;
}
