import { LocaleDocument, type LocaleDocumentProps } from "@/i18n/locale-document";
import "../globals.css";

export { generateMetadata, generateStaticParams } from "@/i18n/locale-document";

export default function LocaleLayout(props: LocaleDocumentProps) {
  return <LocaleDocument {...props} />;
}
