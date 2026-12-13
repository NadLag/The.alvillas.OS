import { randomUUID } from "node:crypto";
import { z } from "zod";
import { serviceName } from "@/platform/health/service-info";
import { readBoundedResponseBytes } from "@/platform/http/read-exact-response";
import { captureException,type SentryTransport } from "./sentry";

const origins={
  staging:"https://the-alvillas-os-staging.vercel.app",
  production:"https://the-alvillas-os-nadirlagnadi-6231s-projects.vercel.app"
};
const deadline=z.number().int().positive().max(2147483647);
const version=z.string().regex(/^[a-f0-9]{40}$/u);
export const monitorInput=z.strictObject({
  target:z.enum(["staging","production"]),expected:version,timeoutMs:deadline,freshnessMs:deadline,
  alert:z.boolean(),requiredProviders:z.array(z.string().regex(/^[a-z][a-z_0-9]*$/u)).max(50)
});
const heartbeat=z.object({service:z.literal(serviceName),version,timestamp:z.iso.datetime()});
const build=heartbeat.extend({environment:z.string(),commitRef:z.string(),deploymentId:z.string().min(1)});
const readiness=z.object({
  status:z.enum(["ready","not_ready"]),service:build,
  checks:z.array(z.object({name:z.string().min(1),status:z.enum(["ok","missing","error"]),required:z.boolean().optional()})).max(100)
});
const routes=["health","version","readiness"] as const;
type Route=typeof routes[number];
type Finding="unreachable"|"redirect"|"timeout"|"http"|"malformed"|"stale"|"release"|"environment"|
  "cache"|"deployment"|"database"|"timezone_data"|"required_dependency"|"not_ready";
type Observation={endpoint:Route;elapsedMs:number;status:number|null;findings:Finding[];deployment?:string};
type MonitorOptions={
  request?:typeof fetch;transport?:SentryTransport;now?:()=>number;
  env?:Record<string,string|undefined>
};

export async function monitorRelease(raw:unknown,options:MonitorOptions={}) {
  const input=monitorInput.parse(raw),requestId=randomUUID();
  const env=options.env??process.env,request=options.request??fetch,now=options.now??Date.now;
  const headers=new Headers({accept:"application/json"});
  if(env.VERCEL_AUTOMATION_BYPASS_SECRET)headers.set("x-vercel-protection-bypass",env.VERCEL_AUTOMATION_BYPASS_SECRET);
  const probe=async(endpoint:Route):Promise<Observation>=>{
    const begin=performance.now(),signal=AbortSignal.timeout(input.timeoutMs);
    const observation:Observation={endpoint,elapsedMs:0,status:null,findings:[]};
    const add=(finding:Finding)=>{if(!observation.findings.includes(finding))observation.findings.push(finding)};
    try {
      const response=await request(origins[input.target]+"/api/"+endpoint,{headers,signal,redirect:"manual",cache:"no-store"});
      const {status}=response;
      observation.status=status;
      if(status>=300&&status<400)add("redirect");
      else if(status!==200 && !(endpoint==="readiness"&&status===503))add("http");
      if(observation.findings.length){await response.body?.cancel();return observation}
      if(response.headers.get("content-type")?.split(";")[0].trim().toLowerCase()!=="application/json"){
        add("malformed");await response.body?.cancel();return observation;
      }
      const content:unknown=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(await readBoundedResponseBytes(response,64*1024)));
      const ready=endpoint==="readiness"?readiness.parse(content):null;
      const release=endpoint==="health"?null:ready?.service??build.parse(content);
      const service=release??heartbeat.extend({status:z.literal("ok")}).parse(content);
      if(service.version!==input.expected)add("release");
      if(Math.abs(now()-Date.parse(service.timestamp))>input.freshnessMs)add("stale");
      if(release){
        observation.deployment=release.deploymentId;
        if(release.environment!==(input.target==="staging"?"preview":"production") || release.commitRef!=="main")add("environment");
      }
      if(ready){
        if(!response.headers.get("cache-control")?.toLowerCase().split(",").some(v=>v.trim()==="no-store"))add("cache");
        const checks=new Map(ready.checks.map(c=>[c.name,c]));
        if(checks.size!==ready.checks.length)add("malformed");
        if(checks.get("database")?.status!=="ok")add("database");
        if(checks.get("timezone_data")?.status!=="ok")add("timezone_data");
        if(ready.checks.some(c=>c.required!==false&&c.status!=="ok") ||
          input.requiredProviders.some(name=>checks.get("provider:"+name)?.status!=="ok"))add("required_dependency");
        if(ready.status!=="ready"||status!==200)add("not_ready");
      }
    }catch{
      add(signal.aborted?"timeout":observation.status===null?"unreachable":"malformed");
    }finally{
      observation.elapsedMs=Math.round(performance.now()-begin);
    }
    return observation;
  };
  const observations=await Promise.all(routes.map(probe));
  if(observations[1].deployment && observations[2].deployment && observations[1].deployment!==observations[2].deployment)
    observations[2].findings.push("deployment");
  const safe=observations.map(({endpoint,elapsedMs,status,findings})=>({endpoint,elapsedMs,status,findings}));
  const healthy=safe.every(row=>row.findings.length===0);
  let delivery:"healthy"|"disabled"|"accepted"|"unavailable"=healthy?"healthy":"disabled";
  if(!healthy&&input.alert){
    const result=await captureException(new Error("ALVILLAS release readiness failure"),{
      source:"job",requestId,tags:{target:input.target,operation:"release-monitor"},extra:{checks:safe}
    },{
      env:{SENTRY_DSN:env.SENTRY_DSN,SENTRY_ENVIRONMENT:input.target,VERCEL_GIT_COMMIT_SHA:input.expected},
      transport:options.transport??((url,init)=>fetch(url,{...init,redirect:"error",signal:AbortSignal.timeout(input.timeoutMs)}))
    });
    delivery=result.sent?"accepted":"unavailable";
  }
  return {requestId,target:input.target,expected:input.expected,healthy,delivery,checks:safe};
}
