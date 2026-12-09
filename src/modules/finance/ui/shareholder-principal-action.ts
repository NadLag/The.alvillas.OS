"use server";

import { ZodError } from "zod";
import { auth } from "@/platform/auth/session";
import { financeActorContextFromSession } from "@/modules/finance/application/finance-access";
import { approveShareholderPrincipal, reviewShareholderPrincipal, ShareholderPrincipalAccessError } from "@/modules/finance/application/shareholder-principal-service";
import { AccountingPeriodClosedError } from "@/modules/finance/domain/accounting-period";
import { BankReconciliationAccessError, BankReconciliationConfigurationError, BankReconciliationConflictError } from "@/modules/finance/domain/bank-reconciliation";
import { ReconciliationBudgetError } from "@/modules/finance/domain/reconciliation";
import { ShareholderPrincipalConflict } from "@/modules/finance/domain/shareholder-principal";

type PrincipalInput = { category: string; bankLineId: string; reason: string; reversesBankLineId: string | null };
export type ShareholderPrincipalFormState =
  | { status: "idle" }
  | { status: "review"; input: PrincipalInput; review: Awaited<ReturnType<typeof reviewShareholderPrincipal>> }
  | { status: "approved" }
  | { status: "error"; error: "denied" | "changed" | "invalid" | "periodClosed" };

export async function shareholderPrincipalAction(category: string, state: ShareholderPrincipalFormState, form: FormData): Promise<ShareholderPrincipalFormState> {
  const actor = await financeActorContextFromSession(await auth());
  if (!actor) return { status: "error", error: "denied" };
  try {
    if (form.get("command") === "approve" && state.status === "review" && state.input.category === category) {
      await approveShareholderPrincipal(actor, { ...state.input, reviewFingerprint: state.review.reviewFingerprint });
      return { status: "approved" };
    }
    if (form.get("command") !== "review") return { status: "error", error: "invalid" };
    const bankLineId = form.get("bankLineId");
    const reason = form.get("reason");
    const reversesBankLineId = form.get("reversesBankLineId");
    if (typeof bankLineId !== "string" || typeof reason !== "string" ||
        (reversesBankLineId !== null && typeof reversesBankLineId !== "string")) {
      return { status: "error", error: "invalid" };
    }
    const input = { category, bankLineId, reason, reversesBankLineId: reversesBankLineId || null };
    return { status: "review", input, review: await reviewShareholderPrincipal(actor, input) };
  } catch (error) {
    if (error instanceof ShareholderPrincipalAccessError || error instanceof BankReconciliationAccessError) return { status: "error", error: "denied" };
    if (error instanceof ShareholderPrincipalConflict || error instanceof BankReconciliationConfigurationError ||
        error instanceof BankReconciliationConflictError || error instanceof ReconciliationBudgetError) return { status: "error", error: "changed" };
    if (error instanceof AccountingPeriodClosedError) return { status: "error", error: "periodClosed" };
    if (error instanceof ZodError) return { status: "error", error: "invalid" };
    throw error;
  }
}
