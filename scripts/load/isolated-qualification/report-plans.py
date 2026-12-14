"""Collect both prepared PostgreSQL plans for the same deployed report SQL after the workload."""
import hashlib
import json
import os
import pathlib
import re
import subprocess

path='src/modules/finance/infrastructure/performance-report-repository.ts'
parameters=[]
def extract(text):
    source=text.split('  companyPostings(input:')[1].split('  teamPerformance(')[0]
    sql=source.split('Prisma.sql`')[1].split('`')[0]
    for x,k in [('this.organizationId','$1'),('input.startsAt','$2'),('input.endsAt','$3'),('input.currency','$4')]:
        sql=sql.replace('${'+x+'}',k)
    assert '${' not in sql
    parameters.clear()
    def parameter(match):
        parameters.append(int(match.group(1)))
        return '$'+str(len(parameters))
    return re.sub(r'\$(\d+)',parameter,sql)

sql = extract(pathlib.Path(path).read_text(encoding='utf-8'))
tenant = "018f0a0b-0000-7000-9000-000000000001"
assert os.environ["PGHOST"] == "127.0.0.1" and os.environ["PGPORT"] == "55550"
assert os.environ["PGDATABASE"] == "alvillas_load_hosted_qa_dec11"
assert os.environ["ALVILLAS_LOAD_EXPECTED_SHA"] == "4e7f7c1bce36721c61278a05d8447b6d2fde0380"
assert subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip() == os.environ["ALVILLAS_LOAD_EXPECTED_SHA"]
assert hashlib.sha256(sql.encode()).hexdigest() == "3eeef6d4972c45ba4e5725c4e8c2fd58c016f6557665fb30d39828f1ddd79c0c"
assert 'company_posting_day' in sql and 'bounds AS NOT MATERIALIZED' in sql
types=','.join(['','uuid','timestamptz','timestamptz','text'][i] for i in parameters)
args=','.join(['',f"'{tenant}'","'2026-10-31 23:00:00+00'","'2026-11-30 23:00:00+00'","'MAD'"][i] for i in parameters)
def explain(mode, relation="company_posting_day", jit="off"):
    command = f"""
    BEGIN READ ONLY;
    SET LOCAL ROLE alvillas_ops_tests;
    SET LOCAL statement_timeout = '120s';
    SET LOCAL jit = {jit};
    SET LOCAL plan_cache_mode = force_{mode}_plan;
    SET LOCAL app.current_organization_id = '{tenant}';
    PREPARE posting_report({types}) AS {sql};
    EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE posting_report({args});
    ROLLBACK;
    """
    result = subprocess.run(['psql','-XqwAt','-v','ON_ERROR_STOP=1'],input=command,encoding="utf-8",capture_output=True,timeout=135)
    if result.returncode:
        raise RuntimeError("Read-only company report plan unavailable")
    data, = json.loads(result.stdout)
    root = data['Plan']
    def nodes(node):
        yield {k:node[k] for k in ("Node Type","Relation Name","Index Name","Actual Rows","Actual Loops","Shared Hit Blocks","Shared Read Blocks","Temp Read Blocks","Temp Written Blocks") if k in node}
        for child in node.get('Plans', []):
            yield from nodes(child)
    tree=list(nodes(root))
    assert any(node.get("Relation Name")==relation for node in tree)
    return {"mode":mode,"jit":jit,"jitMs":data.get("JIT",{}).get("Timing",{}).get("Total",0),
            "compiledFunctions":data.get("JIT",{}).get("Functions",0),"planCost":root["Total Cost"],
            "executionMs":data["Execution Time"],"planningMs":data["Planning Time"],"rows":root["Actual Rows"],"nodes":tree}

custom=explain("custom")
generic=explain("generic")
assert custom["rows"] == generic["rows"] and custom["rows"] > 0
print(json.dumps({"application":os.environ["ALVILLAS_LOAD_EXPECTED_SHA"],"querySha256":hashlib.sha256(sql.encode()).hexdigest(),"plans":[custom,generic],"comparison":[explain(mode,jit="on") for mode in ("custom","generic")]}))


def nights(text):
    source = text.split("  protected nights(",1)[1].split("Prisma.sql`",1)[1].split("`);",1)[0]
    query = re.sub(r'\$\{propertyId \? .*? : Prisma.sql`(.+?)`\}',r'\1',source)
    query = re.sub(r'\$\{scope\?\.(ownerId|bookingSource) \? .*?: Prisma.empty\}',"",query,flags=re.S)
    assert re.findall(r'\$\{([^}]+)\}',query)==['fromOn','toOn']+['this.organizationId']*3
    for i, name in enumerate(['fromOn','toOn']+['this.organizationId']*3,1):
        query=query.replace("${"+name+"}", "$"+str(i), 1)
    assert "${" not in query and "`" not in query and ";" not in query
    return query

sql = nights(pathlib.Path(path).read_text(encoding='utf-8'))
assert hashlib.sha256(sql.encode()).hexdigest() == "212b201d2633ea0da1bdbfeb18f4ec80664fe0615ff5d67e991047bbea74c80f"
types='text,text,uuid,uuid,uuid'
args="'2026-11-01','2026-11-30',"+','.join([f"'{tenant}'"]*3)
custom=explain("custom","reservation")
generic=explain("generic","reservation")
assert custom["rows"] == generic["rows"] == 500
destination = pathlib.Path(os.environ["RUNNER_TEMP"])/'alvillas-capacity-evidence'/'portfolio-night-plans.json'
with destination.open("x") as output:
    json.dump({"application":os.environ["ALVILLAS_LOAD_EXPECTED_SHA"],"querySha256":hashlib.sha256(sql.encode()).hexdigest(),"plans":[custom,generic],"comparison":[explain(mode,"reservation",jit="on") for mode in ("custom","generic")]},output)
