import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { cutoverHeaders, planCutover } from "@/platform/imports/cutover";
import { cutoverPacket } from "../support/cutover-source";

it("checks the operator files without a database, fails closed on damaged UTF-8 and never prints rows", () => {
  const folder=mkdtempSync(join(tmpdir(),"alvillas-cutover-"));
  try {
    const packet=cutoverPacket();
    const keys=Object.keys(cutoverHeaders) as (keyof typeof cutoverHeaders)[];
    for(const key of keys)writeFileSync(join(folder,key+".csv"),packet[key]);
    writeFileSync(join(folder,"manifest.json"),JSON.stringify(packet.manifest));
    const run=(...args:string[])=>spawnSync(process.execPath,["--import","tsx","scripts/rehearse-cutover.ts",folder,...args],{
      encoding:"utf8",windowsHide:true,env:{...process.env,DATABASE_URL:""}
    });
    const good=run();
    expect(good.status).toBe(0);
    expect(good.stdout.trim()).toBe(JSON.stringify({checked:true,rehearsed:false,digest:planCutover(packet).digest}));
    const refused=run("https://remote.invalid");
    expect(refused.status).toBe(1);
    expect(refused.stderr.trim()).toBe(JSON.stringify({error:"cutover_rehearsal_failed"}));
    writeFileSync(join(folder,"ownership.csv"),packet.ownership.replace("10000","9999"));
    const bad=run();
    expect(bad.status).toBe(1);
    expect(bad.stdout).toBe("");
    expect(bad.stderr.trim()).toBe(JSON.stringify({invalid:"ownership"}));
    writeFileSync(join(folder,"prices.csv"),Buffer.from([0xff,0x00]));
    const damaged=run();
    expect(damaged.status).toBe(1);
    expect(damaged.stderr.trim()).toBe(JSON.stringify({error:"cutover_rehearsal_failed"}));
  } finally {
    rmSync(folder,{recursive:true,force:true});
  }
},30_000);
