import { open, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { CutoverInputError, cutoverHeaders, planCutover } from "@/platform/imports/cutover";

async function run() {
  const [directory, origin, ...other]=process.argv.slice(2);
  if (directory==="--headers") {
    console.log(JSON.stringify(cutoverHeaders));
    return;
  }
  if (!directory || other.length) throw new Error();
  const folder=await realpath(directory);
  async function read(file:string) {
    const path=resolve(folder,file);
    if (await realpath(path)!==path) throw new CutoverInputError(file);
    const handle=await open(path,"r");
    try {
      const stat=await handle.stat();
      if (!stat.isFile() || stat.size>8*1024*1024) throw new CutoverInputError(file);
      return new TextDecoder("utf-8",{fatal:true}).decode(await handle.readFile());
    } finally { await handle.close(); }
  }
  const manifest:unknown=JSON.parse(await read("manifest.json"));
  const packet={manifest,properties:await read("properties.csv"),prices:await read("prices.csv"),
    ownership:await read("ownership.csv"),stock:await read("stock.csv"),openings:await read("openings.csv")};
  const plan=planCutover(packet);
  if (Buffer.byteLength(JSON.stringify(packet))>8*1024*1024) throw new CutoverInputError("packet");
  if (!origin) {
    console.log(JSON.stringify({checked:true,rehearsed:false,digest:plan.digest}));
    return;
  }
  const url=new URL(origin);
  if (url.origin!==origin || !["http:","https:"].includes(url.protocol) ||
    !["localhost","127.0.0.1","[::1]"].includes(url.hostname)) throw new Error();
  const {chromium}=await import("@playwright/test");
  const browser=await chromium.launch({headless:false});
  try {
    const page=await browser.newPage({serviceWorkers:"block"});
    await page.goto(origin+"/en/login");
    await page.waitForURL(u=>u.origin===origin && /^\/(en|fr|ar)\/app\/?$/u.test(u.pathname),{timeout:300_000});
    const response=await page.request.post(origin+"/api/operations/cutover/rehearse",{
      headers:{origin},data:packet,timeout:150_000,maxRedirects:0
    });
    if (!response.ok()) throw new Error();
    const result:unknown=await response.json();
    if (!result || typeof result!=="object" || !("rolledBack" in result) || result.rolledBack!==true ||
        !("digest" in result) || result.digest!==plan.digest) throw new Error();
    console.log(JSON.stringify({checked:true,rehearsed:true,rolledBack:true,digest:plan.digest}));
  } finally { await browser.close(); }
}
void run().catch((error:unknown)=>{
  console.error(JSON.stringify(error instanceof CutoverInputError ? {invalid:error.file,row:error.row} : {error:"cutover_rehearsal_failed"}));
  process.exitCode=1;
});
