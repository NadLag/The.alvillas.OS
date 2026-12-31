import type {NextRequest} from "next/server";
import {prisma} from "@/platform/db/client";
import {captureWebsiteLead,configuredWebsiteLeadOrganization} from "@/modules/crm/application/lead-capture-service";
import { websiteLeadHttp, websitePreviewOperator } from "@/modules/crm/ui/lead-http";
export async function POST(request: NextRequest) {
  return websiteLeadHttp(request, async (input, requestId) => captureWebsiteLead(configuredWebsiteLeadOrganization(), input, {
    db: prisma, requestId, previewOperator: await websitePreviewOperator()
  }));
}
