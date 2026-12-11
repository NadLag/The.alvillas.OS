import { LocaleDocument, generateMetadata as generateLocaleMetadata, type LocaleDocumentProps } from "@/i18n/locale-document";
import "../../globals.css";

export { generateStaticParams } from "@/i18n/locale-document";

export async function generateMetadata(props: Pick<LocaleDocumentProps, "params">) {
  return { ...await generateLocaleMetadata(props), robots: { index: false, follow: false } };
}

export default function OfflineFieldLayout(props: LocaleDocumentProps) {
  return <LocaleDocument {...props} messageScopes={[]} />;
}
