import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { Prisma, PrismaClient } from "@prisma/client";
import { afterAll,beforeAll,describe,expect,it,vi } from "vitest";
import { withTenant } from "@/platform/db/tenant";
import { authContextForAccount,authContextsForAccountsInTransaction } from "@/platform/authz/account-context";
import { fieldPolicyCatalog } from "@/platform/authz/catalog";
import { IdentityRepository } from "@/modules/identity/infrastructure/identity-repository";
import { ensureStandardIdentitySetup, listIdentityDashboard } from "@/modules/identity/application/identity-service";
import { employeeCompensationFixtures } from "./support/employee-compensation";
import { provisionIntegrationRole } from "./support/database-role";

const url=process.env.TEST_DATABASE_URL;let admin:PrismaClient,db:PrismaClient,queries=0;
const fixtures=employeeCompensationFixtures(()=>db,()=>admin);
async function fixture(){const f=await fixtures.fixture(),rows=[];for(let index=0;index<12;index++){
 const member=await withTenant(db,f.org,async tx=>{const person=await tx.person.create({data:{organizationId:f.org,displayName:"Scoped simulation member "+index}}),account=await tx.userAccount.create({data:{organizationId:f.org,personId:person.id}});return{person,account};});
 const reader=await fixtures.reader({org:f.org,...member},{permissions:["task:view","property:view"],scopeType:"property",scopeId:f.property.id});rows.push({...member,...reader});
 }return{...f,rows};}
