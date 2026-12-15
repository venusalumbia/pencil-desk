"""Prototype invariants, including the distinction between pairing and selection."""
from pathlib import Path
import os
import subprocess
import sys
import time
import unittest
from unittest.mock import patch
from uuid import uuid4

import launcher
import server
import test_service

ROOT = Path(__file__).resolve().parents[1]
SKILL = ROOT/'skills/pencil-desk/scripts/control.py'


class SkillEntry(unittest.TestCase):
    def test_missing_thread_never_uses_launcher_record(self):
        proc = subprocess.run([sys.executable,'-B',str(SKILL),'open'],cwd='/',
                              env={'PATH':os.environ['PATH']},capture_output=True,text=True)
        self.assertNotEqual(proc.returncode,0)
        self.assertIn('CODEX_THREAD_ID',proc.stderr)

    def test_invalid_current_fails_before_start(self):
        with patch.dict(os.environ,{'CODEX_THREAD_ID':'broken'}):
            with self.assertRaisesRegex(RuntimeError,'CODEX_THREAD_ID'):
                launcher.current_thread()

    def test_current_thread_checks_the_calling_id_without_loading_messages(self):
        tid=str(uuid4())
        with patch.dict(os.environ,{'CODEX_THREAD_ID':tid}), patch('bridge._RPC') as client:
            rpc=client.return_value.__enter__.return_value
            rpc.call.return_value={'thread':{'id':tid}}
            self.assertEqual(launcher.current_thread(),tid)
            rpc.call.assert_called_once_with('thread/read',{'threadId':tid})
            rpc.call.return_value={'thread':{'id':str(uuid4())}}
            with self.assertRaisesRegex(RuntimeError,'核对失败'):
                launcher.current_thread()

    def test_existing_service_cannot_be_rebound_by_legacy_record(self):
        with self.assertRaisesRegex(RuntimeError,'旧版'):
            launcher.bind_current({'thread':str(uuid4())},str(uuid4()))


class SkillBinding(unittest.TestCase):
    setUp = test_service.TestService.setUp
    tearDown = test_service.TestService.tearDown
    req = test_service.TestService.req

    def bind(self, target):
        with patch.object(server,'SKILL_TOKEN','local-only'):
            return self.req('/local/bind',{'threadId':target},{'X-Pencil-Control':'local-only'})

    def test_local_control_auth_and_single_use(self):
        other=str(uuid4())
        with patch.object(server,'SKILL_TOKEN','local-only'):
            self.assertEqual(self.req('/local/bind',{'threadId':other})[0],403)
            self.assertEqual(self.req('/local/bind',{'threadId':other},
                {'Origin':'http://'+self.host,'X-Pencil-Control':'local-only'})[0],403)
        self.assertEqual(self.bind(other)[0],200)
        session=self.req('/api/session')[1]
        self.assertEqual(session['threadId'],self.home)
        token=session['binding']
        self.assertNotEqual(other,token)
        self.assertEqual(self.req('/api/session?thread='+other)[1]['threadId'],self.home)
        url='/api/bind?thread='+self.home
        body={'threadId':self.home,'binding':token}
        self.assertEqual(self.req(url,dict(body,binding=other))[0],409)
        self.assertEqual(self.req(url,body)[1]['threadId'],other)
        self.assertEqual(self.req(url,body)[0],409)
        self.assertEqual(self.req('/api/session?thread='+other)[1]['threadId'],other)
        self.assertEqual(self.req('/api/session?thread='+self.home)[1]['threadId'],self.home)

    def test_new_binding_invalidates_old_qr_and_targets_only_unique_live_device(self):
        server.PAIR[server.digest('previous-qr')]=time.time()+60
        server.desks.pair('other')
        second=server.desks.device('other')
        with server.desks.connected_device('other'):
            self.assertTrue(self.bind(str(uuid4()))[1]['directed'])
            self.assertTrue(server.desks.ticket(second))
            self.assertNotIn('binding',self.req('/api/session')[1])
            self.assertEqual(self.req('/api/pair',{'code':'previous-qr'})[0],401)
            with server.desks.connected_device(server.digest(self.auth.split('=',1)[1])):
                self.assertFalse(self.bind(self.home)[1]['directed'])
                self.assertFalse(server.desks.ticket(second))

    def test_manual_switch_cancels_pending_automatic_switch(self):
        self.bind(str(uuid4()))
        with patch.object(server,'desktop_thread',return_value=self.home):
            path='/api/switch?thread='+self.home
            self.assertEqual(self.req(path,{'threadId':self.home})[0],200)
        self.assertNotIn('binding',self.req('/api/session')[1])

    def test_ambiguous_devices_require_scan_and_stale_request_is_not_replayed(self):
        other=str(uuid4())
        self.bind(other)
        first=self.req('/api/session')[1]['binding']
        self.bind(self.home)
        self.assertEqual(self.req('/api/bind?thread='+self.home,{'threadId':self.home,'binding':first})[0],409)
        server.desks.pair('second')
        self.assertFalse(self.bind(other)[1]['directed'])
        self.assertFalse(self.req('/api/session')[1].get('binding'))
        server.desks.pair('fresh')
        self.assertEqual(server.desks.device('fresh').home,other)
        self.assertEqual(server.desks.device('second').home,self.home)
