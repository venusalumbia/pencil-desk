"""Pair browsers to the local Mac and serve isolated Codex workspaces."""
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
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit, parse_qs
from uuid import UUID

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT / 'vendor'))
from qrcodegen import QrCode
from desktop_route import desktop_thread
from workspaces import Workspaces
import collab
import desktop_link
import lan_https
import vscode_link
from read_note import valid_ref

MAX_BODY = 40 * 1024 * 1024
PUBLIC = (ROOT / 'public').resolve()
LOCK = threading.Lock()
PAIR = {}
SKILL_TOKEN = os.environ.pop("PENCIL_DESK_CONTROL","")
DESKTOP_TOKEN = secrets.token_urlsafe(32)
secure_address = None
auto_tls = None


def tls_address():
    return auto_tls.address if auto_tls else secure_address


def tls_only():
    return not auto_tls.http_fallback if auto_tls else bool(secure_address)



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


def job_dict(row):
    job = {k:row[k] for k in ('id','kind','status','created')} | {
        'refs':json.loads(row['refs']), 'result':json.loads(row['result'] or '{}')}
    if row['kind'] in ('batch','collab'):
        job.update(round=row['round'],summary=row['summary'])
    return job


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
        return desks.device(digest(cookie.value))

    def host_ok(self):
        host = self.headers.get('Host','').lower()
        if self.secure:
            return bool(tls_address()) and host==tls_address()
        if tls_only():
            return self.local_admin()
        return host in hosts

    def local_admin(self):
        return (not self.secure and self.client_address[0]=='127.0.0.1' and
                self.headers.get('Host','').split(':')[0] in ('127.0.0.1','localhost'))

    def pairing(self):
        if not self.local_admin():
            return self.error(403,'请在 Mac 本机打开配对页')
        if auto_tls:
            auto_tls.restore(local_ip())
        state = auto_tls.status() if auto_tls else None
        address_tls = state['address'] if state else secure_address
        key=secrets.token_urlsafe(24)
        with LOCK:
            for old,exp in list(PAIR.items()):
                if exp<time.time(): PAIR.pop(old,None)
            PAIR[digest(key)]=time.time()+900
        tpl=(ROOT/'pairing.html').read_text()
        tpl = tpl.replace('HTTPS_STATE',json.dumps(state,ensure_ascii=True).replace('<',r'\u003c'))
        tpl = tpl.replace('LE_TERMS',lan_https.TERMS)
        if address_tls:
            label = f'https://{address_tls}'
            qr = qr_svg(f'{label}/#pair={key}')
            tpl = tpl.replace('data-name-option', 'hidden')
        elif state and state['state']!='off':
            label = qr = ''
            tpl = tpl.replace('data-pair-content', 'hidden').replace('data-name-option', 'hidden').replace('刷新二维码', '重新检查网络')
        else:
            ip = local_ip() if args.bind != '127.0.0.1' else '127.0.0.1'
            by_name = parse_qs(urlsplit(self.path).query).get('name') == ['1']
            address = hostname if by_name and ip != '127.0.0.1' else ip
            hosts.add(f'{address}:{port}'.lower())
            addr=f'http://{address}:{port}/#pair={key}'
            qr = qr_svg(addr) if ip != '127.0.0.1' else '<p>当前没有可供 iPad 访问的局域网 IPv4 地址。连接 Wi-Fi 后刷新此页。</p>'
            label = f'{address}:{port}' if ip != '127.0.0.1' else '仅限 Mac 本机'
        self.send(200,tpl.replace('DESKTOP_TOKEN',DESKTOP_TOKEN).replace('<!--QR-->',qr).replace('PAIR_ADDRESS',html.escape(label)).replace('LOCAL_PAIR','http://127.0.0.1:'+str(port)+'/#pair='+key),'text/html; charset=utf-8')

    def stream(self, desk, device):
        with desks.connected_device(device.token), desk.subscribe() as seen:
            self.stream_events(desk, seen, device)

    def stream_events(self, desk, seen, device):
        self.close_connection = True
        self.send_response(200)
        self.send_header('Content-Type','text/event-stream')
        self.send_header('Cache-Control','no-store, no-transform')
        self.send_header('X-Accel-Buffering','no')
        self.end_headers()
        try:
            self.wfile.write(b'data: ready\n\n')
            if desks.ticket(device):
                self.wfile.write(b'data: binding\n\n')
            receipt=collab.sync(desk)
            last_frame=time.monotonic()
            while True:
                with desk.events:
                    desk.events.wait_for(lambda: seen != desk.versions, timeout=0.8 if receipt else 12)
                    topics = [name for name in desk.versions if desk.versions[name] != seen[name]]
                    seen = desk.versions.copy()
                # The Mac hook has no HTTP connection to the desk. While a batch
                # is outstanding, follow its tiny SQLite receipt locally and
                # wake the browser only on transitions.
                if receipt or 'jobs' in topics:
                    current=collab.sync(desk)
                    if current!=receipt and 'jobs' not in topics:
                        topics.append('jobs')
                    receipt=current
                if not topics and time.monotonic()-last_frame<12:
                    continue
                if not self.host_ok() or not self.auth():
                    return
                last_frame=time.monotonic()
                if 'binding' in topics and not desks.ticket(device):
                    topics.remove('binding')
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
            if path=='/local/https':
                if not self.local_admin():
                    return self.error(403,'请从 Mac 本机配对页操作。')
                return self.send(200,auto_tls.status() if auto_tls else {'state':'manual'})
            if path=='/local/desktop/version' and self.local_admin():
                return self.send(200,desktop_link.compatibility())
            if path=='/health': return self.send(200,{'app':'pencil-desk','ready':True})
            if path.startswith('/api/'):
                device=self.auth()
                if not device: return self.error(401,'请扫描 Mac 上的配对二维码')
                tid=parse_qs(route.query).get('thread',[device.home])[0]
                allowed=desks.allowed(device,tid)
                if path=='/api/session':
                    state = {'threadId':tid if allowed else device.home,'scoped':True}
                    binding = desks.ticket(device)
                    if binding:
                        state['binding'] = binding
                    return self.send(200,state)
                if not allowed: return self.error(403,'此设备未获准访问该对话')
                desk=desks.get(tid)
                if path=='/api/compatibility':
                    return self.send(200,{'desktop':desktop_link.compatibility(),
                                          'vscode':vscode_link.compatibility()})
                if path=='/api/collab':
                    return self.send(200,collab.check(desk))
                if path=='/api/jobs':
                    collab.sync(desk)
                if path=='/api/events': return self.stream(desk,device)
                if path=='/api/history':
                    status,payload,tag=desk.history_response(self.headers.get('If-None-Match'),self.headers.get('X-Desk-Delta')=='1')
                    return self.send(status,payload,extra=[('ETag',tag),('Vary','X-Desk-Delta')])
                with desk.db() as c:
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
            if self.path=='/local/bind':
                if (not self.local_admin() or self.headers.get('Origin') is not None
                        or not SKILL_TOKEN or not secrets.compare_digest(
                            self.headers.get('X-Pencil-Control',''),SKILL_TOKEN)):
                    return self.error(403,'只允许本机启动器绑定对话')
                target=str(UUID(str(data.get('threadId'))))
                with LOCK:
                    directed=desks.bind_current(target)
                    PAIR.clear()  # Old QR codes must never grant a different thread.
                return self.send(200,{'threadId':target,'directed':directed})
            if self.path in ('/local/desktop/start','/local/https'):
                if (not self.local_admin() or self.headers.get('Origin') != scheme+self.headers['Host']
                        or not secrets.compare_digest(self.headers.get('X-Desktop-Token',''),DESKTOP_TOKEN)):
                    return self.error(403,'请从 Mac 本机配对页启动。')
                if self.path=='/local/https':
                    action = data.get('action')
                    if (action not in ('enable','disable') or
                            (action=='enable' and (data.get('terms')!=lan_https.TERMS
                              or not lan_https.private(data.get('ip'))))):
                        return self.error(400,'请核对地址并同意证书协议。')
                    if not auto_tls:
                        return self.error(409,'手动配置的证书请在 Mac 管理。')
                    try:
                        if action=='enable':
                            auto_tls.enable(data['ip'])
                        else:
                            auto_tls.disable()
                    except (lan_https.SetupError,OSError) as exc:
                        return self.error(409,lan_https.error_message(exc))
                    return self.send(200,auto_tls.status())
                try:
                    return self.send(200,desktop_link.start())
                except (OSError,RuntimeError) as exc:
                    return self.error(503,str(exc))
            if self.path=='/api/pair':
                with LOCK:
                    exp=PAIR.pop(digest(str(data.get('code',''))),0)
                    if exp<time.time():return self.error(401,'二维码已用过或过期，请刷新 Mac 配对页')
                    session=secrets.token_urlsafe(40)
                    desks.pair(digest(session))
                return self.send(200,{'ok':True},extra=[('Set-Cookie',f'{self.cookie_name}={session}; HttpOnly; SameSite=Strict; Path=/; Max-Age=7776000' + ('; Secure' if self.secure else ''))])
            route=urlsplit(self.path)
            device=self.auth()
            if not device: return self.error(401,'请重新配对')
            tid=parse_qs(route.query).get('thread',[None])[0]
            if tid is not None and not desks.allowed(device,tid):
                return self.error(403,'此设备未获准访问该对话')
            if route.path=='/api/bind':
                if not tid or tid!=data.get('threadId'):
                    return self.error(409,'页面与当前会话不一致')
                try:
                    return self.send(200,desks.accept_binding(device,data.get('binding'),data.get('cached')))
                except ValueError as exc:
                    return self.error(409,str(exc))
                except Exception:
                    return self.error(503,'无法读取刚绑定的对话，已保留原页面')
            if route.path in ('/api/vscode/list','/api/vscode/select'):
                if not tid or tid!=data.get('threadId'):
                    return self.error(409,'页面与当前会话不一致，请刷新网页后重试')
                catalog=desks.vscode
                try:
                    if route.path=='/api/vscode/list':
                        return self.send(200,catalog.list(device.token,tid,data.get('more')))
                    def selected():
                        return catalog.resolve(device.token,data.get('choice'))
                    return self.send(200,desks.switch(device,selected,data.get('cached')))
                except ValueError as exc:
                    return self.error(409,str(exc))
                except Exception:
                    return self.error(503,'暂时无法读取 VS Code 对话，请检查 Mac 上的 Codex，原页面已保留')
            if route.path=='/api/switch':
                try:
                    return self.send(200,desks.switch(device,desktop_thread,data.get('cached')))
                except ValueError as exc:
                    return self.error(409,str(exc))
                except Exception:
                    return self.error(503,'暂时无法读取 Mac 对话，原页面已保留')
            if route.path not in ('/api/docs','/api/jobs','/api/collab'):
                return self.error(404,'路径不存在')
            # v0.4 clients can write only to their home. After the first
            # refresh, every write must explicitly name its destination.
            if tid != data.get('threadId') or (tid is None and desks.has_switched(device)):
                return self.error(409,'页面与提交的会话不一致，请刷新网页后重试')
            desk=desks.get(tid or device.home)
            if route.path=='/api/collab':
                if not tid:
                    return self.error(409,'请指定当前对话')
                notes=[] if data.get('action')=='withdraw' else check_notes(dict(data,kind='batch'))[1]
                try:
                    row=collab.handoff(desk,data,notes)
                except (ValueError,RuntimeError,OSError) as exc:
                    return self.error(409,str(exc)[:250])
                desk.notify('jobs')
                return self.send(200,job_dict(row))
            if route.path=='/api/docs':
                id_=data.get('id')
                if not valid_id(id_):raise ValueError('草稿编号无效')
                with desk.db() as c:
                    c.execute('BEGIN IMMEDIATE')
                    locked=collab.active(c)
                    if locked and (id_ in json.loads(locked['refs']) or id_=='summary-round-'+str(locked['round'])):
                        return self.error(409,'本轮已交接，请先撤回再编辑')
                    old=c.execute('SELECT version FROM docs WHERE id=?',(id_,)).fetchone()
                    if int(data.get('version',0))!=(old['version'] if old else 0):
                        return self.error(409,'另一设备已更新此批注')
                    ver=c.execute('SELECT COALESCE(MAX(version),0)+1 FROM docs').fetchone()[0]
                    c.execute('INSERT OR REPLACE INTO docs VALUES (?,?,?)',(id_,ver,json.dumps(data.get('value'),ensure_ascii=False)))
                desk.notify('docs')
                return self.send(200,{'version':ver})
            if route.path=='/api/jobs':
                id_=str(UUID(data['id']))
                kind,notes=check_notes(data)
                refs=[n['id'] for n in notes]
                channels = data.get('accelerators',[])
                if (not isinstance(channels,list) or len(channels)>2 or
                        any(k not in ('desktop','vscode') for k in channels)):
                    raise ValueError('未知的批注连接方式')
                expected_round = data.get('round')
                summary = data.get('summary','')
                if ('round' in data and type(expected_round) is not int) or not isinstance(summary,str):
                    raise ValueError('批次轮次或总说明格式无效')
                if kind == 'question' and ('round' in data or 'summary' in data):
                    raise ValueError('独立答疑没有批次轮次和总说明')
                summary = summary.strip()
                if kind=='batch': collab.sync(desk)
                with desk.db() as c:
                    c.execute('BEGIN IMMEDIATE')
                    old=c.execute('SELECT * FROM jobs WHERE id=?',(id_,)).fetchone()
                    if old:return self.send(200,job_dict(old))
                    if any(c.execute('SELECT 1 FROM deliveries WHERE ref=?',(ref,)).fetchone() for ref in refs):
                        return self.error(409,'已有批注已提交，请刷新回执')
                    round_number = None
                    if kind == 'batch':
                        if collab.active(c):
                            return self.error(409,'请先在 Mac 发送或撤回当前交接')
                        round_number = collab.next_round(c)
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
                desk.submit(id_, tuple(channels))
                return self.send(202,receipt)
        except (BrokenPipeError,ConnectionResetError):
            pass
        except (ValueError,TypeError,KeyError) as exc: self.error(400,str(exc)[:300])
        except Exception as exc: self.error(500,str(exc)[:400])


