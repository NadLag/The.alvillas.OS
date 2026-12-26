"""Validate the installer without contacting a provider, daemon or endpoint."""
from pathlib import Path
import io, json, os, re, subprocess, sys, unittest
from zipfile import ZipFile
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
HOST = ROOT / "ops" / "qa-host"

def compose(*overrides):
    args = ['docker','compose','-f','compose.yaml']
    for name in overrides:
        args.extend(['-f', name])
    args.extend(['config','--no-env-resolution','--format','json'])
    return json.loads(subprocess.check_output(args))

class Checkout(unittest.TestCase):
    def test_tracked_inputs(self):
        files = set(subprocess.check_output(["git", "ls-files", "-z"], cwd=ROOT).decode().split("\0"))
        for name in ("MISSION.md", "AGENTS.md", "ALVILLAS_OS_BUILD_HANDBOOK.md", "DESIGN_BRIEF.md",
                     "PROGRESS.md", "docs/FEATURE_IDS.lock", ".env.example", "prisma/schema.prisma",
                     "package-lock.json", ".nvmrc", ".github/workflows/ci.yml",
                     ".github/workflows/held-staging.yml", ".github/workflows/production-promote.yml",
                     "docs/runbooks/deploy.md", "docs/runbooks/rollback.md", "docs/runbooks/restore.md",
                     "docs/runbooks/cloud-development.md", "docs/runbooks/paired-recovery.md"):
            self.assertIn(name, files)
            self.assertGreater((ROOT / name).stat().st_size, 0)
        for prefix in ("src/design-system/", "prisma/migrations/", "tests/unit/", "tests/e2e/",
                       "tests/integration/", "docs/adr/"):
            self.assertTrue(any(path.startswith(prefix) for path in files), prefix)
        spec = "ALVILLAS_OS_Master_Specification.docx"
        self.assertIn(spec, files)
        with ZipFile(ROOT / spec) as doc:
            self.assertGreater(doc.getinfo("word/document.xml").file_size, 0)
        for filename in ("package.json", "package-lock.json"):
            raw = (ROOT / filename).read_text()
            self.assertFalse(re.search(r'"\s*(?:file:|link:|[A-Za-z]:[\\/]|\\\\|/(?:Users|home)/)', raw))
        allowed = {".gitignore", "Caddyfile", "host.sh", "services.sh", "init-db.sh", "account.sh",
                   "order-admin.sh", "issuer.sh", "snapshot.sh", "compose.yaml", "register.yaml",
                   "bootstrap.yaml", "footprint.py", "test_stack.py"}
        actual = {s.removeprefix("ops/qa-host/") for s in files if s.startswith("ops/qa-host/")}
        self.assertTrue(actual == allowed, "Unexpected or missing QA host source")
        for name in allowed:
            self.assertFalse((HOST / name).is_symlink())
            self.assertFalse(b"\r" in (HOST / name).read_bytes())
            if name.endswith(".sh"):
                subprocess.run(["sh" if name == "init-db.sh" else "bash", "-n", name], check=True)
        for name in ("preview.env", "sync.env", "operator.pub", "worker.json", "issuer-pass",
                     "test.p12", "edge.env", "sign.env", "worker.env", "data.age"):
            subprocess.run(["git", "check-ignore", "-q", "--no-index", name], check=True)

    def test_enrollment_and_quiescent_snapshot(self):
        account = Path("account.sh").read_text()
        self.assertIn("NEXT_PUBLIC_DISABLE_SIGNUP=true", account)
        self.assertIn("trap close_window EXIT", account)
        self.assertIn('"twoFactorEnabled" AND "emailVerified" IS NOT NULL', account)
        self.assertIn("email=:'approved_admin'", account)
        self.assertIn("count(*) FROM people)=0", account)
        snapshot = Path("snapshot.sh").read_text()
        self.assertIn('"$DATA_RECIPIENT" != "$ESCROW_RECIPIENT"', snapshot)
        self.assertIn("! -t 1", snapshot)
        self.assertIn("! -e \"$db/postmaster.pid\"", snapshot)
        self.assertNotIn("compose stop", snapshot)

