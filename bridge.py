"""Pencil Desk's local client for the Codex app-server JSON-RPC protocol."""
import base64
from collections import Counter
from contextlib import contextmanager
import fcntl
import hashlib
import html
import json
import os
from pathlib import Path
import queue
import re
import shutil
import shlex
import sqlite3
import read_note
import vscode_link
from note_layout import Layout, compact
from ide_threads import vscode_project
import setup_hook
import runtime_paths
import sys
import desktop_link
import subprocess
import threading
import time
import uuid


class BridgeError(RuntimeError):
    def __init__(self, code, message, uncertain=False):
        super().__init__(message)
        self.code = code
        self.uncertain = uncertain


class _RpcError(BridgeError):
    def __init__(self, method, error):
        detail = str(error.get('message', '未知错误'))
        lower = detail.lower()
        if 'active writer' in lower:
            code = 'thread_busy'
        elif any(w in lower for w in ('unauthorized', 'authentication', 'not authenticated', 'login')):
            code = 'auth'
        elif any(w in lower for w in ('thread not found', 'no rollout found', 'unknown thread')):
            code = 'thread_not_found'
        elif error.get('code') == -32601:
            code = 'unsupported'
        else:
            code = 'rpc_rejected'
        super().__init__(code, f'Codex {method}：{detail[:500]}')


class _RPC:
    def __init__(self, listener=None, *, link=None):
        self.listener = listener
        binary = (os.environ.get('PENCIL_CODEX_BIN') or shutil.which('codex')
                  or os.environ.get('CODEX_APP_RUNTIME_CLI_PATH'))
        if not binary and not link:
            raise BridgeError('cli_missing', '找不到本机 Codex CLI，请设置 PENCIL_CODEX_BIN。')
        # Only dispatch uses a shared endpoint. History, questions and queue
        # recovery stay independent of the graphical client's lifetime.
        self.direct = self.probing = link is not None
        self.probe_deadline = time.monotonic() + 1.2
        command = [binary,'app-server','--stdio']
        if link:
            command = ([sys.executable, 'link'] if runtime_paths.frozen() else
                       [sys.executable,'-I',str(Path(vscode_link.__file__).resolve())])
            command += ['connect',str(link)]
        try:
            self.p = subprocess.Popen(
                command, stdin=subprocess.PIPE,
                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            )
        except OSError as exc:
            raise BridgeError('cli_missing', f'Codex CLI 无法启动：{exc}') from exc
        self.responses = queue.Queue()
        self.completed = queue.Queue()
        self.counter = 0
        self.write_lock = threading.Lock()
        threading.Thread(target=self._read, daemon=True).start()
        try:
            hello = self.call('initialize', {
                'clientInfo': {'name':'pencil_desk', 'title':'Pencil Desk', 'version':'1.0'},
                'capabilities': {'experimentalApi':True},
            })
            if link and not desktop_link.same_home(hello):
                raise BridgeError('wrong_home', '共享后台使用了其他 Codex 用户目录。')
            self._write({'method':'initialized', 'params':{}})
        except BaseException:
            self.close()
            raise

    def _write(self, obj):
        try:
            with self.write_lock:
                self.p.stdin.write(json.dumps(obj, ensure_ascii=False).encode() + b'\n')
                self.p.stdin.flush()
        except (OSError, ValueError) as exc:
            raise BridgeError('transport', '与本机 Codex 的连接已断开。') from exc

    def _read(self):
        try:
            for line in self.p.stdout:
                obj = json.loads(line)
                if 'id' not in obj:
                    if self.listener:
                        self.listener(obj.get('method'), obj.get('params') or {})
                    elif obj.get('method') == 'turn/completed':
                        self.completed.put(obj['params'])
                    continue
                if 'method' in obj:
                    if self.direct:
                        # A temporary second client must never answer or reject
                        # an approval on behalf of the desktop or editor.
                        continue
                    # The notebook never grants permissions or acts as a tool host.
                    self._write({'id':obj['id'],'error':{
                        'code':-32601,'message':'Pencil Desk does not handle interactive requests'}})
                else:
                    self.responses.put(obj)
        except (OSError, ValueError, BridgeError):
            pass
        finally:
            self.responses.put(None)
            self.completed.put(None)

    def wait_completed(self, target, turn_id, timeout=1800):
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            try:
                event = self.completed.get(timeout=max(0.01,end-time.monotonic()))
            except queue.Empty:
                break
            if event is None:
                raise BridgeError('transport', f'等待回答时连接断开。会话编号 {target}。',True)
            if event['threadId'] == target and event['turn']['id'] == turn_id:
                return event['turn']
        raise BridgeError('answer_timeout', f'等待回答超时。会话编号 {target}。',True)

    def call(self, method, params):
        self.counter += 1
        self._write({'id':self.counter,'method':method,'params':params})
        try:
            obj = self.responses.get(timeout=max(0,self.probe_deadline-time.monotonic()) if self.probing else 100)
        except queue.Empty as exc:
            raise BridgeError('timeout', f'本机 Codex 未及时回应 {method}。') from exc
        if not isinstance(obj,dict) or obj.get('id') != self.counter:
            raise BridgeError('transport', f'读取 Codex {method} 回执时连接断开。')
        if isinstance(obj.get('error'), dict):
            raise _RpcError(method,obj['error'])
        if 'result' not in obj:
            raise BridgeError('protocol','无法核对 Codex 回执，请检查原对话。')
        return obj['result']

    def pages(self, method, params):
        cursor = None
        while True:
            page = self.call(method,dict(params, cursor=cursor, limit=60))
            yield from page['data']
            next_cursor = page.get('nextCursor')
            if not next_cursor:
                return
            if next_cursor == cursor:
                raise BridgeError('protocol', 'Codex 返回了重复的历史分页游标。')
            cursor = next_cursor

    def close(self):
        try:
            self.p.stdin.close()
        except OSError:
            pass
        try:
            self.p.wait(timeout=.3 if self.direct else 2)
        except subprocess.TimeoutExpired:
            self.p.terminate()
            try:
                self.p.wait(timeout=2)
            except subprocess.TimeoutExpired:
                self.p.kill()
                self.p.wait()
        self.p.stdout.close()

    def __enter__(self):
        return self

    def __exit__(self, *args):
        self.close()


