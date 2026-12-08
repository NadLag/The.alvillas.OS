import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { appLocales } from "@/i18n/routing";
import { publicWebsiteOrigin } from "@/platform/website/site";
import { websiteLegalPageSchema } from "@/platform/website/website-policy";
import { WebsiteLanguageNav } from "../../website-content";
import { websiteLegalPublication } from "../../website-legal";
import styles from "../../website.module.css";

type PageProps = { params: Promise<{ locale: string; document: string }> };

async function legalDocument(params: PageProps["params"]) {
  const { locale: requestedLocale, document: requestedDocument } = await params;
  const locale = appLocales.find(candidate => candidate === requestedLocale);
  const document = websiteLegalPageSchema.safeParse(requestedDocument);
  if (!locale || !document.success) notFound();

  const publication = (await websiteLegalPublication()).find(page => page.document === document.data);
  if (!publication) notFound();
  return { locale, path: `/legal/${document.data}`, copy: publication[locale] };
}

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { locale, path, copy } = await legalDocument(params);
  const languages = Object.fromEntries(appLocales.map(candidate => [candidate, `${publicWebsiteOrigin}/${candidate}${path}`]));
  return { title: `${copy.title} | ALVILLAS`, alternates: { canonical: languages[locale], languages: { ...languages, "x-default": languages.en } } };
}

export default async function LegalPage({ params }: PageProps) {
  const { locale, path, copy } = await legalDocument(params);
  return <article className={`${styles.frame} ${styles.section} ${styles.legalArticle}`}>
    <WebsiteLanguageNav locale={locale} path={path} />
    <h1>{copy.title}</h1>
    {copy.sections.map((section, index) => <section key={index}>
      {section.heading && <h2>{section.heading}</h2>}
      {section.paragraphs.map((paragraph, paragraphIndex) => <p key={paragraphIndex}>{paragraph}</p>)}
    </section>)}
  </article>;
}
