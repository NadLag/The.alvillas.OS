import { writeFile } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { PrismaClient } from "@prisma/client";
import { z } from "zod";
import { verifyAcquiredPropertyBooking } from "./acquired-property-booking";

const input = z.object({ ownerId: z.uuid(), propertyId: z.uuid(), output: z.string().min(1) }).strict()
  .parse(JSON.parse(process.argv[2] ?? "null"));
const output = resolve(input.output);
if (process.env.VERCEL || process.env.VERCEL_ENV || !output.startsWith(resolve(process.cwd()) + sep)) {
  throw new Error("Booking evidence requires an isolated workspace path");
}

const db = new PrismaClient();
try {
  const result = await verifyAcquiredPropertyBooking(db, { ownerId: input.ownerId, propertyId: input.propertyId });
  await writeFile(output, JSON.stringify(result), { flag: "wx" });
} finally {
  await db.$disconnect();
}
