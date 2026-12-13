import { copyFileSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join,resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach,expect,it } from "vitest";

const folders:string[]=[];
afterEach(()=>{
  for(const dir of folders.splice(0))rmSync(dir,{recursive:true,force:true});
});
function setup(){
  const dir=mkdtempSync(join(realpathSync(tmpdir()),"alvillas-pitr-"));
  folders.push(dir);
  const source=join(dir,"source"),recovered=join(dir,"recovered"),archive=join(dir,"archive");
  for(const data of [source,recovered])mkdirSync(join(data,"pg_wal"),{recursive:true});
  mkdirSync(archive);
  const script=join(dir,"wal-copy.mjs");
  copyFileSync(resolve("scripts/pitr-wal-copy.mjs"),script);
  const name="00000001000000000000000A",file=join("pg_wal",name);
  const copy=(cwd:string,...args:string[])=>spawnSync(process.execPath,[script,...args],{cwd,windowsHide:true}).status;
  return {source,recovered,archive,name,file,copy};
}

it("archives sealed bytes once and restores them only to the recovery cluster",()=>{
  const {source,recovered,archive,name,file,copy}=setup();
  writeFileSync(join(source,file),"original");
  expect(copy(source,"archive",file,name)).toBe(0);
  expect(copy(source,"archive",file,name)).toBe(0);
  writeFileSync(join(source,file),"conflicting segment");
  expect(copy(source,"archive",file,name)).toBe(1);
  expect(readFileSync(join(archive,name),"utf8")).toBe("original");
  const destination=join("pg_wal","RECOVERYXLOG");
  expect(copy(recovered,"restore",destination,name)).toBe(0);
  expect(readFileSync(join(recovered,destination),"utf8")).toBe("original");
  expect(copy(recovered,"restore",destination,name)).toBe(1);
  expect(copy(source,"restore",destination,name)).toBe(1);
  expect(copy(recovered,"archive",file,name)).toBe(1);
});
it("refuses missing WAL, unknown names and destinations outside the disposable directory",()=>{
  const {source,recovered,name,file,copy}=setup();
  expect(copy(source,"archive",file,name)).toBe(1);
  writeFileSync(join(source,file),"source");
  expect(copy(source,"archive",file,"../wal-copy.mjs")).toBe(1);
  expect(copy(source,"archive",file,name)).toBe(0);
  expect(copy(recovered,"restore","../source/pg_wal/RECOVERYXLOG",name)).toBe(1);
  expect(copy(recovered,"restore","pg_wal/RECOVERYXLOG","00000001000000000000000B")).toBe(1);
});
it("accepts only a complete recovery catalog and ignores inherited database and application settings",()=>{
  const url=pathToFileURL(resolve("scripts/rehearse-point-in-time.mjs")).href;
  const code=[
    'import {recoveryEnvironment,retainedTables} from '+JSON.stringify(url)+';',
    'import assert from "node:assert/strict";',
    'assert.deepEqual(recoveryEnvironment({PGHOST:"remote",DATABASE_URL:"remote",PGSERVICE:"other",APP_URL:"remote",TZ:"UTC",PATH:"local"}),{PATH:"local"});',
    'const catalog="_prisma_migrations\\norganization\\nfinancial_transaction\\nposting\\naudit_log\\nteam_wallet";',
    'assert.equal(retainedTables(catalog).length,6);',
    'assert.throws(()=>retainedTables(catalog.replace("posting","missing")));',
    'assert.throws(()=>retainedTables(catalog+"\\ninvalid table"));'
  ].join("\n");
  expect(spawnSync(process.execPath,["--input-type=module","-e",code],{windowsHide:true}).status).toBe(0);
});
