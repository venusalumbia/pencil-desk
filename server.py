"""Pair one or more browsers to one local Codex conversation."""
import argparse
import hashlib
import html
from ipaddress import IPv4Address
import json
import mimetypes
import os
from pathlib import Path
import re
import secrets
import socket
import sqlite3
import ssl
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit, parse_qs
from uuid import UUID

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT / 'vendor'))
from qrcodegen import QrCode
from bridge import Bridge
from read_note import valid_ref

MAX_BODY = 40 * 1024 * 1024
PUBLIC = (ROOT / 'public').resolve()
POOL = ThreadPoolExecutor(max_workers=4)
LOCK = threading.Lock()
HISTORY_LOCK = threading.Lock()
SNAPSHOT = None
STAMP = 0
PAIR = {}
secure_address = None


# The stream carries invalidations only. History, drafts and job results still
# go through the same authenticated, versioned endpoints after a reconnect.
EVENTS = threading.Condition()
VERSIONS = {'history':0, 'jobs':0, 'docs':0}
DELTA = None


def notify(topic):
    with EVENTS:
        VERSIONS[topic] += 1
        EVENTS.notify_all()


def history_response(tag, allow_delta):
    global STAMP, SNAPSHOT, DELTA
    with HISTORY_LOCK:
        generation = VERSIONS['history']
        if SNAPSHOT is None or SNAPSHOT[2] != generation or time.monotonic()-STAMP > 4:
            data = adapter.history()
            reconcile_receipts(data.get('messages', []))
            payload = json.dumps(data,ensure_ascii=False,separators=(',',':')).encode()
            current = '"' + hashlib.sha256(payload).hexdigest() + '"'
            if not SNAPSHOT or SNAPSHOT[1] != current:
                DELTA = None
                if SNAPSHOT:
                    previous = json.loads(SNAPSHOT[0])
                    keep = 0
                    for old, new in zip(previous['messages'],data['messages']):
                        if old != new:
                            break
                        keep += 1
                    if keep:
                        patch = dict(data,base=SNAPSHOT[1],keep=keep,messages=data['messages'][keep:])
                        DELTA = (SNAPSHOT[1],json.dumps(patch,ensure_ascii=False,separators=(',',':')).encode())
            SNAPSHOT = (payload,current,generation)
            STAMP = time.monotonic()
        payload,current,_ = SNAPSHOT
        if tag == current:
            return 304,b'',current
        if allow_delta and DELTA and tag == DELTA[0]:
            payload = DELTA[1]
        return 200,payload,current


def digest(data):
    return hashlib.sha256(data.encode()).hexdigest()


def mac_network_info(command, *args):
    try:
        return subprocess.check_output([command, *args], text=True, timeout=2, stderr=subprocess.DEVNULL)
    except (OSError, subprocess.SubprocessError):
        return ''


def local_ip():
    # A VPN can own the default route. Pair over the physical network,
    # preferring Wi-Fi even when the Mac is also plugged into Ethernet.
    hardware = mac_network_info('/usr/sbin/networksetup', '-listallhardwareports')
    preferred = re.findall(r'^Hardware Port: (?:Wi-Fi|AirPort)\s*\nDevice: (en\d+)', hardware, re.M)
    available = mac_network_info('/usr/sbin/scutil', '--nwi')
    physical = re.findall(r'^\s*((?:en|bridge)\d+)\s+: flags', available, re.M)
    for device in dict.fromkeys(preferred + physical):
        raw = mac_network_info('/usr/sbin/ipconfig', 'getifaddr', device).strip()
        try:
            addr = IPv4Address(raw)
        except ValueError:
            continue
        if not (addr.is_loopback or addr.is_link_local or addr.is_unspecified or addr.is_multicast):
            return str(addr)
    return '127.0.0.1'


@contextmanager
def db():
    with closing(sqlite3.connect(DB, timeout=8)) as c, c:
        c.row_factory = sqlite3.Row
        yield c


def bootstrap():
    with db() as c:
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
        POOL.submit(run_job, id_)