@contextmanager
def submission_channel(thread_id, accelerators):
    """Find the current owner before dispatch. Never retransmit after yield."""
    deadline = time.monotonic()+1.5
    paths = []
    for name, link in [('desktop',desktop_link), ('vscode',vscode_link)]:
        if name in accelerators and link.compatibility()['allowed']:
            paths.extend(link.candidates())
    for path in paths:
        if time.monotonic()>=deadline:
            break
        try:
            rpc = _RPC(link=path)
        except (BridgeError,OSError,ValueError):
            continue
        try:
            try:
                owns = desktop_link.loaded(rpc, thread_id)
                if owns:
                    # Read-only queue preflight before the journal's dispatch boundary.
                    page = rpc.call('thread/queue/list', {'threadId':thread_id, 'limit':1})
                    owns = isinstance(page['data'],list)
            except (BridgeError,KeyError,TypeError):
                continue
            if owns:
                rpc.probing = False
                yield rpc
                return
        finally:
            rpc.close()
    with _RPC() as ordinary:
        yield ordinary


def _turns(rpc, thread, **params):
    if thread.get('historyMode') == 'legacy':
        data = rpc.call('thread/read', {'threadId':thread['id'], 'includeTurns':True})
        turns = data['thread']['turns']
        yield from (reversed(turns) if params.get('sortDirection') == 'desc' else turns)
        return
    yield from rpc.pages('thread/turns/list', {
        'threadId':thread['id'], 'itemsView':'summary', 'sortDirection':'asc', **params,
    })


def _data_url(path):
    try:
        f = Path(path)
        if not f.is_file():
            return None
        with f.open('rb') as fp:
            sig = fp.read(16)
            if sig.startswith(b'\xff\xd8\xff'):
                mime = 'jpeg'
            elif sig.startswith(b'\x89PNG\r\n\x1a\n'):
                mime = 'png'
            elif sig.startswith((b'GIF87a',b'GIF89a')):
                mime = 'gif'
            elif sig[:4] == b'RIFF' and sig[8:12] == b'WEBP':
                mime = 'webp'
            else:
                return None
            fp.seek(0)
            return f'data:image/{mime};base64,' + base64.b64encode(fp.read()).decode()
    except (OSError, ValueError):
        return None


def _rollout_images(path, wanted):
    """Recover the model's embedded copy only for an exact requested attachment."""
    found = {}
    try:
        with path.open('rb') as fp:
            for line in fp:
                if b'"input_image"' not in line or b'"image_url"' not in line:
                    continue
                try:
                    entry = json.loads(line)
                except ValueError:
                    continue
                payload = entry.get('payload', {})
                if entry.get('type') != 'response_item' or payload.get('role') != 'user':
                    continue
                source = None
                for part in payload.get('content', []):
                    if part.get('type') == 'input_text':
                        tag = re.fullmatch(r'<image\s+[^>]*\bpath="([^"]+)"[^>]*>', part.get('text','').strip())
                        source = html.unescape(tag[1]) if tag else None
                    elif part.get('type') == 'input_image' and source in wanted:
                        url = part.get('image_url', '')
                        if isinstance(url,str) and url.startswith('data:image/'):
                            found[source] = url
                        source = None
                if found.keys() >= wanted:
                    break
    except OSError:
        pass
    return found


def _recover(rpc, thread, paths):
    home = Path(os.environ.get('CODEX_HOME', Path.home()/'.codex'))
    roots = (home/'sessions', home/'archived_sessions')
    found, visited = {}, set()
    while paths - found.keys() and thread['id'] not in visited:
        tid = str(uuid.UUID(thread['id']))
        visited.add(tid)
        # A resumed thread can point to a later rollout segment. Its first
        # segment can still contain the original encoded input from the model.
        candidates = [Path(thread['path'])] if thread.get('path') else []
        for root in roots:
            candidates.extend(root.glob(f'**/rollout-*-{tid}.jsonl'))
        for path in dict.fromkeys(candidates):
            found.update(_rollout_images(path, paths-found.keys()))
            if found.keys() >= paths:
                return found
        parent = thread.get('forkedFromId')
        if not parent:
            break
        try:
            thread = rpc.call('thread/read',{'threadId':parent})['thread']
        except _RpcError:
            break
    return found


def _text_input(value):
    return {'type':'text','text':value,'text_elements':[]}


