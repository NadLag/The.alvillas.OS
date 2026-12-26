"""Derive the inventory stack from the same reviewed, pinned Compose manifest."""
import json
import os
from pathlib import Path
import subprocess
import sys

WORKER = ("jobdb", "queue", "worker", "edge")
ALL = WORKER + ("signdb", "mail", "signing")


def scope(base, edge, mode, cpu, free_mib):
    if mode not in ("worker", "all") or set(base["services"]) != set(ALL):
        raise ValueError("unexpected service scope")
    jobs = mode == "worker"
    names = WORKER if jobs else ALL
    services = {key: base["services"][key] for key in names}
    limits = sum(int(service["mem_limit"]) for service in services.values())
    if limits != (5734 if jobs else 10740)*1024**2:
        raise ValueError("resource limits changed")
    if cpu < (1 if jobs else 2) or free_mib < limits//1024**2 + 1024:
        raise ValueError("insufficient available host capacity")
    if not jobs:
        return None
    for name in ("worker","edge"):
        if services[name].get("environment") or not services[name].get("env_file"):
            raise ValueError("resolved or missing environment")
    proxy = services["edge"]
    proxy["networks"] = {"jobs": None}
    mounts = [mount for mount in proxy["volumes"] if mount["target"] == "/etc/caddy/Caddyfile"]
    if len(mounts) != 1 or not mounts[0]["read_only"]:
        raise ValueError("proxy mount changed")
    mounts[0]["source"] += ".worker"
    marker = 'https://{$SIGN_FQDN} {'
    if edge.count(marker) != 1:
        raise ValueError("unexpected reverse proxy")
    conf = edge.split(marker)[0]
    if "worker:8288" not in conf or "signing" in conf or "SIGN_FQDN" in conf:
        raise ValueError("unexpected worker routes")
    return {"name":base["name"],"services":services,
            "networks":{n:base["networks"][n] for n in ("jobs","queue_db")}},conf


if __name__ == "__main__":
    if os.getuid() or Path.cwd() != Path("/opt/alvillas"):
        sys.exit("unexpected operator")
    mem = next(int(row.split()[1]) for row in Path("/proc/meminfo").read_text().splitlines()
               if row.startswith("MemAvailable:"))
    cfg = subprocess.check_output(["docker","compose","-f","compose.yaml","config",
                                   "--no-env-resolution","--format","json"])
    worker = scope(json.loads(cfg),Path("Caddyfile").read_text(),sys.argv[1],
                   len(os.sched_getaffinity(0)),mem//1024)
    if worker:
        with Path("worker.json").open("x") as output:
            json.dump(worker[0],output)
        with Path("Caddyfile.worker").open("x") as output:
            output.write(worker[1])
        os.chmod("Caddyfile.worker",0o644)
