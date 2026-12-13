"""Record only numerical host and worker utilization for the isolated load."""
import json, os, pathlib, time
root = pathlib.Path('/proc')
temporary = pathlib.Path(os.environ["RUNNER_TEMP"])
workers = [int(pid) for pid in (temporary / 'app-workers.txt').read_text().splitlines()]
assert len(workers) in (2, 3)
ticks = os.sysconf("SC_CLK_TCK")
def sample():
    cpu = list(map(int, (root / 'stat').read_text().splitlines()[0].split()[1:9]))
    user_system = []
    for pid in workers:
        status = (root / str(pid) / 'stat').read_text().rsplit(')', 1)[1].split()
        user_system.append((int(status[11]) + int(status[12])) / ticks)
    return time.monotonic(), cpu, user_system

destination = temporary / 'alvillas-capacity-evidence/cpu.txt'
with destination.open('x', encoding='ascii') as out:
    before = sample()
    while True:
        time.sleep(5)
        after = sample()
        delta = [b-a for a,b in zip(before[1], after[1])]
        busy = 100*(sum(delta)-delta[3]-delta[4])/sum(delta)
        wait = 100*delta[4]/sum(delta)
        use = [100*(b-a)/(after[0]-before[0]) for a,b in zip(before[2], after[2])]
        print(json.dumps({"hostBusyPercent":round(busy,2), "ioWaitPercent":round(wait,2),
                          "workerCpuPercent":[round(value,2) for value in use]}), file=out, flush=True)
        before = after
