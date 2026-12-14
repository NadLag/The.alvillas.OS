import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it } from "vitest";
import { ChefTaskRecipe } from "@/modules/services/ui/chef-task-recipe";
import en from "../../messages/en.json";
import fr from "../../messages/fr.json";
import ar from "../../messages/ar.json";

describe("assigned Chef recipe on first render", () => {
  it.each([
    { locale: "en" as const, messages: en },
    { locale: "fr" as const, messages: fr },
    { locale: "ar" as const, messages: ar },
  ])("keeps the $locale read disabled until privacy listeners are ready", ({ locale, messages }) => {
    const html = renderToStaticMarkup(createElement(NextIntlClientProvider, {
      locale, messages, timeZone: "UTC",
      children: createElement(ChefTaskRecipe, { locale, taskId: "private-task", scope: "private-scope" }),
    }));
    expect(html).toMatch(/<button\b[^>]*\bdisabled=""/);
    expect(html).toContain(messages.ChefMenu.readRecipe);
    expect(html).not.toContain(messages.ChefMenu.refreshRecipe);
    expect(html).not.toMatch(/<article|private-scope|private-task/);
  });
});
