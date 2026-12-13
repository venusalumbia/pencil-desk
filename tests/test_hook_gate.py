"""Exercise the installed Mac command and production handoff, in a temporary HOME."""
from contextlib import contextmanager
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import shlex
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
from uuid import uuid4

import collab
import setup_hook
import workspaces


class LocalAdapter:
    """The desktop's external history/queue RPCs are the only stand-ins here."""
    def __init__(self, tid, folder):
        self.log=folder/'session.jsonl'
        self.log.touch()

    def check_collab(self):
        return {'ready':True}

    def handoff_cursor(self):
        s=self.log.stat()
        return dict(path=str(self.log),inode=s.st_ino,offset=s.st_size,last='past')

    def prepare(self, key, notes, *args, **kwargs):
        return [dict(type='text',text=notes[0]['quote'])]


class GateTests(unittest.TestCase):
    def setUp(self):
        folder=tempfile.TemporaryDirectory(prefix="画板 ' gate ")
        self.addCleanup(folder.cleanup)
        self.home=Path(folder.name)
        self.cfg=self.home/'.codex'
        self.env={'HOME':str(self.home),'CODEX_HOME':str(self.cfg),'PATH':'/usr/bin:/bin'}
        self.root=self.home/'Library/Application Support/PencilDesk'
        self.signal=self.root/'handoff-idle-v1'
        self.cfg.mkdir()
        self.threads=[str(uuid4()),str(uuid4())]
        self.a,self.b=self.threads
        self.config=self.cfg/'hooks.json'
        self.restart()
        self.install()
        # A real interpreter is used for delivery. A separate sentinel detects
        # any interpreter invocation on the idle path, even if stdout is empty.
        self.probe=self.home/'probe'
        self.probe.write_text('#!/bin/sh\necho invoked\n')
        self.probe.chmod(0o700)

    def restart(self):
        self.desks=workspaces.Workspaces(self.a,self.root,LocalAdapter)

    def install(self):
        r=subprocess.run([sys.executable,'-B',str(Path(setup_hook.__file__)),'install'],
                         env=self.env,capture_output=True,text=True)
        self.assertEqual(r.returncode,0,r.stderr)
        self.command=json.loads(self.config.read_text())['hooks']['UserPromptSubmit'][-1]['hooks'][0]['command']

    def invoke(self, tid, *, probe=False):
        evt=dict(hook_event_name='UserPromptSubmit',prompt='1. 看这里',turn_id=str(uuid4()),session_id=tid,
                 transcript_path=str(self.root/tid/'session.jsonl'))
        command=self.command
        if probe:
            args=shlex.split(command)
            binary=args[args.index('-I')-1]
            command=command.replace(shlex.quote(binary)+' -I ',shlex.quote(str(self.probe))+' -I ',1)
        run=subprocess.run(['/bin/sh','-c',command],input=json.dumps(evt),env=self.env,
                           cwd=self.home,text=True,capture_output=True,timeout=4)
        self.assertEqual((run.returncode,run.stderr),(0,''))
        return run.stdout.strip()

    def stage(self, tid):
        desk=self.desks.get(tid)
        key=str(uuid4())
        with desk.db() as db:
            db.execute('INSERT INTO docs VALUES (?,?,?)',(key,1,'{"type":"note","kind":"normal"}'))
        req=dict(action='stage',round=1,id=str(uuid4()),versions={key:1})
        return collab.handoff(desk,req,[dict(id=key,index=1,quote='选区'+tid)])['id']

    def withdraw(self, tid, key):
        collab.handoff(self.desks.get(tid),dict(id=key,action='withdraw'),[])

    def test_idle_skips_python_but_unknown_marker_cannot_suppress_the_hook(self):
        self.assertEqual(self.invoke(self.a,probe=True),'')
        self.signal.unlink()
        self.assertEqual(self.invoke(self.a,probe=True),'invoked')
        self.signal.write_text('unexpected')
        self.assertEqual(self.invoke(self.a,probe=True),'invoked')

    def test_installed_command_keeps_stdin_and_claims_each_thread_exactly_once(self):
        first=self.stage(self.a)
        self.stage(self.b)
        self.assertEqual(self.invoke(str(uuid4())),'')
        self.withdraw(self.a,first)
        self.assertEqual(self.invoke(self.a),'')
        self.assertIn('选区'+self.b,self.invoke(self.b))
        self.assertEqual(self.invoke(self.b),'')
        collab.sync(self.desks.get(self.b))
        self.assertEqual(self.invoke(self.a,probe=True),'')

    def test_restart_checks_all_databases_including_threads_not_open_in_browser(self):
        self.stage(self.b)
        self.signal.touch()  # stale idle signal left by an older version or restoration
        self.restart()
        self.assertFalse(self.signal.exists())
        self.assertIn('选区'+self.b,self.invoke(self.b))
        self.restart()
        self.assertEqual(self.invoke(self.a,probe=True),'')

    def test_scan_failure_is_safe_for_unrelated_and_ready_threads(self):
        self.stage(self.a)
        dbdir=self.root/str(uuid4())
        dbdir.mkdir()
        damaged=dbdir/'desk.sqlite3'
        damaged.write_bytes(b'bad database'*100)
        self.restart()
        self.assertFalse(self.signal.exists())
        self.assertIn('选区'+self.a,self.invoke(self.a))
        collab.sync(self.desks.get(self.a))
        self.assertEqual(self.invoke(self.b,probe=True),'invoked')
        damaged.unlink()
        self.restart()
        self.assertEqual(self.invoke(self.b,probe=True),'')

    def test_bad_expired_receipt_does_not_hide_a_good_batch_or_break_startup(self):
        key=self.stage(self.a)
        self.stage(self.b)
        with self.desks.get(self.a).db() as db:
            db.execute("UPDATE jobs SET created=0,result='broken' WHERE id=?",(key,))
        self.restart()
        self.assertFalse(self.signal.exists())
        self.assertIn('选区'+self.b,self.invoke(self.b))

    def test_closed_browser_refresh_handles_expiry_and_preserves_a_second_handoff(self):
        key=self.stage(self.a)
        self.stage(self.b)
        with self.desks.get(self.a).db() as db:
            db.execute('UPDATE jobs SET created=? WHERE id=?',(time.time()-602,key))
        # Run the recovery callback with no browser connected.
        self.desks.gate.refresh()
        self.assertFalse(self.signal.exists())
        with self.desks.get(self.a).db() as db:
            self.assertEqual(db.execute("SELECT status FROM jobs WHERE id=?",(key,)).fetchone()[0],'failed')
        self.assertIn('选区'+self.b,self.invoke(self.b))
        self.desks.gate.refresh()
        self.assertEqual(self.invoke(self.a,probe=True),'')

    def test_transaction_failure_does_not_publish_a_batch_or_hide_the_next(self):
        desk=self.desks.get(self.a)
        with desk.db() as db:
            db.execute("""CREATE TRIGGER abort_test BEFORE INSERT ON deliveries
                          BEGIN SELECT RAISE(ABORT, 'rollback'); END""")
        with self.assertRaises(sqlite3.IntegrityError):
            self.stage(self.a)
        self.assertEqual(self.invoke(self.a),'')
        self.restart()
        self.assertEqual(self.invoke(self.b,probe=True),'')
        self.stage(self.b)
        self.assertIn('选区'+self.b,self.invoke(self.b))

    def test_full_shell_command_is_required_for_new_approval(self):
        class Listing:
            def call(_,method,args):
                return {'data':[{'hooks':[dict(eventName='userPromptSubmit',sourcePath=str(self.config),
                            command=command,trustStatus=trust,enabled=True)]}]}
        with patch.dict(os.environ,self.env):
            command=shlex.join([sys.executable,'-I','-S','-B',str(setup_hook.installed())])
            trust='trusted'
            self.assertFalse(setup_hook.check(Listing(),self.home)['ready'])
            command=self.command
            trust='modified'
            self.assertEqual(setup_hook.check(Listing(),self.home),dict(ready=False,reason='trust'))
            trust='trusted'
            self.assertTrue(setup_hook.check(Listing(),self.home)['ready'])

    def test_withdraw_and_expire_restore_fast_path_without_losing_drafts(self):
        self.withdraw(self.a,self.stage(self.a))
        self.assertEqual(self.invoke(self.a,probe=True),'')
        key=self.stage(self.b)
        desk=self.desks.get(self.b)
        with desk.db() as db:
            db.execute('UPDATE jobs SET created=? WHERE id=?',(time.time()-601,key))
        collab.sync(desk)
        self.assertEqual(self.invoke(self.b,probe=True),'')
        with desk.db() as db:
            self.assertEqual(db.execute('SELECT count(*) FROM deliveries').fetchone()[0],0)
            self.assertEqual(db.execute('SELECT count(*) FROM docs').fetchone()[0],1)

    def test_cannot_show_ready_if_idle_signal_cannot_be_revoked(self):
        self.signal.unlink(missing_ok=True)
        self.signal.mkdir()
        with self.assertRaises((OSError,ValueError)):
            self.stage(self.a)
        with self.desks.get(self.a).db() as db:
            self.assertFalse(collab.active(db))
            self.assertEqual(db.execute('SELECT count(*) FROM deliveries').fetchone()[0],0)

    def test_concurrent_withdraw_does_not_reenable_idle_before_another_commit(self):
        first=self.stage(self.a)
        other=self.desks.get(self.b)
        original=other.db
        writing,release=threading.Event(),threading.Event()
        @contextmanager
        def slow_commit():
            with original() as db:
                yield db
                if db.in_transaction and collab.active(db):
                    writing.set()
                    release.wait(4)
        with patch.object(other,'db',slow_commit),ThreadPoolExecutor(2) as pool:
            new=pool.submit(self.stage,self.b)
            self.assertTrue(writing.wait(3))
            closing=pool.submit(self.withdraw,self.a,first)
            try:
                self.assertEqual(self.invoke(self.b,probe=True),'invoked')
            finally:
                release.set()
            new.result()
            closing.result()
        self.assertFalse(self.signal.exists())
        self.assertIn('选区'+self.b,self.invoke(self.b))

    def test_upgrade_keeps_old_command_while_batch_is_waiting_for_submit(self):
        self.stage(self.b)
        with patch.dict(os.environ,self.env):
            legacy=shlex.join([sys.executable,'-I','-S','-B',str(setup_hook.installed())])
        data={'hooks':{'UserPromptSubmit':[{'hooks':[{'type':'command','command':legacy}]}]}}
        self.config.write_text(json.dumps(data))
        result=subprocess.run([sys.executable,'-B',str(Path(setup_hook.__file__)),'install'],
                              env=self.env,capture_output=True,text=True)
        self.assertNotEqual(result.returncode,0)
        self.assertIn('待发批注',result.stderr)
        self.assertEqual(json.loads(self.config.read_text()),data)
        self.command=legacy
        self.assertIn('选区'+self.b,self.invoke(self.b))
        self.install()
        self.assertNotEqual(self.command,legacy)

    def test_migration_replaces_only_legacy_definition_and_reinstall_is_idempotent(self):
        with patch.dict(os.environ,self.env):
            legacy=shlex.join([sys.executable,'-I','-S','-B',str(setup_hook.installed())])
        unrelated={'type':'command','command':'echo preserved'}
        self.config.write_text(json.dumps({'hooks':{'UserPromptSubmit':[{'hooks':[
            {'type':'command','command':legacy},unrelated]}]}}))
        self.install()
        self.install()
        groups=json.loads(self.config.read_text())['hooks']['UserPromptSubmit']
        hooks=[h for g in groups for h in g['hooks']]
        self.assertEqual(len(hooks),2)
        self.assertEqual(hooks[1],unrelated)
        self.assertNotEqual(hooks[0]['command'],legacy)
        self.assertEqual(self.invoke(self.a,probe=True),'')
