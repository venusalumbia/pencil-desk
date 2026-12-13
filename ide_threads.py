"""A small, device-scoped menu of local OpenAI VS Code conversations."""
from collections import OrderedDict
import hashlib
import os
from pathlib import Path
import secrets
import threading
import time
from uuid import UUID


def vscode_project(thread):
    # The desktop, some third-party clients and VS Code all report source=vscode.
    # Require the originator recorded on creation, not the last writer.
    if thread.get('source')!='vscode' or thread.get('originator') not in (
            'codex_vscode','VS Code','Visual Studio Code','VS Code Insiders'):
        return None
    cwd=thread.get('cwd')
    if not isinstance(cwd,str) or not Path(cwd).is_absolute():
        return None
    return Path(cwd).name or '/'


def _caption(row):
    title=row.get('name') or row.get('preview') or ''
    line=next((s.strip() for s in title.splitlines() if s.strip()), '')
    return (line[:60]+'…' if len(line)>60 else line) or '未命名对话'


class VSCodeCatalog:
    # Keep quoted identifiers and pagination cursors on the server. Reopening a
    # menu never grants a history, an attachment, or a submission destination.
    def __init__(self, rpc, home=None, excluded=frozenset):
        self.rpc=rpc
        self.excluded=excluded
        home=home or Path(os.environ.get('CODEX_HOME') or Path.home()/'.codex')
        self.sessions=(home/'sessions').resolve()
        self.tickets=OrderedDict()
        self.lock=threading.Lock()

    def _issue(self, owner, kind, value):
        ticket=secrets.token_urlsafe(24)
        with self.lock:
            self.tickets[ticket]=(owner,kind,value,time.monotonic()+600)
            if len(self.tickets)>4096:
                self.tickets.popitem(last=False)
        return ticket

    def _lookup(self, owner, kind, ticket):
        with self.lock:
            entry=self.tickets.get(ticket) if isinstance(ticket,str) else None
        if not entry or entry[:2]!=(owner,kind) or entry[3]<=time.monotonic():
            raise ValueError('对话列表已过期，请重新打开 VS Code 对话列表')
        return entry[2]

    @staticmethod
    def _query(rpc, **params):
        return rpc.call('thread/list',dict(sourceKinds=['vscode'],currentAccountOnly=True,
                        useStateDbOnly=True,archived=False,sortKey='updated_at',
                        sortDirection='desc',**params))

    def _eligible(self, item):
        if (not vscode_project(item) or item.get('ephemeral') or item.get('archived')
                or item.get('parentThreadId') or item.get('attachedToThreadId')
                or not isinstance(item.get('path'),str) or not isinstance(item.get('id'),str)):
            return False
        try:
            path=Path(item['path'])
            return (str(UUID(item['id']))==item['id'] and path.is_absolute()
                    and path.resolve().is_relative_to(self.sessions) and path.is_file())
        except (ValueError,OSError,RuntimeError):
            return False

    def list(self, owner, current, more=None):
        cursor=self._lookup(owner,'page',more) if more is not None else None
        rows=[]
        seen=set(self.excluded())
        def key(text):
            return hashlib.sha256((owner+'\0'+text).encode()).hexdigest()[:20]
        with self.rpc() as rpc:
            # The local server doesn't accept an originators filter. Read only
            # bounded pages of indexed metadata and filter on the Mac.
            for _ in range(5):
                page=self._query(rpc,cursor=cursor,limit=80)
                for item in page['data']:
                    if not self._eligible(item) or item['id'] in seen:
                        continue
                    tid=item['id']
                    seen.add(tid)
                    cwd=item['cwd']
                    rows.append(dict(project=vscode_project(item), projectKey=key(cwd),
                                     parent=Path(cwd).parent.name, title=_caption(item),
                                     updatedAt=item['updatedAt'],current=tid==current,
                                     key=key(tid),choice=self._issue(owner,'thread',(tid,cwd))))
                previous=cursor
                cursor=page.get('nextCursor')
                if not cursor or cursor==previous or len(rows)>=30:
                    if cursor==previous:
                        cursor=None
                    break
        return dict(rows=rows,more=self._issue(owner,'page',cursor) if cursor else None)

    def resolve(self, owner, choice):
        tid,cwd=self._lookup(owner,'thread',choice)
        if tid in self.excluded():
            raise ValueError('这是擘画师的独立答疑，请在原批注中查看')
        with self.rpc() as rpc:
            page=self._query(rpc,includedThreadIds=[tid],limit=1)
        for item in page['data']:
            if item.get('id')==tid and item.get('cwd')==cwd and self._eligible(item):
                return tid
        raise ValueError('这条 VS Code 对话已不可用，请刷新列表后重试')
