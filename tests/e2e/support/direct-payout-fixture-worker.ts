import { PrismaClient } from "@prisma/client";
import { z } from "zod";
import { bootstrapOrganizationId } from "@/platform/identity/bootstrap";
import { authContextForAccount } from "@/platform/authz/account-context";
import { createTestDirectPayout } from "../../integration/support/direct-payout";

const target = new URL(process.env.DATABASE_URL ?? "invalid:");
if (process.env.VERCEL || !["localhost", "127.0.0.1"].includes(target.hostname) ||
    !(target.pathname.startsWith("/alvillas_automation_") || process.env.GITHUB_ACTIONS === "true" && target.pathname === "/alvillas_os"))
  throw new Error("Local test database required");
const db = new PrismaClient(), actorId = z.uuid().parse(process.argv[2]), organizationId = bootstrapOrganizationId;
try {
  const authContext = await authContextForAccount(organizationId, actorId, { db });
  const { ownerId, propertyId, reference, transactionId } = await createTestDirectPayout(db, { actorId, organizationId, authContext });
  process.stdout.write(JSON.stringify({ ownerId, propertyId, reference, transactionId }));
} finally { await db.$disconnect(); }
