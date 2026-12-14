import {createRequire} from "node:module";
import {readFileSync,writeFileSync,existsSync,mkdirSync} from "node:fs";
import {resolve} from "node:path";
import {spawn,execFileSync} from "node:child_process";
import {createHash,randomBytes,randomUUID} from "node:crypto";
import {once} from "node:events";
import {setTimeout as delay} from "node:timers/promises";
import assert from "node:assert/strict";
// This rehearsal is limited to a fresh GitHub-hosted runner and a disposable local cluster.
const app = process.cwd();
const revision = process.env.APPLICATION_REVISION;
assert.equal(process.platform, "linux");
assert.equal(process.env.GITHUB_ACTIONS, "true");
assert.equal(process.env.REHEARSAL_HOST, "github-hosted");
assert.equal(process.env.GITHUB_REPOSITORY, "NadLag/The.alvillas.OS");
assert.equal(process.env.GITHUB_REF, "refs/heads/work/F-SEC-06-OPR-02-isolated-recovery-dec13");
assert.equal(revision, "e8acee067f88b85078bdfacd290cd27983e0a617");
const load = createRequire(resolve(app, "package.json"));
const scratch = resolve(process.env.RUNNER_TEMP, "operator-recovery");
const label = "hosted";

assert(!process.env.VERCEL&&!process.env.VERCEL_ENV&&process.env.PGPORT==="55743"&&process.env.PGHOST==="127.0.0.1");
const run=(exe,args,env,cwd=app,input)=>execFileSync(exe,args,{env,encoding:"utf8",cwd,windowsHide:true,stdio:"pipe",input,timeout:180000}).trim();
assert.equal(run("git",["rev-parse","HEAD"],process.env),revision);
assert.equal(run("git",["status","--porcelain"],process.env),"");

assert(existsSync(app+"/.next/BUILD_ID"));assert(!existsSync(scratch));mkdirSync(scratch);
const dbName="alvillas_automation_rotation_"+label;
const original=new URL(process.env.TEST_DATABASE_URL);
assert.equal(original.hostname,"127.0.0.1");assert.equal(original.port,"55743");assert.equal(original.pathname,"/"+dbName);
const child = { PATH: process.env.PATH, HOME: process.env.HOME, LANG: "C.UTF-8" };
Object.assign(child,{TEMP:scratch,TMP:scratch,TMPDIR:scratch,TZ:"UTC",NODE_ENV:"production",NEXT_TELEMETRY_DISABLED:"1",RESERVATION_ADAPTER_MODE:"none"});
const pgEnv={...child,PGHOST:"127.0.0.1",PGPORT:"55743",PGUSER:"postgres",PGPASSWORD:process.env.PGPASSWORD};
const pg = (tool, args, input) => run("docker", [
 "exec", "-i", "--env", "PGPASSWORD", "operator-recovery", tool,
 "-h", "127.0.0.1", "-p", "55743", "-U", "postgres", ...args
], pgEnv, scratch, input);
const sql=(database,query)=>pg("psql",["-X","-Atqw","-v","ON_ERROR_STOP=1","-d",database],query);
assert.equal(sql(dbName,"SELECT host(inet_server_addr())||':'||inet_server_port()"),"127.0.0.1:55743");
assert.equal(sql(dbName,"SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL"),"353");
assert.equal(sql(dbName,"SELECT count(*) FROM organization"),"0");
const origin="http://localhost:3014",session=randomBytes(32).toString("base64"),b1=randomBytes(32).toString("base64"),b2=randomBytes(32).toString("base64"),p1=randomBytes(32).toString("base64"),p2=randomBytes(32).toString("base64");
const phases=[
 {name:"initial",b:"b1",p:"p1",auth:session,keys:"b1:"+b1,privateKeys:"p1:"+p1},
 {name:"rotated",b:"b2",p:"p2",auth:session,keys:"b2:"+b2+",b1:"+b1,privateKeys:"p2:"+p2+",p1:"+p1},
 {name:"recovered",b:"b1",p:"p1",auth:randomBytes(32).toString("base64"),keys:"b1:"+b1+",b2:"+b2,privateKeys:"p1:"+p1+",p2:"+p2}
];
const adminEmail="admin-"+randomUUID().slice(0,8)+"@example.test",adminPass=randomUUID()+"-Qa!",adultPass=randomUUID()+"-Qa!";
const runtime=new URL(original);runtime.username="alvillas_app_test";runtime.password=randomBytes(28).toString("hex");
const environment=phase=>({...child,DATABASE_URL:runtime.toString(),DIRECT_DATABASE_URL:runtime.toString(),TEST_DATABASE_URL:runtime.toString(),
  AUTH_URL:origin,APP_URL:origin,AUTH_TRUST_HOST:"true",PLAYWRIGHT_TEST_BASE_URL:origin,AUTH_SECRET:phase.auth,ENCRYPTION_KEYS:phase.keys,
  PERSONAL_ENCRYPTION_KEYS:phase.privateKeys,ADMIN_EMAIL:adminEmail,ADMIN_PASSWORD:adminPass});
