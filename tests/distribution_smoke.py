"""Opt-in macOS artifact tests. Use disposable homes, local Codex fixtures and no external model."""
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
from uuid import uuid4

def run(args, env, *, good=True, data=None):
    p = subprocess.run(list(map(str,args)),input=data,env=env,cwd=env['HOME'],
                       text=True,capture_output=True,timeout=60)
    if (p.returncode == 0) != good:
        raise AssertionError((args,p.returncode,p.stdout[-500:],p.stderr[-800:]))
    return p.stdout

def environment(home):
    codex = home/'.codex'
    codex.mkdir()
    with socket.socket() as sock:
        sock.bind(('127.0.0.1',0))
        port = sock.getsockname()[1]
    tools = home/'blocked'
    tools.mkdir()
    for tool in ('python','python3','pip','pip3','uv'):
        path = tools/tool
        path.write_text('#!/bin/sh\ntouch "$HOME/used-python"\nexit 75\n')
        path.chmod(0o700)
    return dict(HOME=str(home),CODEX_HOME=str(codex),PATH=str(tools)+':/usr/bin:/bin:/usr/sbin:/sbin',
                LANG='en_US.UTF-8',PENCIL_DESK_LOOPBACK_PORT=str(port),TMPDIR=str(home))

def native(exe,env):
    assert exe.is_file(), 'missing standalone build'
    assert 'OK' in run([exe,'doctor'],env)
    assert '未运行' in run([exe,'status'],env)
    assert not run([exe,'hook'],env,data='{}')
    assert 'CODEX_THREAD_ID' in run_error([exe,'open'],env)
    run([exe,'hook-config','install'],env)
    content=(Path(env['CODEX_HOME'])/'hooks.json').read_text()
    assert 'python3' not in content and 'pencil-desk' in content
    run([exe,'hook-config','uninstall'],env)
    assert not (Path(env['HOME'])/'used-python').exists()
    print('native preflight OK')

def run_error(args,env):
    p=subprocess.run(args,cwd=env['HOME'],env=env,text=True,capture_output=True,timeout=20)
    assert p.returncode != 0
    return p.stderr