def _image_inputs(images):
    for url in images:
        if not isinstance(url,str) or not re.match(r'^data:image/(?:png|jpeg|webp);base64,',url):
            raise BridgeError('invalid_image', '附图格式无效，请使用 PNG、JPEG 或 WebP。')
        try:
            base64.b64decode(url.partition(',')[2],validate=True)
        except ValueError as exc:
            raise BridgeError('invalid_image', '附图数据不完整。') from exc
        yield {'type':'image','url':url}


def _build_legacy_input(notes, question):
    # Older journals fingerprinted the full RPC input. Keep its exact format for
    # verifying their receipts and recognizing submissions already in flight.
    intro = ('请回答下面的问题，结合原会话、圈选内容及附图。'
             if question else f'我在会话中留下了 {len(notes)} 条批注，请结合各自的原文和附图处理。')
    result = [_text_input(intro)]
    for index, note in enumerate(notes,1):
        fields = [f'批注 {note.get("index") or index}（编号 {note["id"]}）']
        for key, label in [('messageId','原消息'),('quote','圈选原文'),('context','上下文'),('text','我的批注')]:
            if note.get(key):
                fields.append(f'{label}：{note[key]}')
        if note.get('spans'):
            fields.append('圈选位置（渲染后原消息内的 UTF-16 偏移，起点包含、终点不含）：'
                          +json.dumps(note['spans'],ensure_ascii=False,separators=(',',':')))
        images = note.get('images',[])
        if images:
            fields.append(f'紧接本条的 {len(images)} 张附图为圈选或手绘内容。')
        result.append(_text_input('\n'.join(fields)))
        result.extend(_image_inputs(images))
    return result


def _short_quote(quote):
    if len(quote) > 320:
        return quote[:239].rstrip() + '…' + quote[-80:].lstrip()
    return quote


def _note_context(note, quote, duplicate):
    context = note.get('context','')
    if context.strip() in ('', '""', '{}', quote):
        return ''
    if note.get('contextNeeded') is not True:
        if quote in ('图片选区','手绘选区') and note.get('images'):
            return ''
        cjk = len(re.findall(r'[\u3400-\u9fff]',quote))
        alnum = sum(char.isalnum() for char in quote)
        repeated = bool(quote) and context.count(quote) > 1
        if not (duplicate or repeated or (cjk < 5 and alnum < 12)):
            return ''

    # Legacy browsers copied up to 450 UTF-16 units before the first span.
    # When they found several occurrences, center the excerpt on that span.
    spans = note.get('spans')
    first = spans[0] if isinstance(spans,list) and spans and isinstance(spans[0],dict) else {}
    needle = quote if quote and quote in context else first.get('text')
    offset = 0
    if isinstance(needle,str) and needle:
        offset = max(0,context.find(needle))
        start = first.get('start')
        if len(context) > 160 and type(start) is int and start >= 0:
            before = context[:450].encode('utf-16-le',errors='surrogatepass')
            center = len(before[:2 * min(start,450)].decode('utf-16-le',errors='ignore'))
            left = context.rfind(needle,0,center+len(needle))
            right = context.find(needle,center)
            offset = min((i for i in (offset,left,right) if i >= 0),key=lambda i:abs(i-center))

    left = max(0,offset-68)
    right = left+158
    return ('…' if left else '') + context[left:right].strip() + ('…' if right < len(context) else '')


def _plain(value):
    # Compare a rendered fragment with Markdown, without treating rendered
    # character offsets as offsets into the source.
    value = re.sub(r'!?\[([^\]]*)\]\([^)]*\)', r'\1', value)
    return re.sub(r'[\s*_~`|]+', '', html.unescape(value))


def _locate(note, source):
    hint = note.get('locator')
    if not isinstance(hint, dict) or not source:
        return ''
    kind = hint.get('kind')
    if kind not in ('item','section','text'):
        return ''
    sample = _plain(hint.get('sample',''))
    heading = _plain(hint.get('heading',''))
    if not sample:
        return ''
    index, message = source
    matches = []
    current = ''
    fence = None
    for number, line in enumerate(message['text'].splitlines(), 1):
        delimiter = re.match(r'^\s*(`{3,}|~{3,})', line)
        if delimiter:
            mark = delimiter[1]
            if not fence:
                fence = mark
            elif mark.startswith(fence):
                fence = None
            continue
        if fence and kind != 'text':
            continue
        title = not fence and re.match(r'^\s{0,3}#{1,6}\s+(.+)',line)
        if title:
            if kind != 'section':
                current = _plain(title[1])
        normalized = _plain(line)
        if (not heading or current.startswith(heading)) and sample in normalized:
            if kind == 'text' and normalized.count(_plain(note.get('quote',''))) > 1:
                return ''  # A line number cannot disambiguate two words on the same line.
            if kind != 'section' or title:
                matches.append(number)
        if title:
            current = _plain(title[1])
    if len(matches) != 1:
        return ''
    role = '助手' if message['role'] == 'assistant' else '用户'
    return f'对话第{index}条（{role}）第{matches[0]}行'


