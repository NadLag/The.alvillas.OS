import Link from "next/link";
import { notFound } from "next/navigation";
import { getTranslations, setRequestLocale } from "next-intl/server";
import { AdminShell, EmptyState, ShellHeader } from "@/design-system/shells";
import { safeLocale } from "@/i18n/routing";
import { readShareholderPrincipalWorkspace, ShareholderPrincipalAccessError } from "@/modules/finance/application/shareholder-principal-service";
import { requireCompensationSession } from "@/modules/finance/ui/compensation-access";
import { ShareholderPrincipalForm } from "@/modules/finance/ui/shareholder-principal-form";

export default async function ShareholderPrincipalPage({ params, searchParams }: {
  params: Promise<{ locale: string }>;
  searchParams: Promise<{ category?: string | string[] }>;
}) {
  const locale = safeLocale((await params).locale);
  setRequestLocale(locale);
  const [actor, t, bank, query] = await Promise.all([
    requireCompensationSession(locale), getTranslations("ShareholderPrincipal"), getTranslations("BankStatements"), searchParams
  ]);
  const category = typeof query.category === "string" && query.category.length <= 80 ? query.category : undefined;
  const workspace = await readShareholderPrincipalWorkspace(actor, category).catch((error: unknown) => {
    if (error instanceof ShareholderPrincipalAccessError) notFound();
    throw error;
  });

  return <AdminShell className="resource-page" testId="shareholder-principal-page">
    <ShellHeader eyebrow={bank("eyebrow")} title={t("title")} actions={<Link className="secondary-button" href={`/${locale}/app/finance/bank-statements`}>{t("bankStatements")}</Link>} />
    {workspace.categories.length ? <form className="statement-filters">
      <label className="field"><span>{t("mapping")}</span><select name="category" defaultValue={category ?? ""} required>
        <option value="" disabled>{t("chooseMapping")}</option>
        {workspace.categories.map(key => <option key={key} value={key}>{key}</option>)}
      </select></label>
      <button className="secondary-button" type="submit">{t("openMapping")}</button>
    </form> : <EmptyState>{t("unconfigured")}</EmptyState>}
    {workspace.selected ? <ShareholderPrincipalForm key={workspace.selected.category} {...{ locale, selected: workspace.selected }} /> : null}
  </AdminShell>;
}
