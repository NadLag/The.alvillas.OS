import { LocaleDocument, type LocaleDocumentProps } from "@/i18n/locale-document";
import "../../globals.css";

export { generateMetadata, generateStaticParams } from "@/i18n/locale-document";

const guestMessageScopes = [
  "GuestAccess", "GuestStay", "GuestProfile", "GuestStayDetails", "GuestIdentityDocuments",
  "GuestHouseRules", "GuestAgreement", "GuestServiceOrders", "Groceries", "Transfers"
];

export default function GuestLocaleLayout(props: LocaleDocumentProps) {
  return <LocaleDocument {...props} messageScopes={guestMessageScopes} />;
}
