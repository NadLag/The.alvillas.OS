import { LocaleDocument, type LocaleDocumentProps } from "@/i18n/locale-document";
import { guestHubVisitBootstrapScript } from "@/modules/guest-hub/ui/guest-hub-visit-bootstrap";
import { guestStyles } from "../guest-styles";

export { generateMetadata, generateStaticParams } from "@/i18n/locale-document";

const guestMessageScopes = [
  "GuestAccess", "GuestStay", "GuestProfile", "GuestStayDetails", "GuestIdentityDocuments",
  "GuestHouseRules", "GuestAgreement", "GuestServiceOrders", "Groceries", "Transfers"
];

export default function GuestLocaleLayout(props: LocaleDocumentProps) {
  return <LocaleDocument {...props} messageScopes={guestMessageScopes}>
    <script id="guest-hub-visit-bootstrap" dangerouslySetInnerHTML={{ __html: guestHubVisitBootstrapScript }} />
    <style dangerouslySetInnerHTML={{ __html: guestStyles }} />
    {props.children}
  </LocaleDocument>;
}
