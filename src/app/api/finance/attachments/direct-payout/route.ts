import type { NextRequest } from "next/server";
import { prisma } from "@/platform/db/client";
import { compensationHttp } from "@/modules/finance/ui/compensation-http";
import { directPayoutEvidence } from "@/modules/finance/application/direct-payout-evidence";
import { FinancialAttachmentAccessError, FinancialAttachmentConflictError } from "@/modules/finance/domain/financial-attachment";
import { VarianceWorkflowSourceError, VarianceWorkflowConflictError } from "@/modules/finance/domain/variance-workflow";

export async function POST(request: NextRequest) {
  return compensationHttp(request, async (actor, input, requestId) => {
    try { return await directPayoutEvidence(actor, input, { db: prisma, requestId }); }
    catch (error) {
      if (error instanceof VarianceWorkflowSourceError) throw new FinancialAttachmentAccessError();
      if (error instanceof VarianceWorkflowConflictError) throw new FinancialAttachmentConflictError();
      throw error;
    }
  }, { json: true, rejectQuery: true, maxBytes: 4096, feature: "F-FIN-21.direct-payout" });
}
