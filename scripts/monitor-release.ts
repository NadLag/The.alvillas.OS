import { parseArgs } from "node:util";
import { monitorRelease } from "@/platform/observability/release-monitor";

async function main(){
  const {values}=parseArgs({strict:true,allowPositionals:false,options:{
    target:{type:"string"},expected:{type:"string"},alert:{type:"boolean",default:false},
    "timeout-ms":{type:"string"},"freshness-ms":{type:"string"},require:{type:"string",multiple:true}
  }});
  const result=await monitorRelease({target:values.target,expected:values.expected,alert:values.alert,requiredProviders:values.require??[],
    timeoutMs:Number(values["timeout-ms"]),freshnessMs:Number(values["freshness-ms"])});
  console.log(JSON.stringify(result));
  if(!result.healthy)process.exitCode=result.delivery==="unavailable"?2:1;
}
void main().catch(()=>{
  console.error("Release monitor could not run. Check the target, expected commit and positive millisecond limits.");
  process.exitCode=2;
});
