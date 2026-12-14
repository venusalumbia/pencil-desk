"""Opt-in offline check: python3 tests/local_codex_smoke.py DESKTOP_CODEX VSCODE_CODEX

Omit VSCODE_CODEX for the Mac desktop transport and GUI stand-in.
Use --link with VSCODE_CODEX to test the extension's shared transport.
No editor window, real login, hook or user workspace is used.
"""
import argparse
import base64
import json
import os
from pathlib import Path
import sys
import shlex
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from bridge import _RPC
from workspaces import Workspaces


class Responses(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        if self.path != '/v1/responses':
            self.send_error(404)
            return
        payload = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        self.server.arrivals.append(time.monotonic())
        self.server.inputs.append(json.dumps(payload['input'], ensure_ascii=False))
        seq = len(self.server.inputs)
        self.server.release.wait(8)
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.end_headers()

        def event(name, **data):
            raw = json.dumps(dict(type=name, **data))
            self.wfile.write(f'event: {name}\ndata: {raw}\n\n'.encode())
            self.wfile.flush()

        response = dict(id=f'resp_{seq}', object='response', created_at=int(time.time()),
                        model='gpt-5.4', status='in_progress', output=[])
        message = dict(id=f'msg_{seq}', type='message', role='assistant', status='completed',
                       content=[dict(type='output_text', text='ok', annotations=[])])
        event('response.created', response=response)
        event('response.output_item.added', output_index=0,
              item=dict(message, content=[], status='in_progress'))
        event('response.output_text.delta', item_id=message['id'], output_index=0,
              content_index=0, delta='ok')
        event('response.output_item.done', output_index=0, item=message)
        event('response.completed', response=dict(response, status='completed', output=[message]))


class Editor(_RPC):
    """Use the VS Code integration's local session origin for the fixture."""
    def __init__(self, exe):
        previous = os.environ['PENCIL_CODEX_BIN']
        os.environ.update(PENCIL_CODEX_BIN=exe, CODEX_INTERNAL_ORIGINATOR_OVERRIDE='codex_vscode')
        try:
            super().__init__()
        finally:
            os.environ['PENCIL_CODEX_BIN'] = previous
            os.environ.pop('CODEX_INTERNAL_ORIGINATOR_OVERRIDE')

    def call(self, method, params):
        if method == 'initialize':
            params = dict(params, clientInfo=dict(name='VS Code', title='Codex Extension', version='0.0.1'))
        return super().call(method, params)


def wait(check, timeout=24):
    end = time.monotonic()+timeout
    while not check():
        if time.monotonic() > end:
            raise AssertionError('Local test did not reach expected state')
        time.sleep(0.1)


def seed(rpc, name):
    sid = rpc.call('thread/start', dict(cwd=str(Path.cwd()), modelProvider='fixture',
                   model='gpt-5.4', sandbox='read-only', approvalPolicy='never'))['thread']['id']
    prompt = [dict(type='text', text=name, text_elements=[])]
    turn = rpc.call('turn/start', dict(threadId=sid, input=prompt))['turn']
    assert rpc.wait_completed(sid, turn['id'], timeout=12)['status'] == 'completed'
    return sid


def submit(bridge, text, *, image=None, question=False):
    note = dict(id=str(uuid4()), index=1, quote='ok', text=text)
    if image:
        note['images'] = [image]
    return bridge.submit(str(uuid4()), [note], question=question, round=1, accelerators=("desktop","vscode"))


def check(exe, model, data, link=False):
    with _RPC() as desktop:
        home = seed(desktop, 'Other conversation')
    desks = Workspaces(home, data)
    desks.pair('sample')
    device = desks.device('sample')
    with Editor(exe) as client:
        sid = seed(client, 'Test project')
        menu = lambda: desks.vscode.list(device.token, home)['rows']
        wait(lambda: len(menu()) == 1)
        choice, = menu()
        assert choice['project'] == Path.cwd().name and not desks.allowed(device, sid)
        selected = desks.switch(device, lambda: desks.vscode.resolve(device.token, choice['choice']))
        assert selected['threadId'] == sid and selected['history']['vscodeProject'] == Path.cwd().name
        bridge = desks.get(sid).adapter
        print('OK: only the VS Code project was selectable')
        start = len(model.inputs)
        image = 'data:image/png;base64,'+base64.b64encode((ROOT/'public/icon.png').read_bytes()).decode()
        sent = time.monotonic()
        receipt = submit(bridge, 'image_note', image=image)
        assert bool(receipt.get('direct')) == link
        wait(lambda: len(model.inputs) > start)
        elapsed = model.arrivals[start]-sent
        print(f'Submit to model: {elapsed:.3f}s (link={link})')
        if link:
            assert elapsed < 1.0, 'unexpected wait on idle connected session'
        assert 'image_note' in model.inputs[-1] and 'data:image/png' in model.inputs[-1]
        wait(lambda: client.call('thread/read', dict(threadId=sid))['thread']['status']['type']=='idle')
        if link:
            # Keep the first turn busy. A second fast delivery must not steer it.
            n = len(model.inputs)
            model.release.clear()
            submit(bridge, 'busy_first')
            wait(lambda: len(model.inputs)>n, 4)
            submit(bridge, 'busy_second')
            assert len(model.inputs)==n+1
            model.release.set()
            wait(lambda: len(model.inputs)==n+2, 6)
            assert 'busy_first' in model.inputs[n] and 'busy_second' not in model.inputs[n]
            assert 'busy_second' in model.inputs[n+1]
            wait(lambda: client.call('thread/read',dict(threadId=sid))['thread']['status']['type']=='idle')
            print('OK: active editor respected queue order')
        q = submit(bridge, 'question', question=True)
        assert q['threadId'] != sid and q['answer'] == 'ok'
        assert len(menu()) == 1
        print('OK: image, note and isolated answer with the editor running')

    if link:
        import vscode_link
        assert not vscode_link.candidates()
    # Block the first model reply while the next two enter the durable queue.
    # The previous bug discarded the writer here before the first model call.
    start = len(model.inputs)
    model.release.clear()
    submit(bridge, 'closed_0')
    wait(lambda: len(model.inputs) > start, 8)
    submit(bridge, 'closed_1')
    submit(bridge, 'closed_2')
    assert len(model.inputs) == start+1
    model.release.set()
    wait(lambda: len(model.inputs) == start+3)
    with Editor(exe) as reopened:
        def finished():
            turns = reopened.call('thread/turns/list', dict(threadId=sid, sortDirection='desc', limit=10))['data']
            return (len(turns)==(7 if link else 5) and all(t['status']=='completed' and t.get('completedAt') for t in turns)
                    and all(str(turns).count('closed_'+str(i))==1 for i in range(3)))
        wait(finished)
        assert not reopened.call('thread/queue/list', dict(threadId=sid))['data']
    assert len(model.inputs) == start+3
    assert 'closed_' not in str(desks.get(home).adapter.history())
    print('OK: all three closed-editor submissions completed exactly once')

    local = desks.get(home).adapter
    submit(local, 'desktop_closed')
    wait(lambda: any(m['text']=='ok' for m in local.history()['messages'][2:]), 10)
    print('OK: the closed desktop conversation also received a response')
    for adapter in (local, bridge):
        with adapter.consumer_lock:
            pass


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('desktop', type=lambda value: str(Path(value).resolve(strict=True)))
    parser.add_argument('extension', nargs='?', type=lambda value: str(Path(value).resolve(strict=True)))
    parser.add_argument('--link',action='store_true')
    args = parser.parse_args()
    if args.link and not args.extension:
        parser.error('--link requires an extension executable')
    with tempfile.TemporaryDirectory(prefix='pencil-codex-',dir='/tmp') as folder:
        root = Path(folder).resolve()
        home = root/'codex'
        home.mkdir()
        project = root/'sample'
        project.mkdir()
        os.chdir(project)
        os.environ.clear()
        os.environ.update(HOME=str(root), CODEX_HOME=str(home), PENCIL_CODEX_BIN=args.desktop,
                          PATH='/usr/bin:/bin:/usr/sbin:/sbin', LANG='en_US.UTF-8', TMPDIR=str(root))
        if args.link:
            registry = root/'.vscode/extensions'
            location = 'openai.chatgpt-isolated'
            fake = registry/location/'bin/macos-aarch64'
            fake.mkdir(parents=True)
            (fake/'codex').symlink_to(args.extension)
            (registry/location/'package.json').write_bytes((Path(args.extension).parents[2]/'package.json').read_bytes())
            (registry/'extensions.json').write_text(json.dumps([{
                'identifier':{'id':'openai.chatgpt'}, 'relativeLocation':location}]))
            runner = ROOT/'.pencil-link/bin/pencil-codex'
            if not runner.is_file():
                runner = root/'fixture-editor'
                command = shlex.join([sys.executable,'-I',str(ROOT/'vscode_link.py'),'editor'])
                runner.write_text('#!/bin/sh\nexec '+command+' "$@"\n')
                runner.chmod(0o700)
            args.extension = str(runner)
        with ThreadingHTTPServer(('127.0.0.1',0), Responses) as http:
            http.arrivals = []
            http.inputs = []
            http.release = threading.Event()
            http.release.set()
            (home/'config.toml').write_text(f'''model_provider="fixture"
model="gpt-5.4"
web_search="disabled"
check_for_update_on_startup=false
sandbox_mode="read-only"
approval_policy="never"
[analytics]
enabled=false
[model_providers.fixture]
name="Local test"
base_url="http://127.0.0.1:{http.server_port}/v1"
wire_api="responses"
requires_openai_auth=false
request_max_retries=0
stream_max_retries=0
''')
            threading.Thread(target=http.serve_forever, daemon=True).start()
            try:
                if args.extension:
                    check(args.extension, http, root/'desk', args.link)
                else:
                    from desktop_smoke import check_desktop
                    check_desktop(args.desktop, http, root/'desk')
            finally:
                http.release.set()
                http.shutdown()
                os.chdir(ROOT)


if __name__ == '__main__':
    main()
