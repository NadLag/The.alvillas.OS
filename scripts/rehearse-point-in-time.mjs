import process from "node:process";
import console from "node:console";
import { randomUUID,randomBytes,createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { appendFileSync,copyFileSync,existsSync,lstatSync,mkdirSync,mkdtempSync,
  realpathSync,rmSync,unlinkSync,writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename,dirname,join,resolve,delimiter } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const scripts=dirname(fileURLToPath(import.meta.url)),project=dirname(scripts);
const local="127.0.0.1";
const digest=data=>createHash("sha256").update(data).digest("hex");
const requireThat=(predicate,message)=>{if(!predicate)throw Error(message)};
const pgTools=["initdb","pg_ctl","pg_basebackup","pg_verifybackup","pg_waldump","createdb","psql"];

async function choosePort() {
  const listener=createServer();
  await new Promise((ok,fail)=>listener.once("error",fail).listen(0,local,ok));
  const port=listener.address().port;
  await new Promise(ok=>listener.close(ok));
  return String(port);
}

function run(executable,args,env,step,timeout=120000,input) {
  // A server started by pg_ctl can retain inherited pipe handles after its parent exits on Windows.
  const serverStart=step==="start source" || step==="start recovered";
  const result=spawnSync(executable,args,{cwd:project,windowsHide:true,encoding:"utf8",timeout,input,
    maxBuffer:16*1024*1024,env,stdio:serverStart?"ignore":[input?"pipe":"ignore","pipe","pipe"]});
  // Database errors can echo statements, fixture data or a connection string.
  if(result.status!==0){
    const detail=(result.stdout??"")+" "+(result.stderr??"");
    const code=detail.match(/\bP\d{4}\b/u)?.[0]??(["Hook timed out","Test timed out","AssertionError","permission denied","Cannot find module"]
      .find(text=>detail.includes(text))??"");
    throw Error(("Recovery rehearsal failed at "+step+" "+code).trim());
  }
  return serverStart?"":result.stdout.trim();
}

export function recoveryEnvironment(input) {
  const env={};
  for(const [key,value] of Object.entries(input)){
    if(/^(Path|SystemRoot|COMSPEC|WINDIR|TEMP|TMP|TMPDIR|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|PATHEXT|LANG|LC_ALL|PRISMA_QUERY_ENGINE_LIBRARY)$/iu.test(key))env[key]=value;
  }
  return env;
}

export function retainedTables(names) {
  const tables=names.split(/\r?\n/u).sort();
  requireThat(["_prisma_migrations","organization","financial_transaction","posting","audit_log","team_wallet"].every(name=>tables.includes(name)) &&
    tables.every(name=>/^[a-z_][a-z0-9_]*$/u.test(name)),"Unexpected recovery catalog");
  return tables;
}

export async function rehearsePointInTime(binaryFolder) {
  requireThat(Boolean(binaryFolder),"Supply the local PostgreSQL 18 binary directory");
  const bin=realpathSync(binaryFolder);
  const exe=name=>join(bin,name+(process.platform==="win32"?".exe":""));
  const env=recoveryEnvironment(process.env);
  const pathName=Object.keys(env).find(key=>key.toLowerCase()==="path")??"PATH";
  env[pathName]=[dirname(process.execPath),bin,env[pathName]].filter(Boolean).join(delimiter);
  for(const name of pgTools)requireThat(/\b18\.\d+/u.test(run(exe(name),["--version"],env,name+" version")),"PostgreSQL 18 tools required");
  const parent=realpathSync(tmpdir());
  const root=mkdtempSync(join(parent,"alvillas-pitr-"));
  const source=join(root,"source"),restored=join(root,"recovered"),archive=join(root,"archive");
  const password=randomBytes(32).toString("hex"),pw=join(root,"init-password");
  const db="alvillas_automation_pitr_"+randomUUID().replaceAll("-","");
  const port=await choosePort();
  Object.assign(env,{PGPASSWORD:password,PGPORT:port,PGHOST:local,PGUSER:"postgres",PGCONNECT_TIMEOUT:"5",PGTZ:"UTC",TZ:"UTC"});
  const pg=(name,args,step,timeout)=>run(exe(name),args,env,step,timeout);
  const sql=(query,step)=>run(exe("psql"),["-X","-w","-qAt","-v","ON_ERROR_STOP=1","-d",db,"-f","-"],
    env,step,120000,query+";\n");
  const configure=(dir,body)=>appendFileSync(join(dir,"postgresql.auto.conf"),"\n"+body.trim()+"\n");
  const running=new Set();
  function start(dir,number){
    requireThat([source,restored].includes(dir) && realpathSync(dir)===dir,"Unexpected rehearsal data directory");
    running.add(dir);
    pg("pg_ctl",["start","-D",dir,"-l",join(root,basename(dir)+".log"),"-o","-p "+number+" -h "+local,"-w","-t","90"],"start "+basename(dir));
  }
  function stop(dir){
    if(existsSync(join(dir,"postmaster.pid")))pg("pg_ctl",["stop","-D",dir,"-m","fast","-w","-t","60"],"stop "+basename(dir));
    running.delete(dir);
  }
  function identity(dir){
    requireThat(realpathSync(sql("SHOW data_directory","server directory"))===dir,"The local cluster changed");
    return sql("SELECT system_identifier::text FROM pg_control_system()","cluster identity");
  }
  function snapshot(){
    const tables=retainedTables(sql("SELECT tablename FROM pg_tables WHERE schemaname='public'","catalog"));
    const hashes=sql(tables.map(name=>
      "SELECT '"+name+"',count(*),encode(sha256(convert_to(coalesce(string_agg(to_jsonb(t)::text,E'\\n' ORDER BY to_jsonb(t)::text),''),'UTF8')),'hex') FROM public.\""+name+"\" t"
    ).join(";\n"),"row fingerprints");
    const rows=hashes.split(/\r?\n/u);
    requireThat(rows.length===tables.length && rows.every((line,index)=>line.startsWith(tables[index]+"|") &&
      /^[a-z_][a-z0-9_]*\|\d+\|[a-f0-9]{64}$/u.test(line)),"Incomplete row comparison");
    const count=name=>Number(rows[tables.indexOf(name)].split("|")[1]);
    return {tables:tables.length,migrations:count("_prisma_migrations"),audit:count("audit_log"),
      journals:count("financial_transaction"),postings:count("posting"),digest:digest(hashes)};
  }
  function populate(file){
    requireThat(env.PGPORT===port&&identity(source)===system,"Only populate the original isolated rehearsal");
    const url="postgresql://postgres:"+password+"@"+local+":"+port+"/"+db+"?schema=public";
    const vitest=join(project,"node_modules","vitest","vitest.mjs");
    const localEnv={...env,DATABASE_URL:url,TEST_DATABASE_URL:url,NO_COLOR:"1"};
    if(!beforeLoaded){
      run(process.execPath,[join(project,"node_modules","prisma","build","index.js"),"migrate","deploy"],localEnv,"migrate disposable database",240000);
      beforeLoaded=true;
    }
    const output=run(process.execPath,[vitest,"run","--maxWorkers=1","--retry=0","tests/integration/"+file+".test.ts"],
      localEnv,"native "+file,240000);
    requireThat(/Tests\s+\d+ passed \(\d+\)/u.test(output)&&!/\d+ (?:skipped|failed|todo)\b/u.test(output),"Incomplete "+file+" fixture run");
  }
  let system,beforeLoaded=false;
  try{
    mkdirSync(archive,{mode:0o700});
    copyFileSync(join(scripts,"pitr-wal-copy.mjs"),join(root,"wal-copy.mjs"));
    writeFileSync(pw,password+"\n",{flag:"wx",mode:0o600});
    try{
      pg("initdb",["-D",source,"--locale=C","-E","UTF8","--auth=scram-sha-256","--username=postgres","--pwfile="+pw],"initialize");
    }finally{unlinkSync(pw)}
    configure(source,[
      "listen_addresses = '127.0.0.1'","shared_buffers = '64MB'","max_wal_size = '256MB'","min_wal_size = '32MB'",
      "wal_level = replica","archive_mode = on","log_parameter_max_length = 0","log_parameter_max_length_on_error = 0",
      "archive_command = 'node ../wal-copy.mjs archive \"%p\" \"%f\"'"
    ].join("\n"));
    start(source,port);
    pg("createdb",["-w",db],"create disposable database");
    system=identity(source);
    populate("payment-account");
    const before=snapshot();
    requireThat(before.audit>0&&before.migrations>0,"Missing migrated data");
    pg("pg_basebackup",["-h",local,"-p",port,"-U","postgres","-w","-D",restored,"--checkpoint=fast","-X","stream",
      "--manifest-checksums=SHA256"],"verified physical capture",240000);
    pg("pg_verifybackup",[restored],"verify physical capture");
    populate("financial-transfers");
    const target=snapshot();
    requireThat(target.audit>before.audit&&target.postings>before.postings&&target.journals>before.journals,"No journal replay evidence");
    const cutoff=sql("SELECT clock_timestamp() AT TIME ZONE 'UTC'","cutoff");
    requireThat(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d+)?$/u.test(cutoff),"Invalid server cutoff");
    await delay(50);
    populate("payment-account");
    const later=snapshot();
    requireThat(later.audit>target.audit&&later.digest!==target.digest,"No later transaction");
    const last=sql("SELECT pg_walfile_name(pg_switch_wal())","close WAL segment");
    requireThat(/^[A-F0-9]{24}$/u.test(last),"Unexpected WAL segment");
    for(let i=0;i<120 && sql("SELECT coalesce(last_archived_wal,'') FROM pg_stat_archiver","archive progress")!==last;i++)await delay(250);
    requireThat(existsSync(join(archive,last)) && sql("SELECT failed_count FROM pg_stat_archiver","archive health")==="0","Incomplete archive");
    const started=Date.now();
    let recoveryPort=await choosePort();
    while(recoveryPort===port)recoveryPort=await choosePort();
    configure(restored,[
      "archive_mode = off","hot_standby = on","restore_command = 'node ../wal-copy.mjs restore \"%p\" \"%f\"'",
      "recovery_target_time = '"+cutoff+" UTC'","recovery_target_inclusive = on","recovery_target_action = pause"
    ].join("\n"));
    writeFileSync(join(restored,"recovery.signal"),"",{flag:"wx"});
    start(restored,recoveryPort);
    env.PGPORT=recoveryPort;
    requireThat(identity(restored)===system,"Restore changed the cluster identity");
    const paused=()=>sql("SELECT pg_is_in_recovery() AND current_setting('transaction_read_only')='on' AND pg_get_wal_replay_pause_state()='paused'","recovery pause")==="t";
    for(let i=0;i<120&&!paused();i++)await delay(250);
    requireThat(paused(),"Restore did not stop read-only at the target");
    const recovered=snapshot();
    requireThat(recovered.digest===target.digest&&recovered.digest!==before.digest&&recovered.digest!==later.digest,"History differs at the requested point");
    const recoveryMs=Date.now()-started;
    env.PGPORT=port;
    requireThat(identity(source)===system&&snapshot().digest===later.digest,"The original history changed");
    return {syntheticOnly:true,readOnlyTarget:true,baseVerified:true,cutoff:cutoff+" UTC",before,target,later,recovered,recoveryMs,sourcePreserved:true};
  }finally{
    for(const dir of [...running].reverse())stop(dir);
    if(!running.size && dirname(root)===parent && realpathSync(root)===root && !lstatSync(root).isSymbolicLink() &&
       /^alvillas-pitr-[A-Za-z0-9]+$/u.test(basename(root)) && [source,restored].every(dir=>!existsSync(join(dir,"postmaster.pid"))))
      rmSync(root,{recursive:true,force:false,maxRetries:4});
  }
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  try{console.log(JSON.stringify(await rehearsePointInTime(process.argv[2])))}
  catch(error){
    const message=error instanceof Error && /^Recovery rehearsal failed at [a-zA-Z0-9_ -]+$/u.test(error.message)?error.message:"Isolated recovery verification failed";
    console.error(message);process.exitCode=1;
  }
}
