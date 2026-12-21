import { z } from "zod";
import { inventoryReorderConfigurationRequested } from "@/platform/config/inventory-reorder-reference";
import { documentGenerationRequested } from "@/modules/documents/domain/document-generation";
import { signaturePreparationRequested } from "@/modules/documents/domain/document-signature-preparation";
import { signatureDistributionRequested } from "@/modules/documents/domain/document-signature-distribution";
import { signatureWebhookReceived } from "@/modules/documents/domain/document-signature-webhook";
import { signedArchiveRequested } from "@/modules/documents/domain/document-signed-archive";
import { guestHubAgreementSignatureRequested } from "@/modules/guest-hub/application/guest-hub-agreement-requests";
import { onboardingActivationRequested } from "@/modules/onboarding/domain/onboarding-activation-payload";
import { onboardingActivationContinuationRequested } from "@/modules/onboarding/domain/onboarding-activation-job";
import { guestLinkEmailEvent } from "./guest-link-email";
import { onboardingOwnerEmailEvent } from "./onboarding-owner-email";

// A supervised Preview dispatch names one source. Never accept a payload, a
// provider destination, a clock override, a financial job or a tenant wake-up.
const requestSchema = z.strictObject({
  deploymentId: z.string().regex(/^dpl_[a-zA-Z0-9]+$/u),
  organizationId: z.uuid(),
  outboxEventId: z.uuid(),
  eventType: z.enum([
    inventoryReorderConfigurationRequested, "InventoryBelowMinimum", "StocktakeVariance",
    onboardingActivationRequested, onboardingActivationContinuationRequested, documentGenerationRequested,
    guestHubAgreementSignatureRequested, signaturePreparationRequested, signatureDistributionRequested,
    signatureWebhookReceived, signedArchiveRequested, onboardingOwnerEmailEvent, guestLinkEmailEvent
  ])
});

export function previewDispatch(input: unknown, env: Record<string, string | undefined>) {
  const request = requestSchema.parse(input);
  const releaseAt = new Date(z.iso.datetime().parse(env.ALVILLAS_INNGEST_RELEASE_AT));
  if (request.deploymentId !== env.VERCEL_DEPLOYMENT_ID || !(releaseAt.getTime() <= Date.now())) {
    throw new Error("preview_release_mismatch");
  }
  const { organizationId, outboxEventId, eventType } = request;
  return { organizationId, selection: { outboxEventId, eventType, releaseAt } };
}
