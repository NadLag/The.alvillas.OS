import type { Browser, Response } from "@playwright/test";
import { guestHubIdSchema, guestHubPublicViewSchema, guestHubTokenTextSchema } from "@/modules/guest-hub/domain/guest-hub-contract";
import { guestHubCapabilityCookie } from "@/modules/guest-hub/domain/guest-hub-cookie";
import {
  initialMobilePage, locales, mobileObserver, origin, profile, releaseSchema, requireRelease, throttleMobile,
  type Release, type Vitals
} from "./mobile-browser";

type Capability = { id: string; token: string };

async function requireVisit(response: Response, id: string) {
  const cache = response.headers()["cache-control"]?.split(",").map(value => value.trim().toLowerCase());
  if (response.status() !== 200 || !cache?.includes("private") || !cache.includes("no-store")) {
    throw new Error("Guest visit was not verified");
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const body: unknown = await Promise.race([response.json(), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Guest response timeout")), 45000);
    })]);
    const parsed = guestHubPublicViewSchema.safeParse(body);
    if (!parsed.success || parsed.data.id !== id) throw new Error("Guest visit was not verified");
  } finally {
    clearTimeout(timer);
  }
}

// The caller owns the reviewed synthetic capability and revokes it in its cleanup block.
// Never pass Office cookies into a Guest context or include private URLs in returned evidence.
export async function measureStagedGuestHub(browser: Browser, release: Release, capability: Capability) {
  if (!releaseSchema.safeParse(release).success || !guestHubIdSchema.safeParse(capability.id).success ||
      !guestHubTokenTextSchema.safeParse(capability.token).success) throw new Error("Invalid Guest measurement input");
  const { observer, bundleSha256 } = await mobileObserver();
  const cookie = guestHubCapabilityCookie(capability.id, { APP_URL: origin, NODE_ENV: "production" });
  const reports = [];
  for (const locale of locales) {
    const route = `/${locale}/guest`;
    const context = await browser.newContext({ baseURL: origin, viewport: { width: profile.width, height: profile.height },
      isMobile: true, hasTouch: true, deviceScaleFactor: 2, serviceWorkers: "block", locale });
    let phase = "release verification";
    try {
      await requireRelease(context, release);
      await context.addInitScript({ content: observer });
      const page = await context.newPage();
      page.setDefaultTimeout(45000);
      await throttleMobile(page);
      const visit = (path: string) => page.waitForResponse(response =>
        response.url() === origin + path && response.request().method() === "POST");
      phase = "initial visit";
      const [initial, navigation] = await Promise.all([
        visit("/api/guest-hub/visit"), page.goto(route + "#" + capability.token, { waitUntil: "domcontentloaded" })
      ]);
      if (navigation?.status() !== 200) throw new Error("Unexpected Guest navigation");
      await requireVisit(initial, capability.id);
      const home = page.getByTestId("guest-stay-home");
      await home.waitFor({ state: "visible" });
      if (page.url() !== origin + route + "/" + capability.id ||
          !(await context.cookies()).some(value => value.name === cookie.name && value.path === cookie.path &&
            value.httpOnly && value.secure && value.sameSite === "Strict")) throw new Error("Guest cookie was not verified");
      phase = "mobile rendering";
      const { visibleMs: stayHomeVisibleMs, ...initialPage } = await initialMobilePage(page);
      if (initialPage.width !== profile.width || initialPage.overflow || initialPage.direction !== (locale === "ar" ? "rtl" : "ltr")) {
        throw new Error("Guest layout mismatch");
      }
      phase = "authenticated refresh";
      const [refresh] = await Promise.all([visit(cookie.path + "/visit"), home.getByTestId("guest-access-refresh").tap()]);
      await requireVisit(refresh, capability.id);
      await home.waitFor({ state: "visible" });
      await page.waitForFunction(() => {
        const metrics = (window as Window & { __mobileVitals?: Vitals }).__mobileVitals;
        return metrics && Object.values(metrics).every(value => Number.isFinite(value));
      });
      const metrics = await page.evaluate(() => {
        const current = (window as Window & { __mobileVitals?: Vitals }).__mobileVitals;
        if (!current) throw new Error("Guest metrics unavailable");
        const { LCP, INP, CLS } = current;
        return { LCP, INP, CLS };
      });
      phase = "final release verification";
      await requireRelease(context, release);
      reports.push({ evidenceType: "synthetic-staging-chromium", applicationRevision: release.revision,
        deploymentId: release.deploymentId, browserVersion: browser.version(), bundleSha256, profile, route,
        samples: [{ initialStatus: initial.status(), refreshStatus: refresh.status(), stayHomeVisibleMs, ...initialPage, metrics }] });
    } catch {
      // Browser errors can contain the navigation fragment or the private link identifier.
      throw new Error(`Guest Hub measurement failed during ${phase} (${locale})`);
    } finally {
      await context.close();
    }
  }
  return reports;
}
