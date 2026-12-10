import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {mkdirSync,readdirSync,readFileSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import process from "node:process";
import {compilerProjectNames} from "../typecheck-projects.mjs";
import {browserProjects,browserShards} from "./workflow-evidence.mjs";

// Compatibility export for the original minimum; actual plans include every derived test group.
export const compilerProjects=Object.freeze(["application","unit","browser-and-tools","postgres-1","postgres-2"]);
const validateReference=reference=>{assert.equal(reference?.version,1);assert.equal(reference.stage,"start");assert.match(reference.sourceHead,/^[a-f0-9]{40}$/u);assert.equal(reference.expectedHead,reference.sourceHead);assert.match(reference.sourceTree,/^[a-f0-9]{40}$/u);for(const key of["testContentSha256","lockSha256"])assert.match(reference[key],/^[a-f0-9]{64}$/u);for(const key of["runId","runAttempt"])assert.match(reference[key],/^\d+$/u);};
const sameSource=(actual,reference,runAttempt=reference.runAttempt)=>{for(const key of["sourceHead","expectedHead","sourceTree","testContentSha256","lockSha256","runId"])assert.equal(actual[key],reference[key],"Exact source evidence required: "+key);assert.equal(actual.runAttempt,runAttempt,"Exact execution attempt evidence required");};
export function selectBuildTypechecks(plan,env,reference,actualHead){
 const names=compilerProjectNames(plan.nativeRootCount,plan.unitRootCount);
 assert(plan.nativeRootCount+plan.unitRootCount<=plan.originalRoots.length,"Native and unit roots must belong to the complete source input set");
 assert.deepEqual(plan.projects.map(project=>project.name).sort(),[...names].sort(),"Every original compiler partition remains mandatory in static");
 const mode=env.ALVILLAS_CI_BUILD_TYPECHECK;
 if(mode===undefined)return{mode:"complete",projects:plan.projects.filter(project=>project.name!=="application")};
 if(mode==="staging-application"){
  assert(env.CI==="true"&&env.GITHUB_ACTIONS==="true"&&env.GITHUB_JOB==="deploy-staging"&&
    env.GITHUB_EVENT_NAME==="push"&&env.GITHUB_REF==="refs/heads/main","Only the protected main staging job may reuse compiler coverage");
  assert(reference?.job==="checks"&&reference.stage==="typecheck-coverage"&&reference.status==="success"&&reference.event==="push","Staging requires successful compiler coverage");
  validateReference({...reference,stage:"start"});
  assert(reference.sourceHead===actualHead?.head&&reference.sourceHead===env.GITHUB_SHA&&reference.sourceTree===actualHead?.tree&&
    reference.runId===env.GITHUB_RUN_ID&&/^\d+$/u.test(env.GITHUB_RUN_ATTEMPT)&&Number(reference.runAttempt)>0&&
    Number(reference.runAttempt)<=Number(env.GITHUB_RUN_ATTEMPT),"Staging compiler coverage must match the exact main source and workflow run");
  assert(reference.allOriginalInputs===true&&reference.nativeRootCount===plan.nativeRootCount&&reference.unitRootCount===plan.unitRootCount);
  assert.deepEqual([...reference.checkedProjects].sort(),[...names].sort(),"Staging requires every original compiler partition");
  const builds=["restore-build",...browserProjects.flatMap(project=>browserShards.map(shard=>`playwright:${project}:${shard}`))];
  assert.deepEqual([...reference.applicationBuilds].sort(),builds.sort(),"Staging requires every exact-source application build");
  return {mode,projects:[]};
 }
 assert.equal(mode,"application","Only the explicit application build mode is supported");
 assert.equal(env.CI,"true");assert.equal(env.GITHUB_ACTIONS,"true");assert(["restore-build","playwright"].includes(env.GITHUB_JOB),"Only independently gated CI build jobs may use static coverage");
 validateReference(reference);
 assert.equal(reference?.stage,"start");assert.equal(reference.job,env.GITHUB_JOB);assert.equal(reference.sourceHead,actualHead);assert.equal(reference.expectedHead,actualHead);
 assert.equal(reference.browserProject,env.GITHUB_JOB==="playwright"?env.CI_BROWSER_PROJECT:null);
 assert.equal(reference.browserShard,env.GITHUB_JOB==="playwright"?Number(env.CI_BROWSER_SHARD):null);
 return{mode,projects:[],reference,nativeRootCount:plan.nativeRootCount,unitRootCount:plan.unitRootCount};
}
export function readTypecheckGate(root,env=process.env){
 const project=env.GITHUB_JOB==="playwright"?"-"+env.CI_BROWSER_PROJECT:"",reference=JSON.parse(readFileSync(join(root,"ci-evidence",env.GITHUB_JOB+project+"-start.json"),"utf8")),head=execFileSync("git",["rev-parse","HEAD"],{cwd:root,encoding:"utf8",stdio:["ignore","pipe","pipe"]}).trim();
 assert.equal(reference.sourceHead,head);assert.equal(reference.expectedHead,head);return{reference,head};
}
export function readStagingTypecheckGate(root,env=process.env){
 assert.match(env.GITHUB_RUN_ID??"",/^\d+$/u);
 assert.match(env.GITHUB_RUN_ATTEMPT??"",/^\d+$/u);
 const directory=join(root,"staging-ci-evidence"),prefix=`verification-checks-${env.GITHUB_RUN_ID}-`;
 const attempts=readdirSync(directory,{withFileTypes:true}).filter(entry=>entry.isDirectory()&&entry.name.startsWith(prefix))
  .map(({name})=>name.slice(prefix.length)).filter(attempt=>/^\d+$/u.test(attempt)&&Number(attempt)<=Number(env.GITHUB_RUN_ATTEMPT))
  .sort((left,right)=>Number(right)-Number(left));
 const [attempt]=attempts;
 assert(attempt,"The exact staging workflow has no compiler coverage artifact");
 const reference=JSON.parse(readFileSync(join(directory,prefix+attempt,"typecheck-coverage.json"),"utf8"));
 assert.equal(reference.runAttempt,attempt,"Compiler coverage must match the recorded artifact attempt");
 const git=(...args)=>execFileSync("git",args,{cwd:root,encoding:"utf8",stdio:["ignore","pipe","pipe"]}).trim();
 assert.equal(git("status","--porcelain","--untracked-files=no"),"","Staging requires the original clean checkout");
 return {reference,head:{head:git("rev-parse","HEAD"),tree:git("rev-parse","HEAD^{tree}")}};
}
export function completeTypecheckEvidence(plan,status,reference,results){
 const names=compilerProjectNames(plan.nativeRootCount,plan.unitRootCount);
 assert(plan.nativeRootCount+plan.unitRootCount<=plan.originalRoots.length,"Native and unit roots must belong to the complete source input set");
 validateReference(reference);
 assert.equal(reference.job,"static");assert.equal(reference.stage,"start");assert.deepEqual(plan.projects.map(project=>project.name).sort(),[...names].sort());
 assert.deepEqual(results.map(result=>result.name).sort(),[...names].sort(),"Every compiler must actually report its result");
 return{...reference,stage:"typecheck-complete",status:status===0&&results.every(result=>result.exitCode===0)?"success":"failure",checkedProjects:results.filter(result=>result.exitCode===0).map(result=>result.name),compilerResults:results,nativeRootCount:plan.nativeRootCount,unitRootCount:plan.unitRootCount,originalRoots:plan.originalRoots.length,sharedContextFiles:plan.shared.length,allOriginalInputs:true};
}
export function completeBuildTypecheckEvidence(selection,status,elapsedMs){
 assert.equal(selection.mode,"application");return{...selection.reference,stage:"build-typecheck",status:status===0?"success":"failure",mode:selection.mode,applicationChecked:status===0,
   independentlyCheckedProjects:compilerProjectNames(selection.nativeRootCount,selection.unitRootCount).filter(name=>name!=="application"),nativeRootCount:selection.nativeRootCount,unitRootCount:selection.unitRootCount,elapsedMs};
}
export function writeTypecheckEvidence(root,name,proof){mkdirSync(join(root,"ci-evidence"),{recursive:true});writeFileSync(join(root,"ci-evidence",name),JSON.stringify(proof,null,2)+"\n",{flag:"wx"});}
export function requireCompleteTypecheckCoverage(reference,staticReport,builds,attempts){
 const names=compilerProjectNames(staticReport.nativeRootCount,staticReport.unitRootCount);
 validateReference(reference);
 const expected=["restore-build",...browserProjects.flatMap(project=>browserShards.map(shard=>`playwright:${project}:${shard}`))],observed=[];
 if(attempts){assert.deepEqual(Object.keys(attempts).sort(),[...expected,"static"].sort());assert(Object.values(attempts).every(attempt=>/^\d+$/u.test(attempt)&&Number(attempt)>0&&Number(attempt)<=Number(reference.runAttempt)));}
 sameSource(staticReport,reference,attempts?.static);assert.equal(staticReport.job,"static");assert.equal(staticReport.stage,"typecheck-complete");assert.equal(staticReport.status,"success");assert.equal(staticReport.allOriginalInputs,true);assert(staticReport.originalRoots>0);assert(staticReport.sharedContextFiles>0);
 assert(staticReport.nativeRootCount+staticReport.unitRootCount<=staticReport.originalRoots,"Native and unit roots must belong to the complete source input set");
 assert.deepEqual([...staticReport.checkedProjects].sort(),[...names].sort(),"Static must independently check all original compiler partitions");
 assert.deepEqual(staticReport.compilerResults.map(result=>result.name).sort(),[...names].sort());assert(staticReport.compilerResults.every(result=>result.exitCode===0&&result.roots>0),"Every original compiler must actually succeed");
 for(const build of builds){const source=build.job+(build.browserProject?`:${build.browserProject}:${build.browserShard}`:"");sameSource(build,reference,attempts?.[source]);assert.equal(build.stage,"build-typecheck");assert.equal(build.status,"success");assert.equal(build.mode,"application");assert.equal(build.applicationChecked,true);
  assert.equal(build.nativeRootCount,staticReport.nativeRootCount,"Every exact-source build must discover the same native inputs");assert.equal(build.unitRootCount,staticReport.unitRootCount,"Every exact-source build must discover the same unit inputs");assert.deepEqual([...build.independentlyCheckedProjects].sort(),names.filter(name=>name!=="application").sort());observed.push(source);}
 assert.deepEqual(observed.sort(),expected.sort(),"Every independent production build must retain application checking");
 return{...reference,stage:"typecheck-coverage",status:"success",checkedProjects:names,nativeRootCount:staticReport.nativeRootCount,unitRootCount:staticReport.unitRootCount,applicationBuilds:observed,...(attempts?{executionAttempts:attempts}:{}),allOriginalInputs:true};
}
