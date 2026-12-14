"""Optional, Mac-only certificate provisioning. No calls on the iPad request path."""
import hashlib
import io
import ipaddress
import json
import os
from pathlib import Path
import platform
import re
import socket
import ssl
import subprocess
import tarfile
import tempfile
import threading
import time

VERSION = '0.6.0'
TERMS = 'https://letsencrypt.org/documents/LE-SA-v1.8-July-06-2026.pdf'
# Published release archive and its executable. Never run an unpinned download.
DIGESTS = {
    'arm64': ('18582720bdacb8b3240a6fa5ced3a848c6ed95b49722e8b7a335ea5932aaf7ca',
              'b381bbbd5bd49c0a12c61c4e77315fb901f242005fbf490c275702eb37ba881a'),
    'amd64': ('f75c6a1133dbc2cb5e8d1618e921e50f5637374e1f60311274ff074051d6c7eb',
              'd8c5b80512786fec501a1d45b04f029e6464c362bf406df572c857eeed4a1e1d'),
}
NETWORKS = tuple(map(ipaddress.ip_network, ('10.0.0.0/8','172.16.0.0/12','192.168.0.0/16')))


class SetupError(Exception):
    pass


def private(ip):
    try:
        return isinstance(ip,str) and any(ipaddress.IPv4Address(ip) in net for net in NETWORKS)
    except ValueError:
        return False


def atomic(path, data, mode=0o600):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as tmp:
        tmp.write(data)
        os.fchmod(tmp.fileno(),mode)
    os.replace(tmp.name,path)


def download(url):
    try:
        return subprocess.check_output(['/usr/bin/curl','-q','-fsSL','--proto','=https','--max-filesize',
                                        '12000000','--max-time','100','--retry','1',url],
                                       stderr=subprocess.DEVNULL,timeout=210)
    except (OSError,subprocess.SubprocessError):
        raise SetupError('无法下载 Lancert，请确认 Mac 能连接 GitHub 后重试。') from None


def install(root):
    arch = {'x86_64':'amd64','arm64':'arm64'}.get(platform.machine())
    if not arch or platform.system()!='Darwin':
        raise SetupError('自动配置目前支持 Apple 芯片与 Intel Mac。')
    path = root / ('lancert-'+VERSION+'-'+arch) / 'lancert'
    archive_hash, exe_hash = DIGESTS[arch]
    if path.is_file() and hashlib.sha256(path.read_bytes()).hexdigest()==exe_hash:
        return path
    url = f'https://github.com/lucor/lancert-cli/releases/download/v{VERSION}/lancert_{VERSION}_darwin_{arch}.tar.gz'
    data = download(url)
    if hashlib.sha256(data).hexdigest()!=archive_hash:
        raise SetupError('Lancert 下载校验失败，已停止安装。')
    with tarfile.open(fileobj=io.BytesIO(data),mode='r:gz') as archive:
        binary = archive.extractfile('lancert').read()
        if hashlib.sha256(binary).hexdigest()!=exe_hash:
            raise SetupError('Lancert 程序校验失败，已停止安装。')
        atomic(path.with_name('LICENSE'),archive.extractfile('LICENSE').read())
        atomic(path,binary,0o700)
    return path


def certificate(root,ip,host):
    if not private(ip) or not isinstance(host,str) or not re.fullmatch(
            r'[a-z0-9][a-z0-9-]{0,61}[a-z0-9]\.lancert\.dev',host):
        raise SetupError('网络地址或证书域名不匹配。')
    folder = root/ip/'certs'/host
    return dict(host=host,ip=ip,cert=str(folder/'fullchain.pem'),key=str(folder/'privkey.pem'))


def trust():
    # python.org Python may have an empty trust store even when macOS has one.
    ca = '/etc/ssl/cert.pem'
    return ssl.create_default_context(cafile=ca if Path(ca).is_file() else None)


def verify(cfg):
    """Verify expiry, SAN, key and chain via a TLS handshake entirely in memory."""
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(cfg['cert'],cfg['key'])
    inbound,outbound = ssl.MemoryBIO(),ssl.MemoryBIO()
    receiver,sender = ssl.MemoryBIO(),ssl.MemoryBIO()
    client = trust().wrap_bio(inbound,outbound,server_hostname=cfg['host'])
    server = ctx.wrap_bio(receiver,sender,server_side=True)
    for _ in range(8):
        try:
            client.do_handshake()
            return ssl.cert_time_to_seconds(client.getpeercert()['notAfter'])
        except ssl.SSLWantReadError:
            receiver.write(outbound.read())
        try:
            server.do_handshake()
        except ssl.SSLWantReadError:
            pass
        inbound.write(sender.read())
    raise SetupError('证书握手未完成，请重试。')