function normalized(ctx:Awaited<ReturnType<typeof authContextForAccount>>){return{...ctx,permissions:[...ctx.permissions].sort(),assignments:ctx.assignments?.map(row=>({...row,permissions:[...row.permissions].sort()}))};}
describe.skipIf(!url)("fresh batched Identity permission simulations",()=>{
 beforeAll(async()=>{execFileSync(process.execPath,["node_modules/prisma/build/index.js","migrate","deploy"],{env:{...process.env,DATABASE_URL:url},stdio:"pipe"});admin=new PrismaClient({datasourceUrl:url});await provisionIntegrationRole(admin,"alvillas_ops_tests");const scoped=new URL(url!);scoped.username="alvillas_ops_tests";scoped.password="alvillas_ops_tests";const tracked=new PrismaClient({datasourceUrl:scoped.toString(),log:[{level:"query",emit:"event"}]});tracked.$on("query",()=>queries++);db=tracked;});
 afterAll(async()=>{vi.restoreAllMocks();await db?.$disconnect();await admin?.$disconnect();});
 it("keeps the full permission catalog on its assigned role and an empty scoped role empty", async () => {
  const organizationId = randomUUID();
  await admin.organization.create({ data: { id: organizationId, name: "Directory authorization" } });
  await ensureStandardIdentitySetup(organizationId, { db });
  await withTenant(db, organizationId, async tx => {
    const person = await tx.person.create({ data: { organizationId, displayName: "Directory reviewer" } });
    const account = await tx.userAccount.create({ data: { organizationId, personId: person.id } });
    const catalog = await tx.permission.findMany({ where: { organizationId }, orderBy: { key: "asc" } });
    expect(catalog.length).toBeGreaterThan(500);
    const full = randomUUID(), empty = randomUUID(), property = randomUUID();
    await tx.role.createMany({ data: [
      { organizationId, id: full, key: "directory_all", name: "Directory reviewer" },
      { organizationId, id: empty, key: "directory_empty", name: "Unconfigured role" }
    ] });
    await tx.rolePermission.createMany({ data: catalog.map(({ id }) => ({ organizationId, roleId: full, permissionId: id })) });
    const member = { organizationId, userAccountId: account.id, personId: person.id };
    await tx.roleAssignment.createMany({ data: [
      { ...member, roleId: full, scopeType: "property", scopeId: property },
      { ...member, roleId: empty, scopeType: "organization" }
    ] });

    const repository = new IdentityRepository(tx, organizationId);
    const { assignments } = await repository.authorizationState(account.id);
    expect(assignments).toHaveLength(2);
    expect(assignments.find(row => row.role.id === full)).toMatchObject({
      scopeType: "property", scopeId: property,
      role: { key: "directory_all", rolePermissions: catalog.map(({ key }) => ({ permission: { key } })) }
    });
    expect(assignments.find(row => row.role.id === empty)).toMatchObject({
      scopeType: "organization", scopeId: null, role: { key: "directory_empty", rolePermissions: [] }
    });
  });
 });
 it("resolves many separate onboarding roles without comparing every grant with the tenant permission catalog", async () => {
  const organizationId = randomUUID();
  await admin.organization.create({ data: { id: organizationId, name: "Onboarding authorization plan" } });
  await ensureStandardIdentitySetup(organizationId, { db });
  const sample = await withTenant(db, organizationId, async tx => {
    const person = await tx.person.create({ data: { organizationId, displayName: "Onboarding operator" } });
    const account = await tx.userAccount.create({ data: { organizationId, personId: person.id } });
    const catalog = await tx.permission.findMany({ where: { organizationId }, orderBy: { key: "asc" }, select: { id: true, key: true } });
    expect(catalog.length).toBeGreaterThan(500);
    const roles = catalog.slice(0, 85).map((permission, index) => ({
      roleId: randomUUID(), key: "onboarding_reviewer_" + index, permission
    }));
    await tx.role.createMany({ data: roles.map(({ roleId, key }) => ({ id: roleId, organizationId, key, name: key })) });
    await tx.rolePermission.createMany({ data: roles.map(({ roleId, permission }) => ({ organizationId, roleId, permissionId: permission.id })) });
    await tx.roleAssignment.createMany({ data: roles.map(({ roleId }) => ({
      organizationId, roleId, userAccountId: account.id, personId: person.id, scopeType: "organization"
    })) });
    return { accountId: account.id, roles };
  });
  await withTenant(db, organizationId, async tx => {
    const queries: Prisma.Sql[] = [];
    const observed = new Proxy(tx, { get(target, key): unknown {
      if (key !== "$queryRaw") return Reflect.get(target, key);
      return (query: Prisma.Sql) => { queries.push(query); return target.$queryRaw(query); };
    } });
    const repository = new IdentityRepository(observed, organizationId);
    const state = await repository.authorizationState(sample.accountId);
    expect(queries).toHaveLength(1);
    expect(state.assignments).toHaveLength(sample.roles.length);
    expect(new Map(state.assignments.map(({ role }) => [role.id, role.rolePermissions]))).toEqual(
      new Map(sample.roles.map(({ roleId, permission }) => [roleId, [{ permission: { key: permission.key } }]]))
    );
    // Exercise the nested-loop plan that appears with stale tenant cardinality estimates.
    await tx.$executeRaw`SET LOCAL enable_hashjoin = off`;
    await tx.$executeRaw`SET LOCAL enable_mergejoin = off`;
    type Plan = { "Rows Removed by Join Filter"?: number; "Actual Loops": number; Plans?: Plan[] };
    const worstJoin = (node: Plan): number => Math.max((node["Rows Removed by Join Filter"] ?? 0) * node["Actual Loops"],
      ...(node.Plans ?? []).map(worstJoin));
    const [plan] = await tx.$queryRaw<Array<{ "QUERY PLAN": Array<{ Plan: Plan }> }>>(
      Prisma.sql`EXPLAIN (ANALYZE, FORMAT JSON) ${queries[0]}`
    );
    expect(worstJoin(plan["QUERY PLAN"][0].Plan)).toBeLessThan(2 * sample.roles.length ** 2);
  });
 });
 it("refreshes legacy field policies in a bounded number of queries and leaves unrelated policies intact",async()=>{
  const organizationId=randomUUID(), foreignId=randomUUID();
  await admin.organization.createMany({data:[{id:organizationId,name:"Legacy identity catalog"},{id:foreignId,name:"Other identity catalog"}]});
  const policy=fieldPolicyCatalog.find(entry=>entry.resource==="wallet" && entry.field==="movements")!;
  const legacy={...policy,dataClass:"operational",requiredPermission:"legacy_wallet:view"};
  const [original,custom]=await withTenant(db,organizationId,async tx=>[
   await tx.fieldPolicy.create({data:{organizationId,...legacy}}),
   await tx.fieldPolicy.create({data:{organizationId,...legacy,field:"customField"}})
  ]);
  const foreign=await withTenant(db,foreignId,tx=>tx.fieldPolicy.create({data:{organizationId:foreignId,...legacy}}));

  queries=0;
  await ensureStandardIdentitySetup(organizationId,{db});
  expect(queries).toBeLessThanOrEqual(25);
  const policies=await withTenant(db,organizationId,tx=>tx.fieldPolicy.findMany({where:{organizationId}}));
  expect(policies).toHaveLength(fieldPolicyCatalog.length+1);
  expect(policies.find(row=>row.id===original.id)).toMatchObject(policy);
  expect(policies.find(row=>row.id===custom.id)).toEqual(custom);
  expect(await withTenant(db,foreignId,tx=>tx.fieldPolicy.findUnique({where:{id:foreign.id}}))).toEqual(foreign);

  queries=0;
  await ensureStandardIdentitySetup(organizationId,{db});
  expect(queries).toBeLessThanOrEqual(9);
 });
 it("retains individual scoped grants and loads twelve accounts with the same query count as one",async()=>{const f=await fixture(),ids=f.rows.map(row=>row.account.id);queries=0;await withTenant(db,f.org,tx=>authContextsForAccountsInTransaction(tx,f.org,[ids[0]]));const single=queries;queries=0;const batch=await withTenant(db,f.org,tx=>authContextsForAccountsInTransaction(tx,f.org,ids));expect(queries).toBe(single);expect(queries).toBeLessThanOrEqual(16);for(const row of f.rows)expect(normalized(batch.get(row.account.id)!)).toEqual(normalized(await authContextForAccount(f.org,row.account.id,{db})));});
 it("denies suspended accounts, incomplete MFA, expired grants and foreign tenants independently",async()=>{const f=await fixture(),foreign=await fixtures.fixture();await withTenant(db,f.org,async tx=>{await tx.userAccount.update({where:{id:f.rows[0].account.id},data:{status:"SUSPENDED"}});await tx.userAccount.update({where:{id:f.rows[1].account.id},data:{mfaRequired:true}});await tx.roleAssignment.update({where:{id:f.rows[2].grant.id},data:{validTo:new Date("2020-01-02")}});});const ids=[...f.rows.map(row=>row.account.id),foreign.account.id],batch=await withTenant(db,f.org,tx=>authContextsForAccountsInTransaction(tx,f.org,ids));for(const id of [ids[0],ids[1],ids[2],foreign.account.id])expect(batch.get(id)!.permissions.size).toBe(0);expect(batch.get(ids[3])!.permissions.has("task:view")).toBe(true);});
 it("rereads revoked grants on the next batch without caching authority",async()=>{const f=await fixture(),row=f.rows[0],first=await withTenant(db,f.org,tx=>authContextsForAccountsInTransaction(tx,f.org,[row.account.id]));expect(first.get(row.account.id)!.permissions.has("task:view")).toBe(true);await withTenant(db,f.org,tx=>tx.roleAssignment.update({where:{id:row.grant.id},data:{validTo:new Date("2020-01-02")}}));const next=await withTenant(db,f.org,tx=>authContextsForAccountsInTransaction(tx,f.org,[row.account.id]));expect(next.get(row.account.id)!.permissions.size).toBe(0);});
 it("uses one fresh batch for the existing twelve dashboard simulations",async()=>{const f=await fixture(),reader=await fixtures.reader(f,{permissions:["identity:view"]}),spy=vi.spyOn(IdentityRepository.prototype,"authorizationStates");try{const dashboard=await listIdentityDashboard({...reader.ctx,personId:f.person.id},{db});expect(dashboard.simulations).toHaveLength(12);expect(new Set(dashboard.simulations.map(row=>row.userAccountId))).toEqual(new Set(f.rows.map(row=>row.account.id)));expect(spy).toHaveBeenCalledTimes(1);}finally{spy.mockRestore();}});
});