const {PrismaClient}=load("@prisma/client");
const {chromium,expect:baseExpect}=load("@playwright/test");
const {provisionIntegrationRole}=load("./tests/integration/support/database-role.ts");
const bootstrap=async(name)=>{
 const url=new URL(original);url.pathname="/"+name;
 const admin=new PrismaClient({datasourceUrl:url.toString()});
 process.env.TEST_DATABASE_URL=url.toString();
 try{await provisionIntegrationRole(admin,runtime.username)}finally{await admin.$disconnect()}
 sql(name,"ALTER ROLE alvillas_app_test PASSWORD '"+runtime.password+"';");
 runtime.pathname="/"+name;
 const acl=sql(name,"SELECT NOT r.rolsuper AND NOT r.rolbypassrls AND c.relforcerowsecurity AND r.oid<>c.relowner FROM pg_roles r CROSS JOIN pg_class c WHERE r.rolname='alvillas_app_test' AND c.oid='personal_document'::regclass");
 assert.equal(acl,"t");
};
let stage="verify runtime privileges";
const mark=next=>{stage=next;console.log(JSON.stringify({stage}))};
const expect=baseExpect.configure({timeout:50000});
let service,browser,db;
const start=async env=>{
 assert(!service);
 service=spawn(process.execPath,["node_modules/next/dist/bin/next","start","--hostname","127.0.0.1","--port","3014"],{cwd:app,windowsHide:true,env,stdio:["ignore","pipe","pipe"]});
 for(const stream of [service.stdout,service.stderr])stream.on("data",()=>{});
 for(let n=0;n<75;n++){
  assert.equal(service.exitCode,null);
  const response=await fetch(origin+"/en/login",{redirect:"manual",signal:AbortSignal.timeout(5000)}).catch(()=>null);
  if(response?.ok)return;await delay(500);
 }
 throw Error("Application did not start");
};
const stop=async()=>{if(service?.exitCode===null){const done=once(service,"exit");service.kill();await done}service=null};
const sha=bytes=>createHash("sha256").update(bytes).digest("hex");
const en=JSON.parse(readFileSync(app+"/messages/en.json","utf8")).Personal;
const sources=[],records=[],witness=[];
let adult,household;
try{
 await bootstrap(dbName);
 Object.assign(process.env,environment(phases[0]));
 const {ensureE2EAdmin,completeE2EAdminMfa,waitForE2EAdminLoginWindow}=load("./tests/e2e/support/auth.ts");
 const {bootstrapOrganizationId:org}=load("./src/platform/identity/bootstrap.ts");
 const {withTenant}=load("./src/platform/db/tenant.ts");
 const {hashPassword}=load("./src/platform/auth/password.ts");
 const {HouseholdRepository}=load("./src/modules/personal/infrastructure/household-repository.ts");
 const {PersonalDocumentRepository}=load("./src/modules/personal/infrastructure/personal-document-repository.ts");
 const {encryptBytes,decryptBytes,signBytes,verifyBytes}=load("./src/platform/auth/secret-encryption.ts");
 browser=await chromium.launch();
 let recovery;
 for(const phase of phases){
   mark("Start isolated "+phase.name+" application and scoped worker");
   const env=environment(phase);
   Object.assign(process.env,env);
   db=new PrismaClient({datasourceUrl:runtime.toString()});
   const households=new HouseholdRepository(db);
   const sourceHistory=async()=>withTenant(db,org,async tx=>{
     const [h]=await tx.$queryRaw`SELECT md5(coalesce(string_agg(to_jsonb(j)::text,'' ORDER BY j.id),'')) AS journals,(SELECT md5(coalesce(string_agg(to_jsonb(p)::text,'' ORDER BY p.id),'')) FROM posting p) AS postings,(SELECT count(*)::int FROM audit_log) AS audited FROM financial_transaction j`;return h
   });
   if(phase.name==="recovered"){assert.deepEqual(await sourceHistory(),recovery)}
   await start(env);
   const ctx=await browser.newContext({baseURL:origin,acceptDownloads:true});
   await ctx.route("**/*",route=>new URL(route.request().url()).origin===origin?route.continue():route.abort("blockedbyclient"));
   try{
    const page=await ctx.newPage();page.setDefaultTimeout(60000);
    if(!adult){
      mark("Enroll one isolated MFA operator and one private household");
      await ensureE2EAdmin(adminEmail,adminPass);
      const passwordHash=await hashPassword(adultPass);
      adult=await withTenant(db,org,async tx=>{
        const person=await tx.person.create({data:{organizationId:org,displayName:"Fictional rotation adult"}});
        const email="household-"+randomUUID().slice(0,8)+"@example.test";
        const {id:accountId}=await tx.userAccount.create({data:{organizationId:org,personId:person.id,email,passwordHash,authCredentials:{create:{organizationId:org,type:"PASSWORD",secretHash:passwordHash}}}});
        return {organizationId:org,email,accountId};
      });
      household=await households.provision(adult,"Fictional household archive","Steward");
    }
    mark("Open the same retained operator authenticator after "+phase.name+" deployment");
    await waitForE2EAdminLoginWindow(page,adminEmail);
    await page.goto("/en/login",{waitUntil:"networkidle"});
    await page.getByTestId("login-email").fill(adminEmail);await page.getByTestId("login-password").fill(adminPass);
    await page.getByTestId("login-submit").click();
    await completeE2EAdminMfa(page,adminEmail);await expect(page).toHaveURL(/\/en\/app$/u);
    mark("Seal and verify business envelopes and signed evidence across retained versions");
    const bytes=Buffer.from("Fictional business document "+randomUUID(),"utf8"),context=org+"/qa/"+randomUUID();
    const sealed=encryptBytes(bytes,context,env),signed=signBytes(bytes,context,env);
    assert.equal(signed.version,phase.b);assert(sealed.toString("ascii",0,64).startsWith("alvillas-binary-v1:"+phase.b+":"));
    sources.push({context,bytes,sealed,signed});
    for(const original of sources){
      assert.deepEqual(decryptBytes(original.sealed,original.context,env),original.bytes);
      assert(verifyBytes(original.bytes,original.signed.signature,original.signed.version,original.context,env));
      assert(!verifyBytes(original.bytes,original.signed.signature,original.signed.version,original.context+"/other",env));
      assert.throws(()=>decryptBytes(original.sealed,original.context,{...env,ENCRYPTION_KEYS:phase.privateKeys}));
    }
    mark("Sign in as the authorized household member and retain the "+phase.name+" private document");
    const home=await browser.newContext({baseURL:origin,acceptDownloads:true});
    await home.route("**/*",route=>new URL(route.request().url()).origin===origin?route.continue():route.abort("blockedbyclient"));
    try{
      const member=await home.newPage();member.setDefaultTimeout(60000);
      await member.goto("/en/login?surface=personal",{waitUntil:"networkidle"});
      await member.getByTestId("login-email").fill(adult.email);await member.getByTestId("login-password").fill(adultPass);
      await member.getByTestId("login-submit").click();await expect(member).toHaveURL(new URL("/en/personal/"+household,origin).toString());
      await member.goto("/en/personal/"+household+"/documents",{waitUntil:"networkidle"});
      const input=member.getByLabel(en.file,{exact:true});
      if(!await input.isVisible())await member.locator("summary").filter({hasText:en.upload}).click();
      const title="Fictional document "+phase.name;
      const pdf=Buffer.from("%PDF-1.7\n%"+randomUUID()+"\n%%EOF\n");
      await member.getByLabel(en.name,{exact:true}).fill(title);
      await input.setInputFiles({name:"fictional.pdf",mimeType:"application/pdf",buffer:pdf});
      await member.getByRole("button",{name:en.upload,exact:true}).click();
      const link=t=>member.getByRole("listitem").filter({hasText:t}).getByRole("link",{name:en.download,exact:true});
      await expect(link(title)).toBeVisible();
      const getDocs=()=>households.scoped(adult,household,scope=>scope.tx.personalDocument.findMany({where:{...scope.key},select:{id:true,displayName:true,ciphertext:true,contentHash:true}}));
      const documents=await getDocs();
      assert.equal(documents.length,records.length+1);
      const created=documents.find(doc=>doc.displayName===title);
      assert(created&&created.contentHash===sha(pdf)&&Buffer.from(created.ciphertext).toString("ascii",0,64).startsWith("alvillas-binary-v1:"+phase.p+":"));
      records.push({id:created.id,title,sha:sha(pdf),encrypted:sha(created.ciphertext)});
      mark("Verify every original by scoped worker and authenticated download, deny the office session");
      for(const record of records){
        const row=documents.find(item=>item.id===record.id);assert.equal(sha(row.ciphertext),record.encrypted);
        const privateLink=await link(record.title).getAttribute("href");assert(privateLink.startsWith("/api/personal/"+household+"/documents/"));
        assert.equal((await ctx.request.get(privateLink,{maxRedirects:0})).status(),404);
        const r=await home.request.get(privateLink,{maxRedirects:0});assert.equal(r.status(),200);assert.match(r.headers()["cache-control"],/no-store/);assert.equal(sha(await r.body()),record.sha);
        const downloaded=await households.scoped(adult,household,scope=>new PersonalDocumentRepository(scope).download(record.id));assert.equal(sha(downloaded.bytes),record.sha);
      }
    }finally{await home.close()}
    witness.push({phase:phase.name,business:phase.b,personal:phase.p,oldAndNewVerified:records.length,signed:sources.length,otherDenied:true});
   }finally{await ctx.close();await stop()}
   recovery=await sourceHistory();
   await db.$disconnect();db=null;
   if(phase.name==="rotated"){
     mark("Restore the populated protected database into a distinct isolated database before rollback");
     const restore=dbName+"_restored",dump="/tmp/fictional-operator.backup";
     pg("pg_dump",["-w","-Fc","-O","-x","-f",dump,"-d",dbName]);
     pg("createdb",["-w",restore]);
     pg("pg_restore",["-w","--single-transaction","--exit-on-error","--no-owner","--no-acl","-d",restore,dump]);
     assert.equal(sql(restore,"SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL"),"353");
     await bootstrap(restore);
   }
 }
 assert.equal(witness.length,3);
 writeFileSync(scratch+"/verified.json",JSON.stringify({revision,isolatedHostedRunner:true,migrations:353,postgresql:sql(dbName+"_restored","SHOW server_version"),restored:true,operatorReauthenticated:true,originalsPreserved:true,freshSessionKey:true,witness})+"\n",{flag:"wx",mode:0o600});
 mark("Verified independent key rings, fresh login, historical signatures, private downloads and restored rollback");
 } catch (error) {
  // Playwright errors and database client details can contain private request data.
  const location = error.stack?.match(/operator-recovery\.mjs:\d+:\d+/u)?.[0];
  console.error(JSON.stringify({stage, location}));
  process.exitCode = 1;
 }
finally{await stop();await db?.$disconnect();await browser?.close()}
