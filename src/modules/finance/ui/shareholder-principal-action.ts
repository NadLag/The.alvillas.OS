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
  const suppliedReversal = form.get("reversesBankLineId");
  const input = {
    category,
    bankLineId: String(form.get("bankLineId") ?? ""),
    reason: String(form.get("reason") ?? ""),
    reversesBankLineId: suppliedReversal ? String(suppliedReversal) : null
  };
  try {
    if (form.get("command") === "approve" && state.status === "review" && state.input.category === category) {
      await approveShareholderPrincipal(actor, { ...state.input, reviewFingerprint: state.review.reviewFingerprint });
      return { status: "approved" };
    }
    if (form.get("command") !== "review") return { status: "error", error: "invalid" };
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
