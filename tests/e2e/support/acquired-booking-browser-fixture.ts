import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";

const bookingReceipt = z.object({ reservationId: z.uuid(), propertyId: z.uuid(), payoutId: z.uuid() }).strict();
export const acquiredBookingFixtureTimeout = 12 * 60_000;

export async function verifyAcquiredBookingBrowserFixture(input: { ownerId: string; propertyId: string; output: string }) {
  await promisify(execFile)(process.execPath, [
    resolve("node_modules/tsx/dist/cli.mjs"), resolve("tests/e2e/support/acquired-booking-fixture-worker.ts"),
    JSON.stringify(input)
  ], { windowsHide: true, timeout: acquiredBookingFixtureTimeout, maxBuffer: 2 * 1024 * 1024 });
  return bookingReceipt.parse(JSON.parse(await readFile(input.output, "utf8")));
}
