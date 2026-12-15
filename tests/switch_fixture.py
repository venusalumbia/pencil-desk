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
from bridge import Bridge
from ide_threads import VSCodeCatalog
from pencil_hook import receive

a,b = str(uuid4()), str(uuid4())
c,d,e = str(uuid4()), str(uuid4()), str(uuid4())
vs={c:('网站改版','首页导航与标题排版'),d:('网站改版','移动端留白'),e:('模型分析','比较两种计算方案')}
current = a
trusted = False
busy = False


class FakeCodex:
    def __init__(self, tid, folder):
        self.tid = tid
        self.log = folder/'session.jsonl'
        self.log.touch()
        self.prepare = Bridge(tid,folder).prepare

    def check_collab(self):
        return dict(ready=trusted,reason='trust')

    def handoff_cursor(self):
        if busy:
            raise ValueError('Mac 还有消息在排队')
        s=self.log.stat()
        return dict(path=str(self.log),inode=s.st_ino,offset=s.st_size,last='old')

    def history(self):
        name = {a:'A',b:'B',c:'C',d:'D',e:'E'}[self.tid]
        body = '**标注对象** 的文字来自 '+name
        def message(key, text):
            return dict(id=key,role='assistant',text=text,
                        sourceVersion=hashlib.sha256(text.encode()).hexdigest())
        # Forked conversations can share message IDs.
        data=dict(title='对话 '+name,messages=[message(str(i),name+' 的第 '+str(i)+' 条消息') for i in range(24)]+[message('last',body)])
        if self.tid in vs:
            data.update(vscodeProject=vs[self.tid][0],title=vs[self.tid][1])
        return data

    def watch(self, changed, stop):
        stop.wait()

    def submit(self, key, notes, question, **kwargs):
        return dict(status='queued',clientId=self.tid,direct=self.tid in vs and 'vscode' in kwargs.get('accelerators',()))


class FakeIndex:
    def __enter__(self): return self
    def __exit__(self,*exc): pass
    def call(self,method,params):
        assert method=='thread/list'
        rows=[]
        for i,(tid,(project,title)) in enumerate(vs.items()):
            if tid not in params.get('includedThreadIds',vs):
                continue
            path=Path(folder)/'sessions'/(tid+'.jsonl')
            path.touch()
            rows.append(dict(id=tid,source='vscode',originator='codex_vscode',cwd='/demo/'+project,
                             path=str(path),name=title,updatedAt=int(time.time())-60*(i*55+2)))
        return dict(data=rows)


with tempfile.TemporaryDirectory() as folder, server.ThreadingHTTPServer(('127.0.0.1',0),server.Handler) as http:
    server.args=SimpleNamespace(bind='127.0.0.1')
    server.port=http.server_port
    server.hosts={'127.0.0.1:'+str(server.port)}
    server.desks=server.Workspaces(a,Path(folder),FakeCodex)
    (Path(folder)/'sessions').mkdir()
    server.desks.vscode=VSCodeCatalog(FakeIndex,Path(folder))
    server.desktop_thread=lambda:current
    server.desktop_link.compatibility=lambda:dict(allowed=True,version='26.1209.41427 · CLI 0.177.4')
    server.vscode_link.compatibility=lambda:dict(allowed=True,version='26.1209.41427')
    server.desktop_link.start=lambda:dict(ok=False,message='测试中禁止启动真实应用')
    code=secrets.token_urlsafe(24)
    server.PAIR[server.digest(code)]=time.time()+60
    threading.Thread(target=http.serve_forever,daemon=True).start()
    print(json.dumps(dict(port=server.port,a=a,b=b,c=c,d=d,e=e,code=code)),flush=True)
    for line in sys.stdin:
        cmd=line.strip()
        if cmd in ('bind-A','bind-B','bind-C'):
            server.desks.bind_current({'A':a,'B':b,'C':c}[cmd[-1]])
        elif cmd=='review':
            trusted=True
        elif cmd in ('busy','idle'):
            busy=cmd=='busy'
        elif cmd=='send':
            tid=str(uuid4())
            log=server.desks.get(current).adapter.log
            result=receive(dict(session_id=current,hook_event_name='UserPromptSubmit',turn_id=tid,
                                prompt='1. 放大',transcript_path=str(log)),Path(folder))
            print(json.dumps(result),flush=True)
            with log.open('a') as file:
                print(json.dumps(dict(type='event_msg',payload=dict(type='task_complete',turn_id=tid,
                                                                     last_agent_message='好'))),file=file)
        else:
            current = a if cmd=='A' else b
        print('ready',flush=True)
    http.shutdown()
