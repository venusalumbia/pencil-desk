"""One immutable Codex destination per workspace, shared only by authorized sessions."""
from collections import Counter, deque
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
from dataclasses import dataclass
import hashlib
import json
import sqlite3
import secrets
import threading
import time
from uuid import UUID
from weakref import WeakValueDictionary

from bridge import Bridge, _RPC
from ide_threads import VSCodeCatalog
from handoff_gate import HandoffGate

POOL = ThreadPoolExecutor(max_workers=4)


@contextmanager
def database(path):
    with closing(sqlite3.connect(path, timeout=8)) as c, c:
        c.row_factory = sqlite3.Row
        yield c


class Workspace:
    def __init__(self, path, adapter, gate):
        self.path = path
        self.adapter = adapter
        self.gate = gate
        self.events = threading.Condition()
        self.versions = {'history':0, 'jobs':0, 'docs':0, 'binding':0}
        self.history_lock = threading.Lock()
        self.snapshot = self.delta = None
        self.stamp = 0
        self.listeners = 0
        self.stop = None
        self.bootstrap()

    def db(self):
        return database(self.path)

    @contextmanager
    def subscribe(self):
        # An idle conversation keeps its receipts but needs no live Codex subprocess.
        with self.events:
            if not self.listeners:
                self.stop = threading.Event()
                threading.Thread(target=self.adapter.watch,
                                 args=(lambda: self.notify('history'), self.stop),
                                 daemon=True).start()
            self.listeners += 1
            seen = self.versions.copy()
        try:
            yield seen
        finally:
            with self.events:
                self.listeners -= 1
                if not self.listeners:
                    self.stop.set()

    def notify(self, topic):
        with self.events:
            self.versions[topic] += 1
            self.events.notify_all()

    def history_response(self, tag=None, allow_delta=False, *, force=False):
        with self.history_lock:
            generation = self.versions['history']
            if force or self.snapshot is None or self.snapshot[2] != generation or time.monotonic()-self.stamp > 4:
                data = self.adapter.history()
                self.reconcile_receipts(data.get('messages', []))
                payload = json.dumps(data,ensure_ascii=False,separators=(',',':')).encode()
                current = '"' + hashlib.sha256(payload).hexdigest() + '"'
                if not self.snapshot or self.snapshot[1] != current:
                    self.delta = None
                    if self.snapshot:
                        previous = json.loads(self.snapshot[0])
                        keep = 0
                        for old, new in zip(previous['messages'],data['messages']):
                            if old != new:
                                break
                            keep += 1
                        if keep:
                            patch = dict(data,base=self.snapshot[1],keep=keep,messages=data['messages'][keep:])
                            self.delta = (self.snapshot[1],json.dumps(patch,ensure_ascii=False,separators=(',',':')).encode())
                self.snapshot = (payload,current,generation)
                self.stamp = time.monotonic()
            payload,current,_ = self.snapshot
            if tag == current:
                return 304,b'',current
            if allow_delta and self.delta and tag == self.delta[0]:
                payload = self.delta[1]
            return 200,payload,current

    def bootstrap(self):
        with self.db() as c:
            c.executescript("""
            PRAGMA journal_mode=WAL;
            CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, expires REAL);
            CREATE TABLE IF NOT EXISTS docs(id TEXT PRIMARY KEY, version INTEGER, body TEXT);
            CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY, kind TEXT, status TEXT, payload TEXT, refs TEXT, result TEXT, created REAL,
                                            round INTEGER, summary TEXT NOT NULL DEFAULT '');
            CREATE TABLE IF NOT EXISTS deliveries(ref TEXT PRIMARY KEY, job TEXT);
            """)
            c.execute('BEGIN IMMEDIATE')
            columns = {row['name'] for row in c.execute('PRAGMA table_info(jobs)')}
            if 'summary' not in columns:
                c.execute("ALTER TABLE jobs ADD COLUMN summary TEXT NOT NULL DEFAULT ''")
            if 'round' not in columns:
                c.execute('ALTER TABLE jobs ADD COLUMN round INTEGER')
                previous = c.execute("""
                    SELECT id,status,result FROM jobs
                    WHERE kind='batch' AND status IN ('done','pending','running')
                    ORDER BY status != 'done', created, rowid
                """)
                history = [row['id'] for row in previous if row['status'] != 'done' or
                           json.loads(row['result'] or '{}').get('status') in ('queued','delivered')]
                c.executemany('UPDATE jobs SET round=? WHERE id=?',enumerate(history,1))
            # Resume with the same bridge receipt. Its dispatch guard prevents a second send.
            c.execute("UPDATE jobs SET status='pending' WHERE status='running'")
            pending = [row[0] for row in c.execute("SELECT id FROM jobs WHERE status='pending'")]
        for id_ in pending:
            self.submit(id_)

    def submit(self, id_, accelerators=()):
        # A restarted service resumes pending jobs on the ordinary transport.
        POOL.submit(self.run_job, id_, accelerators)

    def run_job(self, id_, accelerators=()):
        with self.db() as c:
            if not c.execute("UPDATE jobs SET status='running' WHERE id=? AND status='pending'", (id_,)).rowcount:
                return
            row = c.execute('SELECT * FROM jobs WHERE id=?', (id_,)).fetchone()
        self.notify('jobs')
        try:
            options = {'round':row['round'],'summary':row['summary']} if row['kind'] == 'batch' else {}
            if accelerators and row['kind'] == 'batch':
                options['accelerators'] = accelerators
            result = self.adapter.submit(id_, json.loads(row['payload']), row['kind'] == 'question', **options)
            state = 'done'
            if not isinstance(result, dict):
                raise ValueError('Codex 返回了无法读取的回执')
        except Exception as exc:
            result = {'error':str(exc)[:600]}
            state = 'uncertain' if getattr(exc, 'uncertain', False) else 'failed'
        with self.db() as c:
            c.execute("UPDATE jobs SET status=?, result=?, payload='[]' WHERE id=?", (state,json.dumps(result,ensure_ascii=False),id_))
            # Explicitly rejected jobs can be resubmitted. Ambiguous delivery stays locked.
            if state == 'failed':
                c.execute('DELETE FROM deliveries WHERE job=?',(id_,))

        self.notify('jobs')

    def reconcile_receipts(self, messages):
        delivered={m.get('clientId') for m in messages if m.get('clientId')}
        if not delivered:
            return
        with self.db() as c:
            for r in c.execute("SELECT id,result FROM jobs WHERE status='done' AND kind='batch'"):
                result=json.loads(r['result'])
                if result.get('status')=='queued' and result.get('clientId') in delivered:
                    result['status']='delivered'
                    c.execute("UPDATE jobs SET result=? WHERE id=?",(json.dumps(result),r['id']))