def run_job(id_):
    with db() as c:
        if not c.execute("UPDATE jobs SET status='running' WHERE id=? AND status='pending'", (id_,)).rowcount:
            return
        row = c.execute('SELECT * FROM jobs WHERE id=?', (id_,)).fetchone()
    notify('jobs')
    try:
        options = {'round':row['round'],'summary':row['summary']} if row['kind'] == 'batch' else {}
        result = adapter.submit(id_, json.loads(row['payload']), row['kind'] == 'question', **options)
        state = 'done'
        if not isinstance(result, dict):
            raise ValueError('Codex 返回了无法读取的回执')
    except Exception as exc:
        result = {'error':str(exc)[:600]}
        state = 'uncertain' if getattr(exc, 'uncertain', False) else 'failed'
    with db() as c:
        c.execute("UPDATE jobs SET status=?, result=?, payload='[]' WHERE id=?", (state,json.dumps(result,ensure_ascii=False),id_))
        # Explicitly rejected jobs can be resubmitted. Ambiguous delivery stays locked.
        if state == 'failed':
            c.execute('DELETE FROM deliveries WHERE job=?',(id_,))

    notify('jobs')


def job_dict(row):
    job = {k:row[k] for k in ('id','kind','status','created')} | {
        'refs':json.loads(row['refs']), 'result':json.loads(row['result'] or '{}')}
    if row['kind'] == 'batch':
        job.update(round=row['round'],summary=row['summary'])
    return job


def reconcile_receipts(messages):
    delivered={m.get('clientId') for m in messages if m.get('clientId')}
    if not delivered:
        return
    with db() as c:
        for r in c.execute("SELECT id,result FROM jobs WHERE status='done' AND kind='batch'"):
            result=json.loads(r['result'])
            if result.get('status')=='queued' and result.get('clientId') in delivered:
                result['status']='delivered'
                c.execute("UPDATE jobs SET result=? WHERE id=?",(json.dumps(result),r['id']))


def check_notes(data):
    kind, notes = data.get('kind'), data.get('notes')
    if kind not in ('question','batch') or not isinstance(notes,list) or not 1 <= len(notes) <= 60:
        raise ValueError('请选择要发送的批注')
    if kind == 'question' and len(notes) != 1:
        raise ValueError('问题需要单独提交')
    ids=set()
    for n in notes:
        if not isinstance(n,dict) or not valid_id(n.get('id')) or n['id'] in ids:
            raise ValueError('批注编号无效或重复')
        targets = n.get('targets', [])
        if not isinstance(targets,list):
            raise ValueError('批注选区格式无效')
        for part in [n,*targets]:
            if not isinstance(part,dict) or any(not isinstance(part.get(k,''),str) for k in ('quote','messageId')):
                raise ValueError('批注选区格式无效')
            if 'sourceRef' in part and not valid_ref(part['sourceRef']):
                raise ValueError('原文索引格式无效')
            loc = part.get('locator',{})
            if not isinstance(loc,dict) or loc and (loc.get('kind') not in ('item','section','text','lines')
                    or any(not isinstance(loc.get(k,''),str) or len(loc.get(k,''))>120 for k in ('sample','heading','label'))):
                raise ValueError('原文定位格式无效')
        ids.add(n['id'])
        if any(not isinstance(n.get(k,''),str) for k in ('quote','context','messageId','text')):
            raise ValueError('批注内容格式无效')
        images=n.get('images',[])
        if not isinstance(images,list) or len(images)>12 or any(not isinstance(s,str) or not re.match(r'^data:image/(png|jpeg|webp);base64,',s) for s in images):
            raise ValueError('请使用 PNG、JPEG 或 WebP 图片')
        if not n.get('text','').strip() and not images and not n.get('quote','').strip():
            raise ValueError('请添加批注、圈选或草图')
    return kind,notes


def valid_id(s):
    return isinstance(s,str) and bool(re.fullmatch(r'[A-Za-z0-9_-]{1,100}',s))


def qr_svg(url):
    qr=QrCode.encode_text(url,QrCode.Ecc.MEDIUM)
    size=qr.get_size()
    path=' '.join(f'M{x+4},{y+4}h1v1h-1z' for y in range(size) for x in range(size) if qr.get_module(x,y))
    return f'<svg role="img" aria-label="iPad 配对二维码" viewBox="0 0 {size+8} {size+8}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="white"/><path d="{path}" fill="#152e28"/></svg>'