class SecureHandler(Handler):
    # Reuse TLS for the page, its modules and normal API calls. Never
    # reuse a socket carrying an unread body or a streaming response.
    protocol_version = 'HTTP/1.1'

    def parse_request(self):
        if not super().parse_request():
            return False
        if (self.headers.get('Transfer-Encoding') or
            len(self.headers.get_all('Content-Length',[]))>1 or
            (self.command=='GET' and self.headers.get('Content-Length','0')!='0')):
            self.close_connection = True
            self.error(400,'不支持的请求长度')
            return False
        return True

    def send_response(self,code,message=None):
        super().send_response(code,message)
        if code>=400 or self.close_connection:
            self.send_header('Connection','close')


class HttpsServer(ThreadingHTTPServer):
    # Perform the handshake on a worker so a stalled client cannot block accept().
    def finish_request(self, request, client_address):
        request.settimeout(15)
        try:
            request.setsockopt(socket.IPPROTO_TCP,socket.TCP_NODELAY,1)
        except OSError:
            pass  # Peer may have disconnected before the handshake.
        try:
            with self.context.wrap_socket(request, server_side=True) as conn:
                super().finish_request(conn, client_address)
                # wrap_socket detached the original descriptor, so TCPServer's
                # shutdown_request cannot send FIN for this connection.
                try:
                    conn.shutdown(socket.SHUT_WR)
                except OSError:
                    pass  # Browser already closed the keep-alive connection.
        except (ssl.SSLError, TimeoutError, ConnectionError):
            pass


