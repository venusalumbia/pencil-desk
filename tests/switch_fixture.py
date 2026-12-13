"""Loopback-only test fixture. Standard input simulates the selected desktop route."""
import hashlib
import json
from pathlib import Path
import secrets
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
from uuid import uuid4

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import server

a,b = str(uuid4()), str(uuid4())
current = a


class FakeCodex:
    def __init__(self, tid, folder):
        self.tid = tid

    def history(self):
        name = 'A' if self.tid == a else 'B'
        body = '**标注对象** 的文字来自 '+name
        def message(key, text):
            return dict(id=key,role='assistant',text=text,
                        sourceVersion=hashlib.sha256(text.encode()).hexdigest())
        # Forked conversations can share message IDs.
        return dict(title='对话 '+name,messages=[message(str(i),name+' 的第 '+str(i)+' 条消息') for i in range(24)]+[message('last',body)])

    def watch(self, changed, stop):
        stop.wait()

    def submit(self, key, notes, question, **kwargs):
        return dict(status='queued',clientId=self.tid)


with tempfile.TemporaryDirectory() as folder, server.ThreadingHTTPServer(('127.0.0.1',0),server.Handler) as http:
    server.args=SimpleNamespace(bind='127.0.0.1')
    server.port=http.server_port
    server.hosts={'127.0.0.1:'+str(server.port)}
    server.desks=server.Workspaces(a,Path(folder),FakeCodex)
    server.desktop_thread=lambda:current
    code=secrets.token_urlsafe(24)
    server.PAIR[server.digest(code)]=time.time()+60
    threading.Thread(target=http.serve_forever,daemon=True).start()
    print(json.dumps(dict(port=server.port,a=a,b=b,code=code)),flush=True)
    for line in sys.stdin:
        current = a if line.strip()=='A' else b
        print('ready',flush=True)
    http.shutdown()