class Handler(BaseHTTPRequestHandler):
    server_version='PencilDesk/1'
    def log_message(self,*args):
        pass

    def send(self,status,data,typ='application/json; charset=utf-8',extra=(),cache='no-store'):
        if isinstance(data,(dict,list)):
            data=json.dumps(data,ensure_ascii=False,separators=(',',':')).encode()
        elif isinstance(data,str):
            data=data.encode()
        self.send_response(status)
        for k,v in [('Content-Type',typ),('Content-Length',str(len(data))),('Cache-Control',cache),
                    ('Referrer-Policy','no-referrer'),('X-Content-Type-Options','nosniff'),
                    ('X-Frame-Options','DENY'),*extra]:
            self.send_header(k,v)
        self.end_headers()
        if data:
            self.wfile.write(data)

    def error(self,status,detail):
        return self.send(status,{'error':detail})

    @property
    def secure(self):
        return isinstance(self.connection, ssl.SSLSocket)

    @property
    def cookie_name(self):
        return '__Host-desk_session' if self.secure else 'desk_session'

    def auth(self):
        cookies=SimpleCookie()
        try: cookies.load(self.headers.get('Cookie',''))
        except Exception: return False
        cookie=cookies.get(self.cookie_name)
        if not cookie: return False
        with db() as c:
            return bool(c.execute('SELECT 1 FROM sessions WHERE token=? AND expires>?',(digest(cookie.value), time.time())).fetchone())

    def host_ok(self):
        host = self.headers.get('Host','').lower()
        return host == secure_address if self.secure else host in hosts

    def pairing(self):
        if self.secure or self.client_address[0] != '127.0.0.1' or self.headers.get('Host','').split(':')[0] not in ('127.0.0.1','localhost'):
            return self.error(403,'请在 Mac 本机打开配对页')
        key=secrets.token_urlsafe(24)
        with LOCK:
            for old,exp in list(PAIR.items()):
                if exp<time.time(): PAIR.pop(old,None)
            PAIR[digest(key)]=time.time()+900
        tpl=(ROOT/'pairing.html').read_text()
        if secure_address:
            label = f'https://{secure_address}'
            qr = qr_svg(f'{label}/#pair={key}')
            tpl = tpl.replace('data-name-option', 'hidden').replace('刷新 IP 二维码', '刷新 HTTPS 二维码')
        else:
            ip = local_ip() if args.bind != '127.0.0.1' else '127.0.0.1'
            by_name = parse_qs(urlsplit(self.path).query).get('name') == ['1']
            address = hostname if by_name and ip != '127.0.0.1' else ip
            hosts.add(f'{address}:{port}'.lower())
            addr=f'http://{address}:{port}/#pair={key}'
            qr = qr_svg(addr) if ip != '127.0.0.1' else '<p>当前没有可供 iPad 访问的局域网 IPv4 地址。连接 Wi-Fi 后刷新此页。</p>'
            label = f'{address}:{port}' if ip != '127.0.0.1' else '仅限 Mac 本机'
        self.send(200,tpl.replace('<!--QR-->',qr).replace('PAIR_ADDRESS',html.escape(label)).replace('LOCAL_PAIR','http://127.0.0.1:'+str(port)+'/#pair='+key),'text/html; charset=utf-8')

    def stream(self):
        with EVENTS:
            seen = VERSIONS.copy()
        self.close_connection = True
        self.send_response(200)
        self.send_header('Content-Type','text/event-stream')
        self.send_header('Cache-Control','no-store, no-transform')
        self.send_header('X-Accel-Buffering','no')
        self.end_headers()
        try:
            self.wfile.write(b'data: ready\n\n')
            while True:
                with EVENTS:
                    EVENTS.wait_for(lambda: seen != VERSIONS, timeout=12)
                    topics = [name for name in VERSIONS if VERSIONS[name] != seen[name]]
                    seen = VERSIONS.copy()
                if not self.auth():
                    return
                frame = ''.join(f'data: {name}\n\n' for name in topics) or ': heartbeat\n\n'
                self.wfile.write(frame.encode())
        except (OSError, sqlite3.Error):
            return

    def do_GET(self):
        try:
            if not self.host_ok(): return self.error(403,'主机地址无效')
            route=urlsplit(self.path)
            path=route.path
            if path=='/pair': return self.pairing()
            if path=='/health': return self.send(200,{'app':'pencil-desk','ready':True})
            if path.startswith('/api/'):
                if not self.auth(): return self.error(401,'请扫描 Mac 上的配对二维码')
                if path=='/api/session': return self.send(200,{'threadId':thread_id})
                if path=='/api/events': return self.stream()
                if path=='/api/history':
                    status,payload,tag=history_response(self.headers.get('If-None-Match'),self.headers.get('X-Desk-Delta')=='1')
                    return self.send(status,payload,extra=[('ETag',tag),('Vary','X-Desk-Delta')])
                with db() as c:
                    if path=='/api/jobs':
                        rows=c.execute('SELECT id,kind,status,refs,result,created,round,summary FROM jobs ORDER BY created DESC')
                        return self.send(200,[job_dict(r) for r in rows])
                    if path=='/api/docs':
                        since=int(parse_qs(route.query).get('since',['0'])[0])
                        rows=c.execute('SELECT * FROM docs WHERE version>? ORDER BY version',(since,))
                        return self.send(200,[{'id':r['id'],'version':r['version'],'value':json.loads(r['body'])} for r in rows])
                return self.error(404,'路径不存在')
            file=(PUBLIC/(path.lstrip('/') or 'index.html')).resolve()
            if not file.is_relative_to(PUBLIC) or not file.is_file():return self.error(404,'文件不存在')
            etag=f'"{file.stat().st_mtime_ns:x}-{file.stat().st_size:x}"'
            if self.headers.get('If-None-Match')==etag:
                return self.send(304,b'',extra=[('ETag',etag)],cache='no-cache')
            return self.send(200,file.read_bytes(),mimetypes.guess_type(file.name)[0] or 'application/octet-stream',extra=[('ETag',etag)],cache='private, no-cache')
        except (BrokenPipeError,ConnectionResetError):
            pass
        except Exception as exc:
            self.error(503,str(exc)[:450])

    def do_POST(self):
        try:
            scheme = 'https://' if self.secure else 'http://'
            if not self.host_ok() or self.headers.get('Origin') not in {None,scheme+self.headers.get('Host','')}:
                return self.error(403,'请求来源无效')
            if self.headers.get_content_type()!='application/json':return self.error(415,'需要 JSON')
            length=int(self.headers.get('Content-Length','0'))
            if not 0<length<=MAX_BODY:return self.error(413,'单次内容过大，请减少附图后重试')
            data=json.loads(self.rfile.read(length))
            if not isinstance(data,dict):raise ValueError('格式无效')
            if self.path=='/api/pair':
                with LOCK: exp=PAIR.pop(digest(str(data.get('code',''))),0)
                if exp<time.time():return self.error(401,'二维码已用过或过期，请刷新 Mac 配对页')
                session=secrets.token_urlsafe(40)
                with db() as c:
                    c.execute('INSERT INTO sessions VALUES (?,?)',(digest(session),time.time()+86400*90))
                return self.send(200,{'ok':True},extra=[('Set-Cookie',f'{self.cookie_name}={session}; HttpOnly; SameSite=Strict; Path=/; Max-Age=7776000' + ('; Secure' if self.secure else ''))])
            if not self.auth():return self.error(401,'请重新配对')
            if self.path=='/api/docs':
                id_=data.get('id')
                if not valid_id(id_):raise ValueError('草稿编号无效')
                with db() as c:
                    c.execute('BEGIN IMMEDIATE')
                    old=c.execute('SELECT version FROM docs WHERE id=?',(id_,)).fetchone()
                    if int(data.get('version',0))!=(old['version'] if old else 0):
                        return self.error(409,'另一设备已更新此批注')
                    ver=c.execute('SELECT COALESCE(MAX(version),0)+1 FROM docs').fetchone()[0]
                    c.execute('INSERT OR REPLACE INTO docs VALUES (?,?,?)',(id_,ver,json.dumps(data.get('value'),ensure_ascii=False)))
                notify('docs')
                return self.send(200,{'version':ver})
            if self.path=='/api/jobs':
                id_=str(UUID(data['id']))
                kind,notes=check_notes(data)
                refs=[n['id'] for n in notes]
                expected_round = data.get('round')
                summary = data.get('summary','')
                if ('round' in data and type(expected_round) is not int) or not isinstance(summary,str):
                    raise ValueError('批次轮次或总说明格式无效')
                if kind == 'question' and ('round' in data or 'summary' in data):
                    raise ValueError('独立答疑没有批次轮次和总说明')
                summary = summary.strip()
                with db() as c:
                    c.execute('BEGIN IMMEDIATE')
                    old=c.execute('SELECT * FROM jobs WHERE id=?',(id_,)).fetchone()
                    if old:return self.send(200,job_dict(old))
                    if any(c.execute('SELECT 1 FROM deliveries WHERE ref=?',(ref,)).fetchone() for ref in refs):
                        return self.error(409,'已有批注已提交，请刷新回执')
                    round_number = None
                    if kind == 'batch':
                        round_number = c.execute("""
                            SELECT COALESCE(MAX(round),0)+1 FROM jobs
                            WHERE kind='batch' AND status!='failed'
                        """).fetchone()[0]
                        if expected_round is not None and expected_round != round_number:
                            return self.send(409,{'error':'批注轮次已变化，请刷新后确认发送','round':round_number})
                    c.execute("""
                        INSERT INTO jobs(id,kind,status,payload,refs,result,created,round,summary)
                        VALUES (?,?,?,?,?,?,?,?,?)
                    """,(id_,kind,'pending',json.dumps(notes,ensure_ascii=False),json.dumps(refs),'{}',
                         time.time(),round_number,summary))
                    c.executemany('INSERT INTO deliveries VALUES (?,?)',[(ref,id_) for ref in refs])
                    receipt = job_dict(c.execute(
                        'SELECT id,kind,status,refs,result,created,round,summary FROM jobs WHERE id=?',
                        (id_,)).fetchone())
                POOL.submit(run_job,id_)
                return self.send(202,receipt)
            return self.error(404,'路径不存在')
        except (BrokenPipeError,ConnectionResetError):
            pass
        except (ValueError,TypeError,KeyError) as exc: self.error(400,str(exc)[:300])
        except Exception as exc: self.error(500,str(exc)[:400])


