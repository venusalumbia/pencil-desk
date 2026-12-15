"""Local HTTPS distribution, using a disposable CA confined to this test process."""
from functools import partial
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler
import os
from pathlib import Path
import ssl
import subprocess
import sys
import tempfile
import threading
import time
from distribution_smoke import run, environment

ROOT = Path(__file__).resolve().parents[1]


def test(artifact):
    with tempfile.TemporaryDirectory(prefix='pd-feed-',dir='/private/tmp') as tmp:
        base=Path(tmp)
        env=environment(base)
        public=base/'public'
        public.mkdir()
        seen=[]
        class Assets(SimpleHTTPRequestHandler):
            def log_message(self,*args):
                pass
            def do_GET(self):
                seen.append(self.path)
                super().do_GET()
        with ThreadingHTTPServer(('127.0.0.1',0),partial(Assets,directory=str(public))) as server:
            cfg=base/'local.cnf'
            cfg.write_text("""[req]
distinguished_name=dn
prompt=no
x509_extensions=local
[dn]
CN=localhost
[local]
subjectAltName=IP:127.0.0.1,DNS:localhost
basicConstraints=critical,CA:TRUE
""")
            crt=base/'ca.pem'
            key=base/'server.key'
            priv=base/'sign.key'
            run(['/usr/bin/openssl','req','-new','-x509','-nodes','-days','1','-newkey','rsa:2048',
                 '-config',cfg,'-keyout',key,'-out',crt],env)
            run(['/usr/bin/openssl','genrsa','-out',priv,'2048'],env)
            ctx=ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            ctx.load_cert_chain(crt,key)
            server.socket=ctx.wrap_socket(server.socket,server_side=True)
            threading.Thread(target=server.serve_forever,daemon=True).start()
            url='https://127.0.0.1:'+str(server.server_port)
            env['CURL_CA_BUNDLE']=str(crt)
            def release(v):
                out=base/v
                run([sys.executable,ROOT/'distribution/package.py',artifact,out,'--version',v,'--arch','arm64',
                     '--key',priv,'--base-url',url],env)
                for path in (out/'assets').iterdir():
                    path.replace(public/path.name)
                return out/'marketplace/plugins/pencil-desk/skills/pencil-desk-setup/scripts'
            scripts=release('0.11.0')
            assert not (scripts/'payload').exists()
            ctl=['/bin/bash',scripts/'control.sh']
            run(ctl+['install'],env)
            assert len(seen)==3,seen
            home=base/'Library/Application Support/PencilDesk/managed'
            exe=home/'current/pencil-desk'
            run(ctl+['status'],env)
            assert len(seen)==3
            release('0.11.1')
            run(ctl+['update'],env)
            assert len(seen)==6
            assert (home/'pending').resolve().name=='0.11.1'
            assert (home/'current').resolve().name=='0.11.0'
            run(ctl+['update'],env)
            assert len(seen)==8
            with (public/'mac-arm64.txt').open('ab') as f:
                f.write(b'bad')
            run(ctl+['update'],env,good=False)
            assert len(seen)==10 and 'OK' in run([exe,'doctor'],env)
            run(ctl+['uninstall'],env)
            assert not (base/'used-python').exists()
            server.shutdown()
            print('HTTPS signed download, staging, duplicate avoidance, signature rejection and removal OK')

if __name__=='__main__':
    test(Path(sys.argv[1]).resolve())