def _reference(note, source):
    hint = note.get('locator')
    if not isinstance(hint, dict):
        return ''
    location = _locate(note,source)
    heading = hint.get('heading','')
    parts = [location] if location else []
    if heading and (not location or hint.get('kind') == 'item'):
        parts.append(heading[:48])
    if hint.get('kind') == 'item':
        parts.append('整项 ' + hint.get('label',''))
    elif hint.get('kind') == 'section':
        parts.append('整节')
    elif not location:
        return ''
    return ' · '.join(parts)


def _build_input(notes, question, *, summary='', round=None, messages=(), indexed=None, reader=''):
    sources = {m['id']:(i,m) for i,m in enumerate(messages,1)}
    if question:
        intro = '请回答以下问题。'
    else:
        intro = f'第 {round} 轮批注' if round is not None else '批注'
        if indexed and round is not None:
            intro = f'第{round}轮批注'
        if summary:
            intro = f'总说明：{summary}\n\n{intro}'
    result = [_text_input(intro)]
    groups = {}
    quotes = Counter(n.get('quote','').strip() for n in notes)
    for index, note in enumerate(notes,1):
        source = note.get('messageId') or index
        groups.setdefault(source,[]).append((index,note))

    for group in groups.values():
        if len(group) > 1 and not indexed:
            result.append(_text_input('\n同一原消息的批注'))
        for index, note in group:
            label = note.get('index')
            if type(label) is not int or label < 1 or label > 999999:
                label = index
            fields = [] if question else [f'批注 {label}']
            quote = note.get('quote','').strip()
            if note.get('freeInk') is True and note.get('text','').strip():
                # The reviewed captions already pair each mark with its
                # excerpt. Keep the read command without repeating previews.
                fields = []
                context = ''
            elif indexed and label in indexed:
                scope = '多处' if note.get('targets') else {'item':'整项','section':'整节','lines':'多行'}.get((note.get('locator') or {}).get('kind'),'')
                prefix = '' if question else f'{label} '
                excerpt = indexed[label]
                limit = 380 if question else 72
                if len(excerpt) > limit:
                    excerpt = excerpt[:limit-1]+'…'
                fields = [f'{prefix}{scope}「{excerpt}」']
                context = ''
            elif note.get('targets'):
                ordered = sorted(note['targets'],key=lambda p:sources.get(
                    p.get('messageId'),(len(sources)+1,None))[0])
                quotes_for_group = (p.get('quote','').strip() for p in ordered)
                preview = ' / '.join(filter(None,quotes_for_group))
                if preview:
                    fields.append('多处原文：「'+_short_quote(preview)+'」')
                context = ''
            else:
                ref = '' if 'sourceRef' in note else _reference(note, sources.get(note.get('messageId')))
                if quote:
                    fields.append(f'{ref or "原文"}：「{_short_quote(quote)}」')
                context = '' if ref else _note_context(note,quote,quotes[quote] > 1)
            if context:
                fields.append(f'附近原文：{context}')
            if note.get('text','').strip():
                fields.append(note['text'].strip())
            images = note.get('images',[])
            if images:
                fields.append(f'附图 {len(images)} 张')
            result.append(_text_input(('\n' if indexed else '\n\n') + '\n'.join(fields)))
            result.extend(_image_inputs(images))
    if reader:
        hint = '（可加批注号，-p 段落，-s 章节）' if len(notes) > 1 else '（-p 段落，-s 章节）'
        result.append(_text_input('\n按需读原文'+hint+' '+reader))
    return result


def _input_digest(value):
    return hashlib.sha256(json.dumps(value,sort_keys=True).encode()).hexdigest()


def _answer(turn):
    if turn['status'] != 'completed':
        detail = (turn.get('error') or {}).get('message') or turn['status']
        raise BridgeError('turn_failed', f'侧聊未完成：{detail}')
    messages = [i for i in turn['items'] if i['type']=='agentMessage' and i.get('text')]
    final = [i['text'] for i in messages if i.get('phase') == 'final_answer']
    if not final:
        final = [i['text'] for i in messages if not i.get('phase')]
    if not final:
        raise BridgeError('empty_answer', '侧聊已结束，Codex 没有返回最终答复。')
    return '\n\n'.join(final)


class RolloutTail:
    """Use only complete new records as wakeups. thread/read remains authoritative."""
    def __init__(self, path):
        self.path = Path(path)
        stat = self.path.stat()
        self.inode, self.offset = stat.st_ino, stat.st_size

    def changed(self):
        with self.path.open('rb') as stream:
            stat = os.fstat(stream.fileno())
            if stat.st_ino != self.inode or stat.st_size < self.offset:
                self.inode, self.offset = stat.st_ino, stat.st_size
                return True
            if stat.st_size == self.offset:
                return False
            stream.seek(self.offset)
            visible = False
            while stream.tell() < stat.st_size:
                line = stream.readline()
                if not line.endswith(b'\n'):
                    break
                self.offset = stream.tell()
                try:
                    record = json.loads(line)
                except (ValueError,UnicodeError):
                    continue
                payload = record.get('payload') or {}
                if not isinstance(payload, dict):
                    continue
                kind = payload.get('type')
                if record.get('type') == 'response_item' and kind == 'message':
                    role = payload.get('role')
                    if role == 'user' or (role == 'assistant' and payload.get('phase') != 'commentary'):
                        visible = True
                if record.get('type') == 'event_msg' and kind in (
                    'user_message','task_complete','turn_aborted','thread_rolled_back'):
                    visible = True
            return visible


