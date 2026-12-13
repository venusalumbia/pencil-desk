"""Read only the local conversation displayed by the Codex desktop app."""
from contextlib import closing
import json
import os
from pathlib import Path
import sqlite3
import subprocess
from uuid import UUID


def read_route(file):
    try:
        with closing(sqlite3.connect(file.resolve().as_uri()+'?mode=ro', uri=True, timeout=.15)) as c:
            rows = c.execute("SELECT value FROM settings WHERE key='desktop-last-route-v1' LIMIT 2").fetchall()
        if len(rows) != 1:
            raise ValueError
        value = json.loads(rows[0][0])
        # Sidebar navigation stores an object. Direct navigation can store a string.
        path = value.get('route') if isinstance(value, dict) else value
        if not isinstance(path, str) or not path.startswith('/local/'):
            raise ValueError
        raw = path[len('/local/'):]
        thread = str(UUID(raw))
        if raw.lower() != thread:
            raise ValueError
        return thread
    except (OSError, sqlite3.Error, TypeError, ValueError) as exc:
        raise ValueError('无法确定当前对话，请在 Mac 上打开一条已有内容的本地 Codex 对话后重试') from exc


def desktop_thread():
    try:
        running = subprocess.check_output(['/usr/bin/lsappinfo','find','bundleID=com.openai.codex'],
                                          text=True, timeout=2, stderr=subprocess.DEVNULL)
    except (OSError, subprocess.SubprocessError):
        running = ''
    if not running.strip().startswith('ASN:'):
        raise ValueError('请先在 Mac 上打开 Codex 和目标对话')
    root = Path(os.environ.get('CODEX_HOME',Path.home()/'.codex'))
    return read_route(root/'.codex-global-state.sqlite')
