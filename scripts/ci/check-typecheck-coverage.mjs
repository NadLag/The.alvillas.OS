import {readFileSync} from "node:fs";
import {join} from "node:path";
import process from "node:process";
import console from "node:console";
import {requireCompleteTypecheckCoverage,writeTypecheckEvidence} from "./typecheck-evidence.mjs";
import {readSelectedEvidence} from "./workflow-evidence.mjs";

const directory=process.argv[2]??"ci-typecheck-evidence",read=file=>JSON.parse(readFileSync(file,"utf8")),reference=read("ci-evidence/checks-start.json");
const evidence=readSelectedEvidence(reference,directory);
const staticEvidence=evidence.static;
const buildEvidence=Object.fromEntries(Object.entries(evidence).filter(([job])=>job==="restore-build"||job.startsWith("playwright:")));
const builds=Object.values(buildEvidence).map(({folder})=>read(join(folder,"build-typecheck.json")));
const attempts=Object.fromEntries(Object.entries({static:staticEvidence,...buildEvidence}).map(([key,value])=>[key,value.runAttempt]));
const proof=requireCompleteTypecheckCoverage(reference,read(join(staticEvidence.folder,"typecheck-complete.json")),builds,attempts);
writeTypecheckEvidence(process.cwd(),"typecheck-coverage.json",proof);console.log(JSON.stringify({sourceHead:proof.sourceHead,checkedProjects:proof.checkedProjects,applicationBuilds:proof.applicationBuilds,allOriginalInputs:true}));