def _visible_event(method, params, thread_id):
    if params.get('threadId') != thread_id:
        return False
    if method in ('turn/started','turn/completed','thread/name/updated','thread/reverted'):
        return True
    if method not in ('item/started','item/completed'):
        return False
    item = params.get('item') or {}
    return item.get('type') == 'userMessage' or (
        method == 'item/completed' and item.get('type') == 'agentMessage' and item.get('phase') != 'commentary')


class Bridge:
    def __init__(self, thread_id, data_dir):
        self.thread_id = str(uuid.UUID(thread_id))
        self.state_dir = Path(data_dir) / 'codex-receipts'
        self.state_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.consumer_lock = threading.Lock()
        self.on_question = None
        self.sources = ()
        self.cwd = None

    def watch(self, changed, stop):
        """Subscribe without acquiring a second writer on the desktop's thread."""
        while not stop.is_set():
            wake, visible = threading.Event(), threading.Event()

            def receive(method, params):
                if _visible_event(method, params, self.thread_id):
                    visible.set()
                    wake.set()
                elif method == 'fs/changed' and params.get('watchId') == 'desk':
                    wake.set()

            try:
                with _RPC(receive) as rpc:
                    meta = rpc.call('thread/read', {'threadId':self.thread_id})['thread']
                    tail = RolloutTail(meta['path']) if meta.get('path') else None
                    subscribed = False
                    if tail:
                        try:
                            rpc.call('fs/watch', {'watchId':'desk','path':str(tail.path)})
                            subscribed = True
                        except BridgeError:
                            pass
                    changed()
                    while not stop.is_set() and rpc.p.poll() is None:
                        # A cheap local stat covers missed file events, including
                        # older servers with no fs/watch. Never poll the full log.
                        if wake.wait(2 if subscribed else 0.6):
                            if stop.wait(0.09):
                                return
                            wake.clear()
                        dirty = visible.is_set()
                        visible.clear()
                        if tail and tail.changed():
                            dirty = True
                        if dirty:
                            changed()
            except (BridgeError, OSError, ValueError, KeyError):
                pass
            stop.wait(5)

    def check_collab(self):
        with _RPC() as rpc:
            cwd = self.cwd or rpc.call('thread/read',{'threadId':self.thread_id})['thread'].get('cwd')
            return setup_hook.check(rpc, cwd or Path.cwd())

    def handoff_cursor(self):
        """A second app-server can report notLoaded while Desktop is still working."""
        with _RPC() as rpc:
            target = {'threadId':self.thread_id}
            thread = rpc.call('thread/read',target)['thread']
            if thread['status']['type'] not in ('idle','notLoaded') or not thread.get('path'):
                raise ValueError('Mac 正在处理消息或暂时无法确认状态，请稍后再交接')
            path = Path(thread['path']).resolve()
            stat = path.stat()
            last = next(_turns(rpc,thread,sortDirection='desc',limit=1),None)
            if (not last or last.get('status') not in ('completed','failed','interrupted')
                    or not last.get('completedAt')):
                raise ValueError('Mac 的上一轮尚未确认结束，可以继续标画，稍后再交接')
            if rpc.call('thread/queue/list',dict(target,limit=1))['data']:
                raise ValueError('Mac 还有消息在排队，请等队列清空再交接')
            return dict(path=str(path), inode=stat.st_ino, offset=stat.st_size, last=last['id'])

    def history(self):
        with _RPC() as rpc:
            thread = rpc.call('thread/read',{'threadId':self.thread_id})['thread']
            messages, pending, turns = [], [], {}
            self.cwd = thread.get('cwd')
            for turn in _turns(rpc,thread):
                for item in turn['items']:
                    if item.get('id'):
                        turns[item['id']] = turn.get('id')
                    if item['type'] == 'agentMessage' and item.get('phase') != 'commentary':
                        if item.get('text'):
                            messages.append({'id':item['id'],'role':'assistant','text':item['text']})
                        continue
                    if item['type'] != 'userMessage':
                        continue
                    texts, images, unavailable = [], [], []
                    for part in item['content']:
                        kind = part['type']
                        if kind == 'text':
                            texts.append(part['text'])
                        elif kind == 'localImage':
                            url = _data_url(part['path'])
                            if not url:
                                pending.append((images,len(images),part['path'],unavailable))
                            images.append(url)
                        elif kind == 'image':
                            if part.get('url'):
                                images.append(part['url'])
                            else:
                                unavailable.append('此云端图片只有文件编号。')
                    msg = {'id':item['id'],'role':'user','text':'\n'.join(texts),'images':images}
                    if item.get('clientId'):
                        msg['clientId'] = item['clientId']
                    msg['imagesUnavailable'] = unavailable
                    messages.append(msg)
            if pending:
                recovered = _recover(rpc,thread,{x[2] for x in pending})
                for imgs, index, path, unavailable in pending:
                    imgs[index] = recovered.get(path)
                    if not imgs[index]:
                        unavailable.append(f'无法读取历史图片：{Path(path).name}')
            for m in messages:
                if m.get('role') == 'user':
                    m['images'] = [url for url in m['images'] if url]
            title = thread.get('name') or thread.get('preview','')[:80] or 'Codex 会话'
            for m in messages:
                m['sourceVersion'] = read_note.version(m['text'])
            self.sources = tuple({'id':m['id'],'role':m['role'],'text':m['text'],
                                  'turnId':turns.get(m['id'])} for m in messages)
            history={'title':title,'messages':messages}
            project=vscode_project(thread)
            if project:
                history['vscodeProject']=project
            return history

    @contextmanager
    def _journal(self, job_id):
        key = hashlib.sha256(f'{self.thread_id}/{job_id}'.encode()).hexdigest()
        path = self.state_dir / f'{key}.json'
        with (self.state_dir / f'{key}.lock').open('a') as lock:
            fcntl.flock(lock,fcntl.LOCK_EX)
            state = json.loads(path.read_text()) if path.exists() else {}
            def save():
                tmp = path.with_suffix('.tmp')
                with tmp.open('w') as fp:
                    json.dump(state,fp,ensure_ascii=False)
                    fp.flush()
                    os.fsync(fp.fileno())
                os.replace(tmp,path)
            yield state, save

    def prepare(self, job_id, notes, question, *, summary='', round=None):
        messages = self.sources
        sources = {m['id']:m for m in messages}
        entries, indexed, reader = {}, {}, ''
        numbers = {m['id']:i for i,m in enumerate(messages,1)}
        layouts, normalized = {}, {}
        # Nearby answers can reuse the same wording. Do not repeatedly scan
        # an entire long session or count the user's own example as a duplicate.
        recent = messages[-6:]

        def occurrences(m, phrase):
            # Ignore Markdown decorators when comparing the visible wording.
            if m['id'] not in normalized:
                normalized[m['id']] = _plain(m['text'])
            return normalized[m['id']].count(phrase) if phrase else 0

        def preview(m,ref,quote,part,*,separate=False):
            if question or part.get('intent'):
                return quote
            mid = m['id']
            if mid not in layouts:
                layouts[mid] = Layout(m['text'])
            old = numbers[mid] <= len(messages)-len(recent)
            phrase = _plain(quote)
            duplicate = occurrences(m,phrase)>1
            cross = not old and any(other['id']!=mid and other['role']==m['role']
                                    and occurrences(other,phrase) for other in recent)
            return layouts[mid].preview(ref,quote,part.get('locator') or {},
                                        numbers[mid],old,duplicate,cross,separate=separate)
        labels = [n.get('index', i) for i,n in enumerate(notes,1)]
        if all(type(k) is int and 1 <= k <= 999999 for k in labels) and len(set(labels)) == len(labels):
            for label,n in zip(labels,notes):
                parts = n.get('targets') or [n]
                by_message = {}
                for part in parts:
                    quote = part.get('quote','').strip()
                    if not quote:
                        continue
                    mid = part.get('messageId')
                    m = sources.get(mid)
                    ref = part.get('sourceRef')
                    kind = (part.get('locator') or {}).get('kind','text')
                    try:
                        if not m or not ref:
                            raise ValueError
                        excerpt = read_note.extract(m['text'],ref,separator='')
                        if kind == 'text':
                            if ''.join(excerpt.split()) != ''.join(quote.split()):
                                raise ValueError
                        elif not _plain(quote) or _plain(quote) not in _plain(excerpt):
                            raise ValueError
                    except ValueError:
                        ref = None  # Keep the visible quote; never infer a new index.
                    by_message.setdefault(mid,[]).append((part,quote,ref,kind))

                refs, captions = [], []
                for mid in sorted(by_message,key=lambda k:numbers.get(k,len(messages)+1)):
                    m = sources.get(mid)
                    rows = by_message[mid]
                    # Mixed/stale ranges are incomparable. Preserve the client's
                    # rendered order in that case, but still index exact spans.
                    exact = all(row[2] for row in rows)
                    if exact:
                        rows.sort(key=lambda row:row[2]['ranges'][0][0])
                    ranges = read_note.merged_ranges(
                        span for _,_,ref,_ in rows if ref for span in ref['ranges'])
                    version = next((row[2]['version'] for row in rows if row[2]),None)
                    for i in range(0,len(ranges),128):
                        ref = dict(version=version,ranges=ranges[i:i+128])
                        refs.append((m,ref))
                        if question and exact:
                            text = read_note.extract(m['text'],ref)
                            captions.append((mid,'question',read_note.distinguish(m['text'],ref['ranges'],text)))
                    if question and exact:
                        continue

                    # Old clients also submit the raw stroke sequence. Rebuild
                    # literal runs from validated source spans, never from text
                    # equality, which would conflate repeated words.
                    pending = []
                    def flush():
                        if not pending:
                            return
                        for run in read_note.reading_runs(m['text'],pending):
                            ref = dict(version=version,ranges=run)
                            text = read_note.extract(m['text'],ref)
                            captions.append((mid,'text',preview(m,ref,text,{},separate=True)))
                        pending.clear()

                    seen = set()
                    for part,quote,ref,kind in rows:
                        if ref and kind=='text' and len(parts)>1 and not n.get('freeInk'):
                            pending.extend(ref['ranges'])
                            continue
                        flush()
                        if ref:
                            key = (kind,tuple(map(tuple,ref['ranges'])))
                            if key in seen:
                                continue
                            seen.add(key)
                            quote = (read_note.extract(m['text'],ref) if question
                                     else preview(m,ref,quote,part))
                        captions.append((mid,kind,quote))
                    flush()
                if not refs:
                    continue
                entries[label] = refs
                # Preserve the existing preview budget; a gap in a single
                # message is different from a change of item, scope or reply.
                size = max(8,(72-3*(len(captions)-1))//len(captions))
                pieces = []
                for i,(mid,kind,text) in enumerate(captions):
                    if i:
                        same = captions[i-1][:2] == (mid,'text') and kind=='text'
                        pieces.append(' … ' if same else ' / ')
                    pieces.append(text if question else compact(text,size))
                indexed[label] = ''.join(pieces)
        if entries and not question:
            script = Path(read_note.__file__).resolve()
            if self.cwd and script.is_relative_to(self.cwd):
                script = script.relative_to(self.cwd)
            try:
                key = read_note.save(self.state_dir.parent/'references.sqlite3',self.thread_id,job_id,entries)
                if runtime_paths.frozen():
                    reader = shlex.join([runtime_paths.public_executable(), 'read', str(key)])
                else:
                    reader = f'python3 {shlex.quote(str(script))} {key}'
            except (ValueError,sqlite3.Error,OSError):
                indexed.clear()  # Deliver the original quotation if storage is unavailable.
        return _build_input(notes,question,summary=summary,round=round,messages=messages,
                            indexed=indexed,reader=reader)

    def submit(self, job_id, notes, question=False, *, summary='', round=None, accelerators=()):
        client_id = str(uuid.uuid5(uuid.NAMESPACE_URL,f'pencil-desk:{self.thread_id}:{job_id}'))
        with self._journal(job_id) as (state,save):
            digest = _input_digest({'notes':notes,'summary':summary,'round':round})
            if state:
                expected = digest if state.get('input_version') == 2 else _input_digest(
                    _build_legacy_input(notes,question))
                if state['digest'] != expected or state['question'] != question:
                    raise BridgeError('id_conflict', '同一提交编号已用于其他批注。')
            if state.get('result'):
                return state['result']
            if state.get('dispatching') and not state.get('turn'):
                raise BridgeError('delivery_unknown','前次投递回执缺失，请在 Codex 中核对。',True)
            new_turn = not state.get('turn')
            if new_turn:
                if not self.sources and any(n.get('locator') or n.get('sourceRef') or n.get('targets') for n in notes):
                    try:
                        self.history()
                    except BridgeError:
                        pass  # Retain the saved quotation when history is unavailable.
                content = self.prepare(job_id,notes,question,summary=summary,round=round)
                state.update(digest=digest,question=question,input_version=2)
            with (_RPC() if question else submission_channel(self.thread_id, accelerators)) as rpc:
                if question and not state.get('target'):
                    source = rpc.call('thread/read',{'threadId':self.thread_id})['thread']
                    child = self._fork(rpc,source)
                    state.update(target=child['id'],mode=(
                        'side_chat' if child.get('attachedToThreadId') == self.thread_id else 'fork'))
                    save()
                target = state.get('target',self.thread_id)
                if new_turn:
                    state['dispatching'] = True
                    save()
                    method = 'turn/start' if question else 'thread/queue/add'
                    params = {'threadId':target,'input':content,'clientUserMessageId':client_id}
                    if question:
                        params.update(environments=[],sandboxPolicy={'type':'readOnly','networkAccess':False},
                                      approvalPolicy='never')
                    try:
                        receipt = rpc.call(method,params)
                        kind = 'turn' if question else 'queuedSubmission'
                        item = receipt.get(kind) if isinstance(receipt,dict) else None
                        if not isinstance(item,dict) or not isinstance(item.get('id'),str) or not item['id']:
                            raise BridgeError('protocol','未取得有效回执，请在原对话核对，勿重复发送。')
                    except _RpcError:
                        state.pop('dispatching',None)
                        save()
                        raise
                    except BridgeError as exc:
                        exc.uncertain = True
                        raise
                    if not question:
                        result = {'status':'queued','mode':'main','threadId':target,
                                  'queueId':receipt['queuedSubmission']['id'],'clientId':client_id}
                        if getattr(rpc,'direct',False) is True:
                            result['direct'] = True
                        elif accelerators:
                            result['fallback'] = True
                        state['result'] = result
                        save()
                        threading.Thread(target=self._keep_consumer,args=(result,),daemon=True).start()
                        return result
                    state['turn'] = receipt['turn']['id']
                    save()
                if new_turn:
                    # A persisted active turn can temporarily project as interrupted.
                    # Only its owning server knows when the live turn actually ends.
                    completed = rpc.wait_completed(target,state['turn'])
                    if completed['status'] != 'completed':
                        _answer(completed)
                turn = self._wait_question(rpc,target,state['turn'])
                result = {'status':'answered','mode':state['mode'],'threadId':target,
                          'turnId':turn['id'],'answer':_answer(turn)}
                state['result'] = result
                save()
                return result

    def _fork(self,rpc,source):
        read_only = ('这是独立的只读答疑。请仅根据继承的会话与用户提供的批注、附件回答。'
                     '不要执行命令、调用工具、编辑文件或向源会话发消息。')
        params = {'threadId':self.thread_id,'excludeTurns':True,'sandbox':'read-only',
                  'approvalPolicy':'never','developerInstructions':read_only}
        if source.get('historyMode') == 'paginated':
            params['attachToSource'] = True
        try:
            child = rpc.call('thread/fork',params)['thread']
        except _RpcError as exc:
            msg = str(exc).lower()
            attachment_unavailable = exc.code == 'thread_busy' or (
                'attach' in msg and any(term in msg for term in ('unknown','unsupported','not supported','requires')))
            if not params.get('attachToSource') or not attachment_unavailable:
                raise
            params.pop('attachToSource')
            child = rpc.call('thread/fork',params)['thread']
        if child['id'] == self.thread_id or child.get('forkedFromId') != self.thread_id:
            raise BridgeError('fork_mismatch','Codex 返回的分支与源会话不匹配，未向该分支提问。')
        if self.on_question:
            self.on_question(child['id'])
        return child

    @staticmethod
    def _wait_question(rpc,target,turn_id):
        end = time.monotonic() + 1800
        thread = rpc.call('thread/read',{'threadId':target})['thread']
        while time.monotonic() < end:
            turn = next((t for t in _turns(rpc,thread,sortDirection='desc') if t['id']==turn_id),None)
            if turn and turn['status'] != 'inProgress':
                return turn
            time.sleep(0.8)
        raise BridgeError('answer_timeout',f'侧聊仍未返回答复。会话编号 {target}。',True)

    def _keep_consumer(self, accepted=None):
        """Own an abandoned queue only while it still has a submission."""
        target = {'threadId': self.thread_id}
        try:
            with self.consumer_lock, _RPC() as rpc:
                def pending():
                    # Keep only identifiers. A long queue can include images
                    # and our batch need not be on the first page.
                    result, cursor = {}, None
                    while True:
                        page = rpc.call('thread/queue/list', dict(target, limit=20, cursor=cursor))
                        result.update((q['id'], q.get('clientUserMessageId')) for q in page['data'])
                        if not page.get('nextCursor') or page['nextCursor'] == cursor:
                            return result
                        cursor = page['nextCursor']

                retry = 0.5
                while True:
                    before = pending()
                    if not before or (accepted and accepted['queueId'] not in before):
                        return  # The editor already took or removed this submission.
                    try:
                        rpc.call('thread/resume', dict(target, excludeTurns=True))
                        break
                    except _RpcError as exc:
                        if exc.code != 'thread_busy':
                            raise
                        # The active client can close with our input pending.
                        # Do not steer or restart its current turn.
                        time.sleep(retry)
                        retry = min(retry*2, 5)

                if accepted:
                    before[accepted['queueId']] = accepted['clientId']
                self._drain(rpc, before, pending)
        except BridgeError:
            # A durable receipt already exists. Never enqueue the same input again.
            return

    def _drain(self, rpc, before, pending):
        """A queue can empty *inside* resume, before the turn reports active.
        Closing stdio in that gap interrupts the answer. Track the actual user
        message through completion, even across automatic claims of later jobs.
        """
        target = {'threadId': self.thread_id}
        waiting = {}
        absent_since = None
        errors = 0
        while True:
            waiting.update((key, client) for key, client in before.items() if client)
            try:
                queued = pending()
                source = rpc.call('thread/read', target)['thread']
                idle = source['status']['type'] == 'idle'
                claimed = waiting.keys() - queued.keys()
                if idle and claimed:
                    finished = self._finished_inputs(rpc, source, len(claimed))
                    for key in list(claimed):
                        if waiting[key] in finished:
                            del waiting[key]
                            claimed.remove(key)
                errors = 0
            except _RpcError:
                # A temporary read error must not close the writer mid-turn.
                errors += 1
                if errors > 5:
                    raise
                time.sleep(0.3 * errors)
                continue

            if not idle or not claimed:
                absent_since = None
            elif absent_since is None:
                absent_since = time.monotonic()
            elif time.monotonic() - absent_since >= 15:
                # The editor can also delete an unclaimed entry. Only give up
                # after continuous idle with no matching completion.
                for key in claimed:
                    del waiting[key]
                claimed.clear()
                absent_since = None

            if idle and not claimed:
                if not queued:
                    return
                head = next(iter(queued))
                if head == next(iter(before), None):
                    # Older servers may require starting the oldest entry.
                    # Never start the next entry if auto-drain won the race.
                    try:
                        result = rpc.call('thread/queue/start', dict(target, queuedSubmissionId=head))
                    except _RpcError:
                        if head == next(iter(pending()), None):
                            raise
                    else:
                        rpc.wait_completed(self.thread_id, result['turn']['id'], timeout=86400)
                        waiting.pop(head, None)
                        del queued[head]
            before = queued
            time.sleep(0.15 if idle else 0.8)

    def _finished_inputs(self, rpc, source, count):
        target = {'threadId': self.thread_id}
        if source.get('historyMode') == 'legacy':
            recent = rpc.call('thread/read', dict(target, includeTurns=True))['thread']['turns']
        else:
            recent = rpc.call('thread/turns/list', dict(target, sortDirection='desc',
                              itemsView='summary', limit=min(40, count+2)))['data']
        # An interrupted projection with no completedAt is normal during startup.
        return {item.get('clientId') for turn in recent
                if turn.get('completedAt') is not None and turn['status'] != 'inProgress'
                for item in turn['items'] if item['type'] == 'userMessage'}
