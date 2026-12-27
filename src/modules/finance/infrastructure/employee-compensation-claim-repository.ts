import { Prisma } from "@prisma/client";
import {sourceTuple as tuple} from "./source-tuple";
import type { TenantTransaction } from "@/platform/db/tenant";
import { employeeCompensationRunLineFields } from "./employee-compensation-run-repository";

const include = {
  // The disclosure check compares two complete reads. Use the same total order for every collection.
  run: { include: {
    lines: { orderBy: { id: "asc" }, select: employeeCompensationRunLineFields },
    cancellation: true
  } },
  costs: {
    orderBy: { id: "asc" },
    include: { claim: true, property: { select: { cityId: true, regionId: true } } }
  },
  claims: { orderBy: { id: "asc" } },
  withdrawal: true,
  approval: { include: { financialStages: { orderBy: { position: "asc" } } } }
} satisfies Prisma.EmployeeCompensationSubmissionInclude;
type StoredSubmission=Prisma.EmployeeCompensationSubmissionGetPayload<{include:typeof include}>;
export type EmployeeSubmissionRecord=Omit<StoredSubmission,"costs">&{costs:Array<StoredSubmission["costs"][number]&{runLine:StoredSubmission["run"]["lines"][number]}>};

/** Each cost uses its actual complete run source; the typed witness graph is fetched once per run. */
function withRunSources(row:StoredSubmission|null):EmployeeSubmissionRecord|null{
  if(!row)return null;const sources=new Map(row.run.lines.map(line=>[line.id,line]));
  return{...row,costs:row.costs.map(cost=>{const runLine=sources.get(cost.runLineId);if(!runLine)throw Error("Employee cost original run source is unavailable");return{...cost,runLine};})};
}