@dataclass(frozen=True)
class Device:
    token: str
    home: str


class Workspaces:
    """Pairing is per browser. The selected page is never a server-wide default."""

    def __init__(self, home, root, factory=Bridge, home_dir=None):
        self.home = home
        self.root = root
        self.home_dir = home_dir or root/home
        self.factory = factory
        self.vscode = VSCodeCatalog(_RPC, excluded=self._question_threads)
        self.lock = threading.Lock()
        self.binding_lock = threading.RLock()
        self.connected = Counter()
        self.pair_target = home
        self.pending_bind = {}
        self.live = WeakValueDictionary()
        self.recent = deque(maxlen=3)
        self.gate = HandoffGate(root)
        root.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.devices = root/'devices.sqlite3'
        with database(self.devices) as c:
            c.executescript("""
                CREATE TABLE IF NOT EXISTS devices(
                    token TEXT PRIMARY KEY, expires REAL, home TEXT);
                CREATE TABLE IF NOT EXISTS grants(
                    token TEXT, thread TEXT, PRIMARY KEY(token,thread));
                CREATE TABLE IF NOT EXISTS question_threads(thread TEXT PRIMARY KEY);
            """)
        default = self.get(home)
        self.gate.refresh()
        with database(self.devices) as c:
            # Reuse active pairings without extending their lifetime. Existing
            # databases may retain an unused approval column from the old UI.
            with default.db() as old:
                c.executemany('INSERT OR IGNORE INTO devices(token,expires,home) VALUES (?,?,?)',
                              [(r['token'],r['expires'],home) for r in old.execute(
                                  'SELECT token,expires FROM sessions WHERE expires>?',(time.time(),))])
            c.execute('DELETE FROM devices WHERE expires<=?',(time.time(),))
            c.execute('DELETE FROM grants WHERE token NOT IN (SELECT token FROM devices)')

    def _record_question(self, tid):
        # A standalone read-only fork inherits the editor's origin and preview.
        # Its ID is the only reliable way to distinguish it from a user branch.
        with database(self.devices) as c:
            c.execute('INSERT OR IGNORE INTO question_threads VALUES (?)',(tid,))

    def _question_threads(self):
        with database(self.devices) as c:
            return {r[0] for r in c.execute('SELECT thread FROM question_threads')}

    def get(self, tid):
        tid = str(UUID(tid))
        with self.lock:
            desk = self.live.get(tid)
            if desk is None:
                folder = self.home_dir if tid == self.home else self.root/tid
                folder.mkdir(mode=0o700, parents=True, exist_ok=True)
                adapter = self.factory(tid, folder)
                if isinstance(adapter,Bridge):
                    adapter.on_question = self._record_question
                desk = Workspace(folder/'desk.sqlite3', adapter, self.gate)
                self.live[tid] = desk
            if desk in self.recent:
                self.recent.remove(desk)
            self.recent.append(desk)
            return desk

    @contextmanager
    def connected_device(self, token):
        with self.binding_lock:
            self.connected[token] += 1
        try:
            yield
        finally:
            with self.binding_lock:
                self.connected[token] -= 1
                if not self.connected[token]:
                    del self.connected[token]

    def bind_current(self, target):
        # Only the Mac launcher selects a target. A new pairing inherits it,
        # existing devices keep their original home and per-page grants.
        target = str(UUID(target))
        with self.binding_lock, database(self.devices) as c:
            valid = {row['token'] for row in c.execute(
                'SELECT token FROM devices WHERE expires>?',(time.time(),))}
            candidates = valid.intersection(self.connected) or valid
            self.pair_target = target
            self.pending_bind.clear()
            if len(candidates) != 1:
                return False
            self.pending_bind[candidates.pop()] = (secrets.token_urlsafe(18),target)
        with self.lock:
            listeners = list(self.live.values())
        for desk in listeners:
            desk.notify('binding')
        return True

    def ticket(self, device):
        with self.binding_lock:
            return self.pending_bind.get(device.token,(None,None))[0]

    def accept_binding(self, device, ticket, cached=None):
        def target():
            with self.binding_lock:
                pending = self.pending_bind.get(device.token)
                if not pending or pending[0] != ticket:
                    raise ValueError('绑定请求已更新或已处理')
                return pending[1]
        return self.switch(device,target,cached)

    def pair(self, token):
        with self.binding_lock, database(self.devices) as c:
            c.execute('INSERT INTO devices(token,expires,home) VALUES (?,?,?)',
                      (token,time.time()+86400*90,self.pair_target))

    def device(self, token):
        with database(self.devices) as c:
            row = c.execute('SELECT home FROM devices WHERE token=? AND expires>?',
                            (token,time.time())).fetchone()
        if row:
            return Device(token,row['home'])

    def has_switched(self, device):
        with database(self.devices) as c:
            return bool(c.execute('SELECT 1 FROM grants WHERE token=? LIMIT 1',
                                  (device.token,)).fetchone())

    def allowed(self, device, tid):
        if tid == device.home:
            return True
        with database(self.devices) as c:
            return bool(c.execute('SELECT 1 FROM grants WHERE token=? AND thread=?',
                                  (device.token,tid)).fetchone())

    def switch(self, device, current, cached=None):
        # Only a Mac route or a revalidated, device-scoped VS Code choice
        # can grant a new thread. Never trust a browser-provided UUID here.
        target = current()
        desk = self.get(target)
        _,payload,tag = desk.history_response(force=True)
        history = json.loads(payload)
        if not history.get('messages'):
            raise ValueError('当前对话还没有内容，请在 Mac 上发送第一条消息后重试')
        with self.binding_lock:
            if current() != target:
                raise ValueError('Mac 对话刚刚改变，请再点一次刷新')
            with database(self.devices) as c:
                c.execute('INSERT OR IGNORE INTO grants VALUES (?,?)',(device.token,target))
            self.pending_bind.pop(device.token,None)
        result = {'threadId':target,'tag':tag}
        # A content hash is only a bandwidth hint. A cache hit never skips
        # checking the desktop route, current content or device permissions.
        if not isinstance(cached,list) or tag not in cached[:3]:
            result['history'] = history
        return result