def resolves(host,ip):
    for delay in (0,2,5,10):
        time.sleep(delay)
        try:
            addresses = {a[4][0] for a in socket.getaddrinfo(host,None,type=socket.SOCK_STREAM)}
            # A VPN can synthesize a local-only address. Never use that
            # address for signing or as a replacement for the TLS hostname.
            if len(addresses)==1 and ipaddress.ip_address(next(iter(addresses))) in ipaddress.ip_network('198.18.0.0/15'):
                return 'proxy'
            if addresses == {ip}:
                return True
        except OSError:
            pass
    return False


def issue(root,ip,renew):
    if not private(ip):
        raise SetupError('请连接局域网 Wi-Fi 后重试。')
    tool = install(root)
    folder = root/ip
    folder.mkdir(mode=0o700,exist_ok=True)
    cmd = [str(tool),'--config-dir',str(folder)]
    if renew:
        cmd.append('renew')
    else:
        try:
            directory = json.loads(download('https://acme-v02.api.letsencrypt.org/directory'))
        except (ValueError, SetupError):
            raise SetupError('无法核对 Let’s Encrypt 协议，请检查网络并重试。') from None
        if directory.get('meta',{}).get('termsOfService') != TERMS:
            raise SetupError('证书协议已更新，请先更新擘画师再申请。')
        cmd.extend(['--accept-terms',ip])
    try:
        result = subprocess.run(cmd,stdin=subprocess.DEVNULL,capture_output=True,text=True,timeout=210)
    except (OSError,subprocess.SubprocessError):
        raise SetupError('证书工具超时或无法启动，请检查网络和 Mac 安全提示。') from None
    if result.returncode:
        message = result.stderr.lower()
        if 'rate limit' in message or 'ratelimited' in message:
            raise SetupError('签发次数已达上限，请稍后重试，避免多次申请。')
        if 'dns' in message or 'lookup' in message:
            raise SetupError('域名验证未完成，请检查网络 DNS 后重试。')
        raise SetupError('签发或续期失败，请检查能否连接 Lancert 与 Let’s Encrypt 后重试。')
    if renew:
        return None
    match = re.search(r'^Hostname:\s*(\S+)',result.stdout,re.M)
    if not match:
        raise SetupError('未收到证书域名，请重新检查。')
    return match[1]


def error_message(exc):
    if isinstance(exc,SetupError):
        return str(exc)
    if isinstance(exc,ssl.SSLError):
        return '证书链、有效期或私钥未通过验证，请核对 Mac 时间后重试。'
    if isinstance(exc,OSError) and getattr(exc,'errno',None) in (48,98):
        return 'HTTPS 端口被占用，请关闭占用程序后重试。'
    return '证书或本机服务不可用，请检查网络和存储权限后重试。'


