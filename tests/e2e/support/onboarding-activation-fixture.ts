import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {resolve} from "node:path";
import {readFile} from "node:fs/promises";
import {z} from "zod";
import type {OnboardingActivationPolicy} from "@/modules/onboarding/domain/onboarding-activation-policy";

const prepared=z.object({organizationId:z.uuid(),accountId:z.uuid(),sessionId:z.uuid(),reviewRevisionId:z.uuid(),propertyId:z.uuid(),propertyName:z.string().min(1)}).strict(),completed=z.object({propertyStatus:z.literal("ACTIVE"),phaseCount:z.literal(13),completedEffects:z.literal(5),tasks:z.literal(2),documents:z.literal(2),delivered:z.literal(1)}).strict();
const continuation=z.object({outboxEventId:z.uuid()}).strict();
const workflowContinuation=z.object({activationId:z.uuid(),outboxEventId:z.uuid()}).strict();
type Common={organizationId:string;accountId:string;origin:string;output:string};
type Activation=Common&{sessionId:string;idempotencyKey:string};
type Approval={effectOrder:OnboardingActivationPolicy["effects"]};
type ExistingReview={sessionId:string;reviewRevisionId:string};
type FixtureInput=(Common&({mode:"prepare"}|({mode:"prepareApproval"}&Approval)|({mode:"prepareExistingReview"}&ExistingReview)))|(Activation&({mode:"throughDocuments"}|{mode:"workflows"}|{mode:"awaitDelivery";outboxEventId:string}|{mode:"complete";outboxEventId?:string}));
async function worker(input:FixtureInput){await promisify(execFile)(process.execPath,[resolve("node_modules/tsx/dist/cli.mjs"),resolve("tests/e2e/support/onboarding-activation-fixture-worker.ts"),JSON.stringify(input)],{env:process.env,windowsHide:true,timeout:600000,maxBuffer:2*1024*1024});return JSON.parse(await readFile(input.output,"utf8"))as unknown;}
export async function prepareNativeActivationBrowserFixture(input:Common){return prepared.parse(await worker({...input,mode:"prepare"}));}
export async function prepareNativeActivationApprovalBrowserFixture(input:Common&Approval){return prepared.parse(await worker({...input,mode:"prepareApproval"}));}
export async function publishNativeActivationDocumentsBrowserFixture(input:Activation){return continuation.parse(await worker({...input,mode:"throughDocuments"}));}
export async function advanceNativeActivationToDeliveryBrowserFixture(input:Activation&{outboxEventId:string}){return continuation.parse(await worker({...input,mode:"awaitDelivery"}));}
export async function completeNativeActivationBrowserFixture(input:Activation&{outboxEventId?:string}){return completed.parse(await worker({...input,mode:"complete"}));}
export async function prepareExistingActivationReviewBrowserFixture(input:Common&ExistingReview){return prepared.parse(await worker({...input,mode:"prepareExistingReview"}));}
export async function executeNativeActivationWorkflowBrowserFixture(input:Activation){return workflowContinuation.parse(await worker({...input,mode:"workflows"}));}
