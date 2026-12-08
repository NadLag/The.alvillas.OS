import type { NextRequest } from "next/server";
import { prisma } from "@/platform/db/client";
import type { GuestHubVisitDependencies } from "@/modules/guest-hub/application/guest-hub-visit";
import { guestHubPublicHttp } from "@/modules/guest-hub/ui/guest-hub-public-http";

// The visit checks the current grant before calling either document authority.
const documentAuthorities: Pick<GuestHubVisitDependencies, "identityDocuments" | "agreementDocuments"> = {
  identityDocuments: {
    async capture(...args) {
      const { nativeGuestIdentityDocumentAuthority } = await import("./identity-documents/native-document-authority");
      return nativeGuestIdentityDocumentAuthority.capture(...args);
    },
  },
  agreementDocuments: {
    async capture(...args) {
      const { nativeGuestAgreementDocumentAuthority } = await import("./agreement/native-document-authority");
      return nativeGuestAgreementDocumentAuthority.capture(...args);
    },
  },
};

export function nativeGuestHubVisit(request: NextRequest, linkId?: string) {
  return guestHubPublicHttp(request, { db: prisma, ...documentAuthorities }, linkId);
}