class HttpsServer(ThreadingHTTPServer):
    # Perform the handshake on a worker so a stalled client cannot block accept().
    def finish_request(self, request, client_address):
        request.settimeout(15)
        try:
            with self.context.wrap_socket(request, server_side=True) as conn:
                super().finish_request(conn, client_address)
                # wrap_socket detached the original descriptor, so TCPServer's
                # shutdown_request cannot send FIN for this connection.
                conn.shutdown(socket.SHUT_WR)
        except (ssl.SSLError, TimeoutError, ConnectionError):
            pass


def https_listener(path, bind, listen_port):
    config = json.loads(path.read_text())
    host = config['host'].lower()
    if not re.fullmatch(r'[a-z0-9][a-z0-9.-]{0,252}', host):
        raise ValueError('HTTPS host 应填写证书对应的域名或 IPv4 地址，不含协议和端口')
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(config['cert'], config['key'])
    listener = HttpsServer((bind, listen_port), Handler)
    listener.context = context
    listener.address = f'{host}:{listener.server_port}'
    return listener


if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--thread',required=True)
    parser.add_argument('--data',required=True,type=Path)
    parser.add_argument('--port',default=8426,type=int)
    parser.add_argument('--bind',default='0.0.0.0')
    args=parser.parse_args()
    os.umask(0o077)
    thread_id=str(UUID(args.thread))
    args.data.mkdir(parents=True,exist_ok=True)
    DB=args.data/'desk.sqlite3'
    adapter=Bridge(thread_id,args.data)
    port=args.port
    lan=local_ip() if args.bind!='127.0.0.1' else '127.0.0.1'
    try:
        hostname=subprocess.check_output(['/usr/sbin/scutil','--get','LocalHostName'],text=True,timeout=2).strip()+'.local'
    except (OSError,subprocess.SubprocessError):
        hostname=lan
    hosts={f'{x}:{port}'.lower() for x in (lan,hostname,'localhost','127.0.0.1',socket.gethostname())}
    bootstrap()
    config = Path.home() / 'Library/Application Support/PencilDesk/https.json'
    if config.is_file():
        tls = https_listener(config, args.bind, port + 1)
        secure_address = tls.address
        threading.Thread(target=tls.serve_forever, daemon=True).start()
    # The Mac launcher and QR page always stay reachable over loopback.
    httpd=ThreadingHTTPServer(('127.0.0.1' if secure_address else args.bind,port),Handler)
    stop = threading.Event()
    watcher = threading.Thread(target=adapter.watch, args=(lambda:notify('history'),stop), daemon=True)
    watcher.start()
    try:
        httpd.serve_forever()
    finally:
        stop.set()
