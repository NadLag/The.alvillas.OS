import { Prisma } from "@prisma/client";

/** Identity of the visible PostgreSQL row aliased s, for comparison within one transaction only.
 * The physical tuple distinguishes repeated updates by the same transaction. Never persist it.
 */
export const sourceTuple=Prisma.sql`concat_ws(':',s.tableoid::text,s.id::text,s.xmin::text,s.ctid::text)`;
