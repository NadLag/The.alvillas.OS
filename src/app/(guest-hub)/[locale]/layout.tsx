import { LocaleDocument, type LocaleDocumentProps } from "@/i18n/locale-document";
import { guestHubVisitBootstrapScript } from "@/modules/guest-hub/ui/guest-hub-visit-bootstrap";
import { guestStyles } from "../guest-styles";

export { generateMetadata, generateStaticParams } from "@/i18n/locale-document";

// Optional form messages load with the granted sections after the private visit.
const guestMessageScopes = ["GuestAccess", "GuestStay"];

export default function GuestLocaleLayout(props: LocaleDocumentProps) {
  return <LocaleDocument {...props} messageScopes={guestMessageScopes}>
    <script id="guest-hub-visit-bootstrap" dangerouslySetInnerHTML={{ __html: guestHubVisitBootstrapScript }} />
    <style dangerouslySetInnerHTML={{ __html: guestStyles }} />
    {props.children}
  </LocaleDocument>;
}
