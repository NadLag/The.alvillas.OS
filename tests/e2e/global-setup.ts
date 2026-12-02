import { execFileSync } from "node:child_process";
import type { FullConfig } from "@playwright/test";
import { routing } from "@/i18n/routing";

const adminEmail = process.env.ADMIN_EMAIL ?? "admin@example.test";
const adminPassword = process.env.ADMIN_PASSWORD ?? "correct horse battery staple";

function runNpx(args: string[], env: NodeJS.ProcessEnv): void {
  const command = process.platform === "win32" ? "cmd.exe" : "npx";
  const commandArgs = process.platform === "win32" ? ["/d", "/s", "/c", "npx.cmd", ...args] : args;

  execFileSync(command, commandArgs, {
    env,
    stdio: "inherit"
  });
}

export default async function globalSetup(config: FullConfig): Promise<void> {
  if (!process.env.DATABASE_URL) {
    return;
  }

  const env = {
    ...process.env,
    ADMIN_EMAIL: adminEmail,
    ADMIN_PASSWORD: adminPassword
  };

  runNpx(["prisma", "migrate", "deploy"], env);
  runNpx(["tsx", "prisma/bootstrap-admin.ts"], env);

  if (process.env.PLAYWRIGHT_PRODUCTION === "1") return;

  // Next dev compiles the shared public route on demand. Compile each locale
  // before a browser worker requests all of them concurrently during install.
  const origins = new Set(config.projects.flatMap(({ use }) => use.baseURL ? [new URL(use.baseURL).origin] : []));
  for (const origin of origins) {
    for (const locale of routing.locales) {
      const path = `/${locale}/offline/field`;
      const response = await fetch(new URL(path, origin), { credentials: "omit", redirect: "error" });
      if (!response.ok || !(await response.text()).includes('data-field-offline-shell="public"')) {
        throw new Error(`Public field shell ${path} is unavailable in the browser test server`);
      }
    }
  }
}