export class EmployeeCompensationClaimRepository{
  constructor(private readonly tx:TenantTransaction,private readonly organizationId:string){}
  currency(code:string){return this.tx.currency.findUnique({where:{code},select:{code:true,minorUnit:true}});}
  async lockKey(key:string){await this.tx.$queryRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${this.organizationId+":employee-submission-key:"+key},0))::text`);}
  async lock(id:string){await this.tx.$queryRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${this.organizationId+":employee-submission:"+id},0))::text`);}
  async lockSources(ids:readonly string[]){for(const id of [...new Set(ids)].sort())await this.tx.$queryRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${this.organizationId+":employee-earned-source:"+id},0))::text`);}
  /**
   * Compare tuple identities only inside the calling transaction, before reusing a typed read.
   * Cover the entire submission include above. Hourly and percentage witnesses have additional
   * nested sources, so those submissions always load the full graph again.
   */
  async inspectionVersion(id:string):Promise<string|null>{
    const org=this.organizationId;
    const [row]=await this.tx.$queryRaw<Array<{version:string|null}>>(Prisma.sql`
      WITH submission AS (
        SELECT id,run_id,${tuple} AS ref FROM employee_compensation_submission s
        WHERE organization_id=${org}::uuid AND id=${id}::uuid
      ), lines AS (
        SELECT id,property_id,source_city_id,source_region_id,${tuple} AS ref
        FROM employee_compensation_run_line s
        WHERE organization_id=${org}::uuid AND run_id=(SELECT run_id FROM submission)
      ), costs AS (
        SELECT property_id,${tuple} AS ref FROM employee_compensation_cost s
        WHERE organization_id=${org}::uuid AND submission_id=(SELECT id FROM submission)
      ), contracts AS (
        SELECT compensation_id,config_rule_id,${tuple} AS ref FROM employee_compensation_contract_witness s
        WHERE organization_id=${org}::uuid AND run_line_id IN (SELECT id FROM lines)
      ), approvals AS (
        SELECT id,${tuple} AS ref FROM approval_request s
        WHERE organization_id=${org}::uuid AND employee_submission_id=(SELECT id FROM submission)
      ), members AS (
        SELECT ref FROM submission UNION ALL SELECT ref FROM lines UNION ALL SELECT ref FROM costs
        UNION ALL SELECT ref FROM contracts UNION ALL SELECT ref FROM approvals
        UNION ALL SELECT ${tuple} FROM employee_compensation_run s
          WHERE organization_id=${org}::uuid AND id=(SELECT run_id FROM submission)
        UNION ALL SELECT ${tuple} FROM employee_compensation_run_cancellation s
          WHERE organization_id=${org}::uuid AND run_id=(SELECT run_id FROM submission)
        UNION ALL SELECT ${tuple} FROM employee_compensation_claim s
          WHERE organization_id=${org}::uuid AND submission_id=(SELECT id FROM submission)
        UNION ALL SELECT ${tuple} FROM employee_compensation_withdrawal s
          WHERE organization_id=${org}::uuid AND submission_id=(SELECT id FROM submission)
        UNION ALL SELECT ${tuple} FROM approval_stage s
          WHERE organization_id=${org}::uuid AND approval_id IN (SELECT id FROM approvals)
        UNION ALL SELECT ${tuple} FROM property s
          WHERE organization_id=${org}::uuid AND id IN (SELECT property_id FROM lines UNION SELECT property_id FROM costs)
        UNION ALL SELECT ${tuple} FROM city s
          WHERE organization_id=${org}::uuid AND id IN (SELECT source_city_id FROM lines)
        UNION ALL SELECT ${tuple} FROM region s
          WHERE organization_id=${org}::uuid AND id IN (SELECT source_region_id FROM lines)
        UNION ALL SELECT ${tuple} FROM team_compensation s
          WHERE organization_id=${org}::uuid AND id IN (SELECT compensation_id FROM contracts)
        UNION ALL SELECT ${tuple} FROM config_rule s
          WHERE organization_id=${org}::uuid AND id IN (SELECT config_rule_id FROM contracts)
      )
      SELECT CASE WHEN EXISTS (SELECT FROM employee_compensation_hourly_witness
               WHERE organization_id=${org}::uuid AND run_line_id IN (SELECT id FROM lines))
          OR EXISTS (SELECT FROM employee_compensation_percentage_witness
               WHERE organization_id=${org}::uuid AND run_line_id IN (SELECT id FROM lines))
        THEN NULL ELSE string_agg(ref,',' ORDER BY ref) END AS version FROM members
    `);
    return row?.version??null;
  }
  async find(id:string){return withRunSources(await this.tx.employeeCompensationSubmission.findFirst({where:{organizationId:this.organizationId,id},include}));}
  async byKey(key:string){return withRunSources(await this.tx.employeeCompensationSubmission.findUnique({where:{organizationId_idempotencyKey:{organizationId:this.organizationId,idempotencyKey:key}},include}));}
  listForRun(runId:string,after?:string){return this.tx.employeeCompensationSubmission.findMany({where:{organizationId:this.organizationId,runId,...(after?{id:{lt:after}}:{})},orderBy:{id:"desc"},take:25,
    select:{id:true,runId:true,costOn:true,createdAt:true,withdrawal:{select:{id:true}},approval:{select:{id:true,state:true}},_count:{select:{claims:true}},
      costs:{select:{id:true,propertyId:true,reservationId:true,amount:true,currency:true,timezone:true,runLine:{select:{taskId:true,recordedCompletionAt:true}},property:{select:{cityId:true,regionId:true}}}}}});}
  async workspaceStates(ids:readonly string[]){return this.tx.employeeCompensationSubmission.findMany({where:{organizationId:this.organizationId,id:{in:[...ids]}},select:{id:true,withdrawal:{select:{id:true}},approval:{select:{id:true,state:true}}}});}
  activeSources(ids:readonly string[],monthly:readonly {assignmentId:string;month:string}[]=[],percentage:readonly {personId:string;postingId:string}[]=[]){return this.tx.employeeCompensationCost.findMany({where:{organizationId:this.organizationId,OR:[{completionEventId:{in:[...ids]}},...monthly.map(source=>({runLine:{earningKind:"PER_MONTH",assignmentId:source.assignmentId,earningPeriodKey:source.month}})),...percentage.map(source=>({runLine:{earningKind:"PERCENTAGE",personId:source.personId,percentageWitnesses:{some:{isEarningBase:true,postingId:source.postingId}}}}))],
    claim:{correction:null},submission:{withdrawal:null,OR:[{approval:null},{approval:{state:{not:"REJECTED"}}}]}},select:{id:true}});}
  create(input:Omit<Prisma.EmployeeCompensationSubmissionUncheckedCreateInput,"organizationId"|"claims"|"costs"|"approval"|"withdrawal">){return this.tx.employeeCompensationSubmission.create({data:{...input,organizationId:this.organizationId}});}
  createClaims(submissionId:string,personIds:readonly string[]){return this.tx.employeeCompensationClaim.createManyAndReturn({data:[...new Set(personIds)].sort().map(personId=>({organizationId:this.organizationId,submissionId,personId}))});}
  async createCosts(costs:readonly Omit<Prisma.EmployeeCompensationCostCreateManyInput,"organizationId">[]){
    return this.tx.employeeCompensationCost.createManyAndReturn({
      data:costs.map(cost=>({...cost,organizationId:this.organizationId})),
      select:{id:true,runLineId:true,submissionId:true,claimId:true,note:true,category:true,timezone:true}
    });
  }
  withdraw(submissionId:string,withdrawnBy:string,reason:string){return this.tx.employeeCompensationWithdrawal.create({data:{organizationId:this.organizationId,submissionId,withdrawnBy,reason}});}
  event(submissionId:string,type:"EmployeeCompensationSubmitted"|"EmployeeCompensationWithdrawn"){
    return this.tx.outboxEvent.create({data:{organizationId:this.organizationId,type,payload:{submissionId},idempotencyKey:`employee-compensation-submission:${submissionId}:${type}`}});
  }
  async flushGuards(){await this.tx.$executeRawUnsafe("SET CONSTRAINTS ALL IMMEDIATE");}
}
