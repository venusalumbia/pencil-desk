"""Exercise the Mac session owner with a real bundled CLI and an isolated model.

The GUI stand-in is a separate client which opens the generated /rpc URL.
Neither LaunchServices nor a real user's home, account or model is used.
"""
import base64
import json
import os
from pathlib import Path
import subprocess
import sys
import threading
import time
from unittest.mock import patch

from local_codex_smoke import ROOT, seed, submit, wait
from bridge import Bridge, _RPC
import desktop_link


def gui(url):
    # Match the path the desktop's WebSocket library will request.
    endpoint = url.split('ws+unix://localhost',1)[1].split(':/rpc')[0]
    sys.path.insert(0,str(ROOT/'vendor/websockets-15.0.1-py3-none-any.whl'))
    from websockets.sync.client import unix_connect
    with unix_connect(endpoint,uri='ws://localhost/rpc',proxy=None,compression=None) as ws:
        ws.send(json.dumps(dict(id=1,method='initialize',params=dict(
            clientInfo=dict(name='test_desktop',version='1.0')))))
        assert 'result' in json.loads(ws.recv(timeout=3))
    with _RPC(link=endpoint) as client:
        client.probing=False
        sid=seed(client,'Desktop fixture')
        Path('ready').write_text(sid)
        wait(lambda: Path('continue').exists() or Path('quit').exists(), 25)
        if Path('continue').exists():
            turn=client.call('turn/start',dict(threadId=sid,input=[dict(type='text',text='followup')]))['turn']
            assert client.wait_completed(sid,turn['id'],8)['status']=='completed'
            Path('continued').touch()
        wait(lambda: Path('quit').exists(), 25)


def check_default(binary, data):
    """An existing official control endpoint, without using the session launcher."""
    folder=desktop_link.home()/'app-server-control'
    folder.mkdir(mode=0o700,exist_ok=True)
    endpoint=folder/'app-server-control.sock'
    child=subprocess.Popen([binary,'app-server','--listen','unix://'+str(endpoint)],
                           stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    try:
        wait(endpoint.is_socket,5)
        with _RPC(link=endpoint) as owner:
            owner.probing=False
            sid=seed(owner,'already open')
            bridge=Bridge(sid,data)
            assert submit(bridge,'automatic probe')['direct']
            wait(lambda:len(owner.call('thread/turns/list',dict(threadId=sid))['data'])==2)
            wait(lambda:owner.call('thread/read',dict(threadId=sid))['thread']['status']['type']=='idle')
            with bridge.consumer_lock:
                pass
            print('OK: discovered official socket without a launcher')
    finally:
        child.terminate()
        child.wait(timeout=6)
        endpoint.unlink(missing_ok=True)


def check_desktop(exe, model, data):
    app = next(p for p in Path(exe).parents if p.name in ('ChatGPT.app','Codex.app'))
    with patch.object(desktop_link,'installation',return_value=(app,exe)):
        check_session(model,data)


def check_session(model,data):
    cmd = desktop_link.gui_command
    binary = os.environ['PENCIL_CODEX_BIN']
    def fake_command(app, endpoint):
        url = cmd(app,endpoint)[3]
        return [sys.executable,str(Path(__file__).resolve()),url]
    def start():
        with patch.object(desktop_link,'running',return_value=False), \
             patch.object(desktop_link,'gui_command',side_effect=fake_command):
            desktop_link.session(print)
    thread=threading.Thread(target=start,daemon=True)
    thread.start()
    try:
        wait(lambda: Path('ready').is_file() and len(Path('ready').read_text())>20, 10)
        sid=Path('ready').read_text()
        endpoint,=desktop_link.candidates()
        bridge=Bridge(sid,data)
        image='data:image/png;base64,'+base64.b64encode((ROOT/'public/icon.png').read_bytes()).decode()
        start=time.monotonic()
        receipt=submit(bridge,'Mac image',image=image)
        assert receipt.get('direct'), receipt
        wait(lambda:len(model.inputs)>=2)
        elapsed=model.arrivals[1]-start
        assert 'Mac image' in model.inputs[1] and 'data:image/png' in model.inputs[1]
        print(f'Desktop image arrival: {elapsed:.3f}s')
        assert elapsed < 1
        with _RPC(link=endpoint) as client:
            client.probing=False
            def idle():
                return client.call('thread/read',dict(threadId=sid))['thread']['status']['type']=='idle'
            wait(idle)
            model.release.clear()
            assert submit(bridge,'first_busy')['direct']
            wait(lambda:len(model.inputs)==3,4)
            assert submit(bridge,'last_busy')['direct']
            assert len(model.inputs)==3
            model.release.set()
            wait(lambda:len(model.inputs)==4,6)
            wait(idle)
            assert 'last_busy' not in model.inputs[2] and 'last_busy' in model.inputs[3]
            Path('continue').touch()
            wait(lambda: Path('continued').exists(),10)
            print('OK: busy queue respected and primary client can continue')
            assert len(model.inputs)==5
        with bridge.consumer_lock:
            pass
        # Re-use the same session after sender disconnects and close the GUI
        # during a turn, checking the child survives until the response ends.
        model.release.clear()
        assert submit(bridge,'close_during_response')['direct']
        wait(lambda:len(model.inputs)==6,4)
        Path('quit').touch()
        time.sleep(2.6)
        assert thread.is_alive() and endpoint.is_socket()
        model.release.set()
        thread.join(12)
        assert not thread.is_alive() and not endpoint.exists()
        with _RPC() as ordinary:
            turns=ordinary.call('thread/turns/list',dict(threadId=sid,sortDirection='desc',limit=10))['data']
            assert len(turns)==6 and all(t['status']=='completed' for t in turns), [t['status'] for t in turns]
        print('OK: GUI fixture exited mid-answer, all six turns completed once, backend stopped')
    finally:
        Path('quit').touch()
        model.release.set()
        thread.join(12)
    check_default(binary,data.parent/'default')


if __name__=='__main__':
    gui(sys.argv[1])