def marketplace(env, market, desktop, editor):
    from http.client import HTTPConnection
    from http.server import ThreadingHTTPServer
    import re
    import threading
    import time
    from local_codex_smoke import Responses, Editor, _RPC, seed, wait
    home = Path(env['HOME'])
    codex = Path(env['CODEX_HOME'])
    root = home/'Library/Application Support/PencilDesk'
    slug = 'pencil-desk@pencil-desk-lab'
    env['PENCIL_CODEX_BIN']=desktop
    if os.environ.get('PD_ROSETTA'): env['PD_ROSETTA']='1'
    os.environ.clear()
    os.environ.update(env)
    os.chdir(home)
    run([desktop,'plugin','marketplace','add',market],env)
    run([desktop,'plugin','add',slug],env)
    script, = (codex/'plugins/cache/pencil-desk-lab').glob('pencil-desk/*/skills/pencil-desk-setup/scripts/control.sh')
    prefix=['/usr/bin/arch','-x86_64'] if os.environ.get('PD_ROSETTA') else []
    ctl=[*prefix,'/bin/bash',script]
    shared=[*prefix,'/bin/bash',home/'.agents/skills/pencil-desk/control.sh']
    port=int(env['PENCIL_DESK_LOOPBACK_PORT'])
    headers={'Content-Type':'application/json'}
    def req(route,body=None):
        conn=HTTPConnection('127.0.0.1',port,timeout=25)
        conn.request('POST' if body else 'GET',route,json.dumps(body) if body else None,headers)
        resp=conn.getresponse()
        raw=resp.read()
        assert resp.status in (200,202),(route,resp.status,raw[:160])
        if route=='/api/pair':
            headers['Cookie']=resp.getheader('Set-Cookie').split(';')[0]
        return json.loads(raw) if route.startswith('/api/') else raw.decode()
    def skills(client):
        result=client.call('skills/list',dict(cwds=[str(home)],forceReload=True))
        return [s['name'] for s in result['data'][0]['skills']]
    with ThreadingHTTPServer(('127.0.0.1',0),Responses) as http:
        http.arrivals=[]
        http.inputs=[]
        http.release=threading.Event()
        http.release.set()
        (codex/'config.toml').open('a').write(f'''
[model_providers.fixture]
name="Test only"
base_url="http://127.0.0.1:{http.server_port}/v1"
wire_api="responses"
requires_openai_auth=false
request_max_retries=0
stream_max_retries=0
''')
        threading.Thread(target=http.serve_forever,daemon=True).start()
        try:
            with _RPC() as client:
                assert 'pencil-desk:pencil-desk-setup' in skills(client), 'plugin skill not discovered'
                a=seed(client,'Desktop Pencil')
            print(run(ctl+['open'],dict(env,CODEX_THREAD_ID=a)),flush=True)
            command=run(['/usr/bin/file',root/'managed/current/pencil-desk'],env)
            print(command.strip(),flush=True)
            if prefix:
                assert 'x86_64' in command
            record=root/'launcher.json'
            first=json.loads(record.read_text())
            assert first['thread']==a
            assert 'python3 ' not in req('/')
            code=re.search(r'/#pair=([\w-]+)',req('/pair'))[1]
            req('/api/pair',dict(code=code))
            assert req('/api/session')['threadId']==a
            assert 'Desktop Pencil' in str(req('/api/history'))
            # Register the optional bridge only in this temporary home.
            registry=home/'.vscode/extensions'
            pkg=registry/'openai.chatgpt-isolated'
            binary=pkg/'bin/macos-aarch64/codex'
            binary.parent.mkdir(parents=True)
            binary.symlink_to(editor)
            (pkg/'package.json').write_bytes((Path(editor).parents[2]/'package.json').read_bytes())
            (registry/'extensions.json').write_text(json.dumps([{
                'identifier':{'id':'openai.chatgpt'},'relativeLocation':pkg.name}]))
            exe=root/'managed/current/pencil-desk'
            wrapper=Path(run([exe,'link','setup'],env).strip().splitlines()[-1])
            assert 'python' not in wrapper.read_text()
            with Editor(str(wrapper)) as client:
                assert list((codex/'pencil-links').glob('v-*.sock'))
                assert 'pencil-desk' in skills(client),'shared skill not discovered'
                b=seed(client,'VS Code Pencil')
            vs=dict(env,CODEX_THREAD_ID=b,PENCIL_CODEX_BIN=editor)
            run(shared+['open'],vs)
            current=json.loads(record.read_text())
            assert current['thread']==b and first['pid']==current['pid']
            ticket=req('/api/session')['binding']
            answer=req('/api/bind?thread='+a,dict(threadId=a,binding=ticket))
            assert answer['threadId']==b and 'VS Code Pencil' in str(answer)
            src=next(m for m in answer['history']['messages'] if m['text']=='VS Code Pencil')
            job=dict(id=str(uuid4()),kind='batch',threadId=b,notes=[dict(id='n',index=1,
                     quote='VS Code',messageId=src['id'],text='Test reference',
                     sourceRef=dict(version=src['sourceVersion'],ranges=[[0,7]]))])
            req('/api/jobs?thread='+b,job)
            wait(lambda:any('Test reference' in x for x in http.inputs),30)
            msg=next(x for x in http.inputs if 'Test reference' in x)
            assert 'python3 ' not in msg
            key=re.search(r'pencil-desk.?.?read (\d{15})',msg)
            assert key, msg[-550:]
            exe=root/'managed/current/pencil-desk'
            assert 'VS Code' in run([exe,'read',key[1]],vs)
            run([exe,'read',key[1]],dict(env,CODEX_THREAD_ID=a),good=False)
            run(shared+['stop'],vs)
            run(shared+['open'],vs)
            assert json.loads(record.read_text())['thread']==b
            run(ctl+['stop'],env)
            run([exe,'hook-config','install'],env)
            cmd=json.loads((codex/'hooks.json').read_text())['hooks']['UserPromptSubmit'][0]['hooks'][0]['command']
            assert 'python3' not in cmd and 'managed/current' in cmd
            assert run(['/bin/sh','-c',cmd],env,data='{}')==''
            run(shared+['uninstall'],env)
            assert 'pencil-desk' not in (codex/'hooks.json').read_text()
            assert not wrapper.exists()
            assert (root/'devices.sqlite3').exists() and not (root/'managed/current').exists()
            run([desktop,'plugin','remove',slug],env)
            assert not script.exists()
            assert not (home/'used-python').exists()
            print('plugin, shared skill, isolated desktop and VS Code, send, read, restart, uninstall OK')
        finally:
            if (root/'managed/current/pencil-desk').is_file():
                run([root/'managed/current/pencil-desk','stop'],env)
            http.shutdown()


if __name__=='__main__':
    with tempfile.TemporaryDirectory(prefix='pd 验证 ',dir='/private/tmp') as tmp:
        native(Path(sys.argv[1]).resolve(),environment(Path(tmp)))
    if len(sys.argv)>2:
        with tempfile.TemporaryDirectory(prefix='pd mac ',dir='/private/tmp') as tmp:
            marketplace(environment(Path(tmp)),*map(os.path.abspath,sys.argv[2:5]))
