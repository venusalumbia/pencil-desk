"""An idle marker is a cache. Absence means the submit hook must ask SQLite."""
from contextlib import closing, contextmanager
import fcntl
import os
from pathlib import Path
import sqlite3
import threading
import time
from uuid import UUID

from pencil_hook import TTL, finish

IDLE = 'handoff-idle-v1'

# Embedded in the reviewed command. Only shell builtins on the fast path. Never
# read stdin here: exec must inherit the original UserPromptSubmit JSON intact.
SHELL_GATE = (
    f'pd_idle="$HOME/Library/Application Support/PencilDesk/{IDLE}"; '
    'if [ ! -L "$pd_idle" ] && [ ! -s "$pd_idle" ] && [ -f "$pd_idle" ]; '
    'then exit 0; fi; exec '
)


class HandoffGate:
    def __init__(self, root):
        self.root = Path(root).resolve()
        self.marker = self.root/IDLE
        self.waiting = set()
        self.timer = None
        self.lock = threading.Lock()

    @contextmanager
    def _locked(self):
        # Serialize writers across all conversation DBs, even across processes.
        # The submit hook itself never needs this lock.
        with self.lock, (self.root/'.handoff.lock').open('a') as fd:
            fcntl.flock(fd, fcntl.LOCK_EX)
            yield

    def _clear(self):
        try:
            self.marker.unlink()
        except FileNotFoundError:
            return
        # Persist removal before committing a ready row to a different file.
        fd = os.open(self.root, os.O_RDONLY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)

    @contextmanager
    def publishing(self, path):
        """Always outside the SQLite context, including its commit/rollback."""
        with self._locked():
            try:
                self._clear()
            except OSError as exc:
                raise ValueError('无法关闭快速跳过，请检查 Mac 存储权限，草稿已保留') from exc
            try:
                yield
            finally:
                # A rollback/crash can only leave the slower Python check on.
                self.waiting.add(path.resolve())
                self._schedule()

    def _databases(self):
        # Include conversations not loaded into the current web process.
        # scandir propagates errors rather than silently returning a partial glob.
        with os.scandir(self.root) as entries:
            for entry in entries:
                try:
                    if str(UUID(entry.name)) != entry.name:
                        continue
                except ValueError:
                    continue
                if entry.is_symlink():
                    raise OSError('unexpected session link')
                path = Path(entry.path)/'desk.sqlite3'
                if path.is_symlink():
                    raise OSError('unexpected database link')
                try:
                    path.stat()
                except FileNotFoundError:
                    continue
                yield path

    @staticmethod
    def _pending(path):
        with closing(sqlite3.connect(path.as_uri()+'?mode=rw',uri=True,timeout=0.15)) as db, db:
            db.row_factory = sqlite3.Row
            query = "SELECT * FROM jobs WHERE kind='collab' AND status='ready'"
            job = db.execute(query).fetchone()
            if job and time.time() >= job['created']+TTL:
                # The hook may have claimed it since the first read.
                db.execute('BEGIN IMMEDIATE')
                job = db.execute(query).fetchone()
                if job and time.time() >= job['created']+TTL:
                    finish(db, job, 'expired')
                    return db.execute(query).fetchone() is not None
            return bool(job)

    @contextmanager
    def upgrading(self):
        """Keep the trusted command until all published batches have been claimed."""
        with self._locked():
            try:
                for path in self._databases():
                    with closing(sqlite3.connect(path.as_uri()+'?mode=ro',uri=True,timeout=1)) as db:
                        if db.execute("SELECT 1 FROM jobs WHERE kind='collab' AND status='ready'").fetchone():
                            raise ValueError('还有待发批注，先在 Mac 发送或在 iPad 撤回，再更新 Hook')
            except sqlite3.Error as exc:
                raise ValueError('暂时无法确认是否有待发批注，保留原 Hook，请稍后重试') from exc
            yield

    def _schedule(self):
        # Normally the iPad event stream observes the claim immediately. Cover
        # backgrounded/closed tabs without an always-on poll when idle.
        if self.timer:
            self.timer.cancel()
            self.timer = None
        if self.waiting:
            self.timer = threading.Timer(10, self.refresh)
            self.timer.daemon = True
            self.timer.start()

    def refresh(self):
        """Only a successful, complete scan may put the fast path back."""
        try:
            with self._locked():
                self._clear()
                self.waiting = {p for p in self._databases() if self._pending(p)}
                if not self.waiting:
                    self.marker.touch(mode=0o600,exist_ok=False)
                self._schedule()
        except (OSError,sqlite3.Error,ValueError,TypeError,KeyError,IndexError):
            # Do not let a failed optimization break normal annotation or
            # change a committed handoff's result.
            return
