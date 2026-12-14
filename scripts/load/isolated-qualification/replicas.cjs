// Scope strictly to this loopback fixture. No response changes or interception.
const {channel}=require("node:diagnostics_channel");
const {randomUUID}=require("node:crypto");
const cluster=require("node:cluster");
const {join}=require("node:path");
const fs=require("node:fs");
const http=require("node:http");
const assert=require("node:assert/strict");
const {setTimeout:delay}=require("node:timers/promises");
const root=process.env.RUNNER_TEMP;
assert.equal(process.env.PGHOST,"127.0.0.1");
assert.equal(process.env.PGPORT,"55550");
assert.equal(process.env.PGDATABASE,"alvillas_load_hosted_qa_dec11");
const stamp=id=>join(root,"qa-probe-"+id);
if(cluster.isWorker){
  const stampFinished=({request,response})=>{
    const probe=request.headers["x-load-readiness"];
    if(typeof probe!=="string"||!/^[a-f0-9-]{36}$/u.test(probe))return;
    assert.equal(response.statusCode,200);
    fs.writeFileSync(stamp(probe),String(cluster.worker.id),{flag:"wx",mode:0o600});
    if(request.url.startsWith('/api/sync/pull?'))channel("http.server.response.finish").unsubscribe(stampFinished);
  };
  channel("http.server.response.finish").subscribe(stampFinished);
}

async function read(agent,path,cookie){
  const id=randomUUID(),start=performance.now();
  const data=await new Promise((resolve,reject)=>{
    const headers={"x-load-readiness":id,"cache-control":"no-cache"};
    if(cookie)headers.cookie=cookie;
    const req=http.get({hostname:"127.0.0.1",port:55515,path,agent,headers},res=>{
      const parts=[];
      res.on("error",()=>reject(Error("Readiness response interrupted")));
      res.on("data",chunk=>parts.push(chunk));
      res.on("end",()=>res.statusCode===200?resolve(Buffer.concat(parts).toString("utf8")):reject(Error("Readiness response status "+res.statusCode)));
    });
    req.on("error",()=>reject(Error("Readiness connection interrupted")));
    req.setTimeout(30000,()=>req.destroy());
  });
  const ms=Math.round((performance.now()-start)*1000)/1000;
  for(let i=0;i<100&&!fs.existsSync(stamp(id));i++)await delay(5);
  const worker=Number(fs.readFileSync(stamp(id),"utf8"));
  assert(Number.isSafeInteger(worker)&&worker>0);
  return {worker,data,ms};
}

// Qualify every worker's identity before sending any session. A worker
// only receives one application probe per surface. Avoid retries on failures.
module.exports=async function qualify(volume,admin,fieldCookie,field){
  assert.equal(cluster.isPrimary,true);
  assert.equal(volume.revision,process.env.ALVILLAS_LOAD_EXPECTED_SHA);
  const evidence=join(root,"alvillas-capacity-evidence");
  const {processes}=JSON.parse(fs.readFileSync(join(evidence,"worker-counts.json"),"utf8"));
  assert([2,3].includes(processes));
  const agents=[], selected=new Map();
  try {
    for(let round=0;round<4&&selected.size<processes;round++){
      const sockets=Array.from({length:processes},()=>{
        const agent=new http.Agent({keepAlive:true,maxSockets:1,maxFreeSockets:1});
        agents.push(agent);return agent;
      });
      const responses=await Promise.all(sockets.map(agent=>read(agent,"/api/version")));
      for(const [i,res] of responses.entries()){
        const info=JSON.parse(res.data);
        assert(info.service==="alvillas-os"&&info.version===volume.revision);
        if(!selected.has(res.worker))selected.set(res.worker,sockets[i]);
      }
    }
    assert.equal(selected.size,processes);
    const measurements=await Promise.all([...selected.entries()].map(async([worker,agent])=>{
      const directory=await read(agent,"/en/app/properties",admin);
      assert(directory.worker===worker&&directory.data.includes('data-testid="properties-page"'));
      const report=await read(agent,"/en/app/reports/company?fromOn="+volume.reportFrom+"&toOn="+volume.throughOn,admin);
      assert(report.worker===worker&&report.data.includes('data-testid="company-performance-report"')&&report.data.includes("/en/app/reports/company/download/CSV"));
      const pull=await read(agent,"/api/sync/pull?organization_id="+volume.organizationId+"&actor_user_id="+field.id+"&mode=assigned",fieldCookie);
      const payload=JSON.parse(pull.data);
      assert(pull.worker===worker&&payload.organization_id===volume.organizationId&&payload.actor_user_id===field.id);
      assert(payload.op_schema_version===1&&payload.tasks.some(t=>t.id===field.taskId&&t.canEdit===true));
      return {worker,directory:directory.ms,report:report.ms,field:pull.ms};
    }));
    fs.writeFileSync(join(evidence,"worker-readiness.json"),JSON.stringify({revision:volume.revision,measurements}),{flag:"wx"});
  } finally {for(const agent of agents)agent.destroy()}
}