class Configuration(unittest.TestCase):
    def test_worker_scope(self):
        import footprint
        import copy
        edge = Path('Caddyfile').read_text()
        base = compose()
        test = lambda mode,cpu,ram: footprint.scope(copy.deepcopy(base),edge,mode,cpu,ram)
        self.assertIsNone(test('all',2,12000))
        for mode,cpu,ram in [('worker',1,6144),('all',2,8192),('all',1,12000),('worker',0,8192),('unknown',2,12000)]:
            with self.assertRaises(ValueError):
                test(mode,cpu,ram)
        for cpu in (1,2):
            worker,conf = test('worker',cpu,7400)
            self.assertNotIn('SIGN_FQDN',conf)
            self.assertIn('SYNC_WINDOW:closed',conf)
            self.assertNotIn('signing',json.dumps(worker))
            for registration in ([],['-f','register.yaml']):
                cmd=['docker','compose','-f','-',*registration,'config','--no-env-resolution','--format','json']
                result=json.loads(subprocess.check_output(cmd,input=json.dumps(worker).encode()))
                self.assertEqual(set(result['services']),set(footprint.WORKER))
                self.assertEqual(set(result['networks']),{'jobs','queue_db'})
                self.assertTrue(result['networks']['queue_db']['internal'])
                self.assertEqual(set(result['services']['edge']['networks']),{'jobs'})
                self.assertEqual('--sdk-url' in result['services']['worker']['command'],bool(registration))
                self.assertEqual(len(result['services']['edge']['env_file']),1+int(bool(registration)))
                self.assertEqual(result['services']['worker']['depends_on'],base['services']['worker']['depends_on'])
                self.assertEqual(result['services']['queue']['volumes'],base['services']['queue']['volumes'])
                self.assertEqual(result['services']['edge']['ports'],base['services']['edge']['ports'])

    def test_staged_worker_pair(self):
        import hashlib
        code = Path("host.sh").read_text().split("worker_config=$(python3 - ",1)[1].split("\n",1)[1].split("\ntry:\n",1)[0]
        ns = {}
        exec(compile(code,"host.sh","exec"),ns)
        url = 'https://inngest.qa.alvillas.com'
        event, signing = 'de'*32, 'bc'*32
        digest = hashlib.sha256(json.dumps(['staging',url,event,'signkey-test-'+signing],separators=(',',':')).encode()).hexdigest()
        data = f'INNGEST_BASE_URL={url}\nINNGEST_EVENT_KEY={event}\nINNGEST_SIGNING_KEY=signkey-test-{signing}\nALVILLAS_INNGEST_BINDING_SHA256={digest}\n'
        self.assertEqual(ns['verify'](data,digest),(event,signing))
        for malformed in (data.replace(url,'https://other.example'),data.replace(event,'00'*32),
                          data.replace(signing,event),data.replace('signkey-test-',''),data+'EXTRA=1\n',
                          data+'INNGEST_BASE_URL='+url+'\n'):
            with self.assertRaises(ValueError):
                ns['verify'](malformed,digest)
        with self.assertRaises(ValueError):
            ns['verify'](data,'0'*64)

    def test_boundary(self):
        base = compose()
        services = base['services']
        self.assertEqual({s for s,v in services.items() if v.get('ports')}, {'edge'})
        self.assertEqual([str(x['published']) for x in services['edge']['ports']], ['443'])
        for name, service in services.items():
            self.assertRegex(service['image'],r'@sha256:[0-9a-f]{64}$')
            self.assertEqual(service['platform'],'linux/arm64')
            self.assertFalse(service.get('privileged'))
            self.assertEqual(service['logging']['driver'],'none')
            self.assertIn('ALL',service['cap_drop'])
            self.assertNotIn('docker.sock',json.dumps(service))
        self.assertEqual(set(services['signing']['networks']) & set(services['worker']['networks']),set())
        for net in ['sign_db','queue_db','inbox']:
            self.assertTrue(base['networks'][net]['internal'])
        self.assertEqual(set(services['mail']['networks']),{'inbox'})
        for db in ['jobdb','signdb']:
            self.assertIn('/var/lib/postgresql',[m['target'] for m in services[db]['volumes']])
        self.assertNotIn('--sdk-url',services['worker']['command'])
        self.assertNotIn('sync.env',str(services['edge']))
        self.assertIn('NEXT_PUBLIC_DISABLE_SIGNUP=true',Path('services.sh').read_text())
        self.assertIn('appendfsync always',Path('host.sh').read_text())

    def test_both_host_manifests(self):
        source = Path('host.sh').read_text()
        code = source.split("python3 - \"$platform\" <<'PY'\n")[1].split("\nPY\n")[0]
        original = Path('compose.yaml').read_text()
        def render(arch, manifest):
            buf = io.StringIO()
            class Capture(io.StringIO):
                def close(self):
                    buf.write(self.getvalue())
                    super().close()
            def opened(path, mode):
                if path.as_posix() != '/opt/alvillas/compose.yaml' or mode != 'x':
                    raise AssertionError('Unexpected write target')
                return Capture()
            with patch.object(Path,'read_text',return_value=manifest), patch.object(Path,'open',opened), patch.object(sys,'argv',['-',arch]):
                exec(compile(code,'host.sh','exec'),{})
            return buf.getvalue()
        self.assertEqual(render('arm64',original),original)
        amd = render('amd64',original)
        self.assertIn('linux/amd64',amd)
        self.assertNotIn('linux/arm64',amd)
        old, new = [set(re.findall(r'@sha256:[a-f0-9]{64}',doc)) for doc in [original,amd]]
        self.assertEqual(len(new),6)
        self.assertFalse(old & new)
        self.assertEqual(re.sub(r'@sha256:\w+','',amd.replace('linux/amd64','linux/arm64')),
                         re.sub(r'@sha256:\w+','',original))
        with self.assertRaises(SystemExit):
            render('amd64',original.replace(next(iter(old)),'@sha256:'+'0'*64))
        with self.assertRaises(SystemExit):
            render('unsupported',original)
        self.assertIn('PAID_HOST_DECISION',source)
        self.assertIn('FIREWALL_VERIFICATION',source)

    def test_attended(self):
        boot = compose('bootstrap.yaml')['services']['signup']
        self.assertEqual(boot['restart'],'no')
        self.assertIn('timeout 600',str(boot['command']))
        self.assertIn('signing',boot['networks']['documents']['aliases'])
        reg = compose('register.yaml')['services']
        self.assertEqual(reg['worker']['command'][-2:],['--sdk-url','https://the-alvillas-os-staging.vercel.app/api/inngest'])
        self.assertEqual(len(reg['edge']['env_file']),2)
        self.assertIn('SYNC_WINDOW:closed',Path('Caddyfile').read_text())

    def test_release_key_binding(self):
        # Evaluate only the installer's in-memory binding code with disposable test bytes.
        code = Path('services.sh').read_text().split("python3 - <<'PY'\n")[1].split("\nPY\n")[0]
        raw = '86'*32
        storage = {'worker.env':'INNGEST_SIGNING_KEY='+raw+'\nINNGEST_EVENT_KEY='+'35'*32,
                   'edge.env':'JOBS_FQDN=jobs-qa.example.org\nSIGN_FQDN=sign-qa.example.org'}
        class Stream(io.StringIO):
            def __init__(self, key):
                super().__init__(storage.get(key,''))
                self.key=key
            def close(self):
                storage[self.key]=self.getvalue()
                super().close()
        def opened(p,mode='r',**kw):
            stream=Stream(str(p))
            if mode=='a':
                stream.seek(0,2)
            return stream
        both = storage['edge.env']
        storage['edge.env'] = both.splitlines()[0]
        with patch.object(Path,'open',opened), patch.object(Path,'is_file',lambda p:str(p) in storage):
            exec(compile(code,'services.sh','exec'),{})
            initial = storage['preview.env']
            self.assertNotIn('DOCUMENSO',initial)
            storage['edge.env'] = both
            exec(compile(code,'services.sh','exec'),{})
            self.assertTrue(storage['preview.env'].startswith(initial+'DOCUMENSO_URL='))
            with self.assertRaises(SystemExit):
                exec(compile(code,'services.sh','exec'),{})
        parse = lambda f:dict(row.split('=',1) for row in storage[f].splitlines())
        env = {**parse('preview.env'),**parse('sync.env'),'INNGEST_ENV':'staging'}
        self.assertRegex(env['INNGEST_SIGNING_KEY'],r'^signkey-\w+-[0-9a-f]+$')
        app = ROOT
        node = """
          const {hostedInngestTarget} = require('./src/platform/events/inngest-runtime.ts');
          const sdk = require('./node_modules/inngest/helpers/strings.cjs');
          const data = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
          if (!hostedInngestTarget(data)) process.exit(2);
          if (sdk.hashSigningKey(data.INNGEST_SIGNING_KEY)!==data.SYNC_BEARER) process.exit(3);
          for (const key of ['INNGEST_EVENT_KEY','INNGEST_SIGNING_KEY','INNGEST_BASE_URL'])
            if (hostedInngestTarget({...data,[key]:data[key]+'a'})) process.exit(4);
        """
        subprocess.run(['node','--import','tsx','-e',node],input=json.dumps(env).encode(),cwd=app,check=True)

if __name__=='__main__':
    os.chdir(HOST)
    unittest.main()