def https_listener(path, bind, listen_port):
    return tls_listener(json.loads(path.read_text()),bind,listen_port)


def tls_listener(config, bind, listen_port):
    host = config['host'].lower()
    if not re.fullmatch(r'[a-z0-9][a-z0-9.-]{0,252}', host):
        raise ValueError('HTTPS host 应填写证书对应的域名或 IPv4 地址，不含协议和端口')
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(config['cert'], config['key'])
    listener = HttpsServer((bind, listen_port), SecureHandler)
    listener.context = context
    listener.address = f'{host}:{listener.server_port}'
    return listener


def main():
    global args, desks, port, hosts, secure_address, auto_tls
    parser=argparse.ArgumentParser()
    parser.add_argument('--thread',required=True)
    parser.add_argument('--data',required=True,type=Path)
    parser.add_argument('--port',default=8426,type=int)
    parser.add_argument('--bind',default='0.0.0.0')
    args=parser.parse_args()
    os.umask(0o077)
    thread_id=str(UUID(args.thread))
    args.data.mkdir(parents=True,exist_ok=True)
    root=args.data.parent if args.data.name==thread_id else args.data
    desks=Workspaces(thread_id,root,home_dir=args.data)
    port=args.port
    lan=local_ip() if args.bind!='127.0.0.1' else '127.0.0.1'
    try:
        hostname=subprocess.check_output(['/usr/sbin/scutil','--get','LocalHostName'],text=True,timeout=2).strip()+'.local'
    except (OSError,subprocess.SubprocessError):
        hostname=lan
    hosts={f'{x}:{port}'.lower() for x in (lan,hostname,'localhost','127.0.0.1',socket.gethostname())}
    config = Path.home() / 'Library/Application Support/PencilDesk/https.json'
    if config.is_file():
        tls = https_listener(config, args.bind, port + 1)
        secure_address = tls.address
        threading.Thread(target=tls.serve_forever, daemon=True).start()
    # The Mac launcher and QR page always stay reachable over loopback.
    httpd=ThreadingHTTPServer(('127.0.0.1' if secure_address else args.bind,port),Handler)
    if not secure_address and args.bind!='127.0.0.1':
        auto_tls = lan_https.Manager(config.parent/'lan-https',local_ip,
                                    lambda cfg:tls_listener(cfg,cfg['ip'] if args.bind=='0.0.0.0' else args.bind,port+1))
        auto_tls.restore(lan)
        threading.Thread(target=auto_tls.timer,daemon=True).start()
    httpd.serve_forever()


if __name__ == '__main__':
    main()