class Manager:
    """One manager per Mac service. Profiles are independent of conversations."""
    def __init__(self, root, local_ip, listen):
        self.root, self.local_ip, self.listen = root, local_ip, listen
        self.flag = root/'enabled'
        # Older versions wrote b'1' after setup. Only an explicit opt-out
        # permits serving the workspace over unencrypted LAN HTTP.
        self.http_fallback = self.flag.is_file() and self.flag.read_bytes()==b'http'
        self.protected = self.flag.exists() and not self.http_fallback
        self.lock = threading.RLock()
        self.worker = None
        self.listener = None
        self.address = self.ip = self.message = ''
        self.expiry = self.check_at = 0
        self.proxy = False

    def status(self):
        with self.lock:
            state = 'ready' if self.address else 'network' if self.protected else (
                'off' if self.http_fallback else 'setup')
            return dict(state=state,canSetup=private(self.ip),
                        busy=bool(self.worker and self.worker.is_alive()),message=self.message,
                        ip=self.ip, address=self.address, proxy=self.proxy,
                        expires=time.strftime('%Y-%m-%d',time.localtime(self.expiry)) if self.expiry else '')

    def wait(self,timeout):
        if self.worker:
            self.worker.join(timeout)
        return not self.status()['busy']

    def close(self):
        with self.lock:
            self.address = ''
            self.expiry = 0
            if self.listener:
                self.listener.shutdown()
                self.listener.server_close()
                self.listener = None

    def disable(self):
        with self.lock:
            if self.status()['busy']:
                raise SetupError('请等本次检查结束。')
            atomic(self.flag,b'http')
            self.close()
            self.http_fallback = True
            self.protected = self.proxy = False
            self.message = ''

    def _activate(self,cfg,expiry,meta):
        checked = meta.get('checked')
        if type(checked) not in (float,int) or not 0<checked<=time.time()+300:
            raise SetupError('证书检查记录异常，请核对 Mac 时间并重试。')
        if self.listener and self.address.split(':')[0]==cfg['host']:
            ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            ctx.load_cert_chain(cfg['cert'],cfg['key'])
            self.listener.context = ctx
        else:
            self.close()
            listener = self.listen(cfg)
            try:
                if not self.protected:
                    atomic(self.flag,b'1')
                self.http_fallback = False
                self.protected = True
                self.listener = listener
                threading.Thread(target=listener.serve_forever,daemon=True).start()
            except Exception:
                listener.server_close()
                self.listener = None
                raise
        self.address = self.listener.address
        self.expiry = expiry
        self.proxy = meta.get('proxy',False)
        self.check_at = checked+86400
        self.message = ''

    def restore(self,ip):
        """Fast path. No external request, executable or certificate issuance."""
        with self.lock:
            if self.status()['busy']:
                return
            if ip!=self.ip or (self.expiry and self.expiry<=time.time()):
                self.close()
                self.ip = ip
                self.proxy = False
                self.message = ''
                self.check_at = 0
            if not self.protected or self.listener:
                return
            if not private(ip) or not (self.root/ip/'profile.json').is_file():
                self.message = '网络已变化，请为当前网络启用安全连接。'
                return
            try:
                meta = json.loads((self.root/ip/'profile.json').read_text())
                cfg = certificate(self.root,ip,meta['host'])
                self._activate(cfg,verify(cfg),meta)
            except (OSError,SetupError,KeyError,ValueError,TypeError) as exc:
                self.message = error_message(exc)

    def enable(self,ip):
        with self.lock:
            if self.status()['busy']:
                raise SetupError('正在检查，请稍候。')
            if not private(ip) or ip!=self.local_ip():
                raise SetupError('局域网地址已变化或不可用，请刷新配对页。')
            self.restore(ip)
            self._start(ip,False)

    def _start(self,ip,renew):
        self.message = '正在检查续期…' if renew else '正在准备安全连接，首次启用可能需要几分钟…'
        self.worker = threading.Thread(target=self._run,args=(ip,renew),daemon=True)
        self.worker.start()

    def _run(self,ip,renew):
        try:
            profile = self.root/ip/'profile.json'
            if renew:
                meta = json.loads(profile.read_text())
                host = meta['host']
                issue(self.root,ip,True)
            else:
                host = issue(self.root,ip,False)
                meta = dict(host=host)
            cfg = certificate(self.root,ip,host)
            expiry = verify(cfg)
            if not renew:
                resolution = resolves(host,ip)
                if not resolution:
                    raise SetupError('DNS 暂未指向本机，请稍后重试或检查网络是否允许局域网域名。')
                meta['proxy'] = resolution=='proxy'
            if ip!=self.local_ip():
                raise SetupError('网络已切换，请刷新配对页。')
            meta['checked'] = time.time()
            with self.lock:
                atomic(profile,json.dumps(meta).encode())
                self._activate(cfg,expiry,meta)
        except Exception as exc:
            with self.lock:
                self.check_at = time.time()+3600
                self.message = error_message(exc)
                if self.address and self.expiry>time.time():
                    self.message += ' 现有证书仍有效。'

    def maintain(self,now):
        with self.lock:
            if not self.protected or self.status()['busy']:
                return
        self.restore(self.local_ip())
        with self.lock:
            if (self.protected and not self.status()['busy'] and private(self.ip)
                    and now>=self.check_at and (self.root/self.ip/'profile.json').is_file()):
                self._start(self.ip,True)

    def timer(self):
        while True:
            self.maintain(time.time())
            time.sleep(3600)
