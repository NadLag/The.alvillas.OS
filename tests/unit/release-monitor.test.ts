import { expect,it,vi } from "vitest";
import { monitorRelease } from "@/platform/observability/release-monitor";

const expected="a".repeat(40);
const input={target:"staging",expected,alert:false,timeoutMs:2000,freshnessMs:5000,requiredProviders:[]};
const now=Date.parse("2026-01-05T15:00:00.000Z"),clock=()=>now;
const heartbeat={service:"alvillas-os",version:expected,timestamp:new Date(now).toISOString()};
const build={...heartbeat,environment:"preview",commitRef:"main",deploymentId:"first"};
const checks=[{name:"database",status:"ok"},{name:"timezone_data",status:"ok",required:true},
  {name:"provider:email",status:"missing",required:false}];
const noStore={headers:{"cache-control":"no-store"}};
const ready={service:build,status:"ready",checks};
function respond(endpoint:string,override:Record<string,()=>Response>={}){
  if(override[endpoint])return override[endpoint]();
  if(endpoint==="/api/health")return Response.json({...heartbeat,status:"ok"},noStore);
  if(endpoint==="/api/version")return Response.json(build,noStore);
  if(endpoint==="/api/readiness")return Response.json(ready,{headers:{"cache-control":"no-store"}});
  throw Error("Unexpected route");
}
const requestUrl=(url:Parameters<typeof fetch>[0])=>new URL(url instanceof Request?url.url:url);
const requestWith=(override:Record<string,()=>Response>):typeof fetch=>url=>Promise.resolve(respond(requestUrl(url).pathname,override));
it("requires a fresh and consistent deployment and ignores optional providers unless required",async()=>{
  const paths:string[]=[];
  const request:typeof fetch=(url,init)=>{
    const path=requestUrl(url);
    expect(path.origin).toBe("https://the-alvillas-os-staging.vercel.app");
    expect(init?.redirect).toBe("manual");
    expect(init?.cache).toBe("no-store");
    paths.push(path.pathname);
    return Promise.resolve(respond(path.pathname));
  };
  const transport=vi.fn();
  const result=await monitorRelease({...input,alert:true},{request,transport,now:clock,env:{}});
  expect(result.healthy).toBe(true);
  expect(paths.sort()).toEqual(["/api/health","/api/readiness","/api/version"]);
  expect(transport).not.toHaveBeenCalled();
  const unavailable=await monitorRelease({...input,requiredProviders:["email"]},{request,now:clock,env:{}});
  expect(unavailable.delivery).toBe("disabled");
  expect(unavailable.checks[2].findings).toEqual(["required_dependency"]);
});
it("reports a single bounded alert with no response values, request authorization or redirect targets",async()=>{
  const marker="private-monitor-fixture";
  const alerts:string[]=[];
  const request=requestWith({
    "/api/version":()=>new Response(null,{status:302,headers:{location:"https://example.invalid/"+marker}}),
    "/api/health":()=>{throw Error(marker)},
    "/api/readiness":()=>Response.json({...ready,status:"not_ready",checks:[...checks.slice(1),
      {name:"database",status:"missing",detail:marker}]},{status:503,headers:{"cache-control":"no-store"}})
  });
  const result=await monitorRelease({...input,alert:true},{request,now:clock,
    env:{VERCEL_AUTOMATION_BYPASS_SECRET:marker,SENTRY_DSN:"https://abcdef@example.invalid/12"},
    transport:(_,init)=>{alerts.push(init.body);return Promise.resolve({ok:true,status:200,text:()=>Promise.resolve("")})}});
  expect(alerts).toHaveLength(1);
  expect(alerts[0]).toContain("release-monitor");
  expect(alerts[0]).toContain("database");
  expect(result.healthy).toBe(false);
  expect(result.delivery).toBe("accepted");
  expect(result.checks.map(c=>c.findings)).toEqual([["unreachable"],["redirect"],["database","required_dependency","not_ready"]]);
  expect(JSON.stringify({result,alerts})).not.toContain(marker);
});
it("fails if dependencies are missing, stale or inconsistent even on HTTP 200",async()=>{
  const request=requestWith({
    "/api/version":()=>Response.json({...build,version:"b".repeat(40),commitRef:"other",deploymentId:"second"},noStore),
    "/api/readiness":()=>Response.json({...ready,checks:[checks[0],checks[0]]}),
    "/api/health":()=>Response.json({...heartbeat,status:"ok",timestamp:new Date(now-5001).toISOString()},noStore)
  });
  const result=await monitorRelease({...input,alert:true},{request,now:clock,env:{}});
  expect(result.delivery).toBe("unavailable");
  expect(result.checks.map(c=>c.findings)).toEqual([["stale"],["release","environment"],["cache","malformed","timezone_data","deployment"]]);
});
it("bounds bodies and rejects unexpected content types or HTML behind a successful response",async()=>{
  const request=requestWith({
    "/api/version":()=>Response.json({payload:"a".repeat(65536)}),
    "/api/health":()=>new Response("login",{status:200}),
    "/api/readiness":()=>new Response("bad",{status:502})
  });
  const result=await monitorRelease(input,{request,now:clock,env:{}});
  expect(result.checks.map(c=>c.findings)).toEqual([["malformed"],["malformed"],["http"]]);
});
it("refuses arbitrary hosts, unexpected parameters and nonpositive deadlines before any probe",async()=>{
  const request=vi.fn();
  for(const value of [{target:"https://unrelated.invalid"},{url:"https://unrelated.invalid"},{timeoutMs:0},{expected:"main"},{freshnessMs:-1}])
    await expect(monitorRelease({...input,...value},{request,env:{}})).rejects.toThrow();
  expect(request).not.toHaveBeenCalled();
});
it("times out each probe and reports unavailable delivery without disclosing transport details",async()=>{
  const marker="isolated-monitor-transport";
  const request:typeof fetch=async(_,init)=>new Promise((_,reject)=>{
    const signal=init?.signal;
    if(!signal || signal.aborted)reject(new Error(marker));
    else signal.addEventListener("abort",()=>reject(new Error(marker)),{once:true});
  });
  const transport=vi.fn(()=>Promise.reject(new Error(marker)));
  const result=await monitorRelease({...input,timeoutMs:10,alert:true},{
    request,transport,now:clock,env:{SENTRY_DSN:"https://abcdef@example.invalid/12"}
  });
  expect(result.checks.map(c=>c.findings)).toEqual([["timeout"],["timeout"],["timeout"]]);
  expect(result.delivery).toBe("unavailable");
  expect(transport).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(result)).not.toContain(marker);
});
it("rejects a preview build served from the production origin",async()=>{
  const paths:string[]=[];
  const request:typeof fetch=url=>{
    const path=requestUrl(url);
    paths.push(path.origin);
    return Promise.resolve(respond(path.pathname));
  };
  const result=await monitorRelease({...input,target:"production"},{request,now:clock,env:{}});
  expect([...new Set(paths)]).toEqual(["https://the-alvillas-os-nadirlagnadi-6231s-projects.vercel.app"]);
  expect(result.checks.map(c=>c.findings)).toEqual([[],["environment"],["environment"]]);
});

it("rejects cacheable health and version responses even for a matching fresh deployment",async()=>{
  const request=requestWith({
    "/api/health":()=>Response.json({...heartbeat,status:"ok"},{headers:{"cache-control":"public, max-age=60"}}),
    "/api/version":()=>Response.json(build)
  });
  const result=await monitorRelease(input,{request,now:clock,env:{}});
  expect(result.healthy).toBe(false);
  expect(result.checks.map(c=>c.findings)).toEqual([["cache"],["cache"],[]]);
});
