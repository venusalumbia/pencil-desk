"""Exercise the real paired HTTP service, SQLite receipts and isolated hook process."""
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch
from uuid import uuid4
from urllib.request import Request, urlopen

import bridge
import test_service

ROOT = Path(__file__).resolve().parents[1]


class HandoffTests(unittest.TestCase):
    req = test_service.TestService.req
    tearDown = test_service.TestService.tearDown

    def setUp(self):
        test_service.TestService.setUp(self)
        self.path = Path(self.tmp.name)
        self.log = self.path/'session.jsonl'
        self.log.write_text('')
        self.adapter.check_collab = lambda: dict(ready=True)
        self.adapter.handoff_cursor = lambda: dict(path=str(self.log), inode=self.log.stat().st_ino,
                                                   offset=self.log.stat().st_size, last='previous')
        self.adapter.prepare = bridge.Bridge(self.home,self.path/self.home).prepare
        self.turn = str(uuid4())
        self.base = '/api/collab?thread='+self.home
        self.stage = dict(action='stage',id=str(uuid4()),round=1,threadId=self.home,
                          notes=[dict(id='first',index=1,quote='一段原文',messageId='m')],versions={'first':1})
        self.assertEqual(self.req('/api/docs?thread='+self.home,
                                  dict(threadId=self.home,id='first',value=dict(type='note',kind='normal')))[0],200)

    def run_hook(self, thread=None, turn=None):
        data = dict(hook_event_name='UserPromptSubmit',session_id=thread or self.home,
                    turn_id=turn or self.turn,transcript_path=str(self.log),prompt='1. 在左侧')
        import pencil_hook
        return pencil_hook.receive(data, self.path)

    def log_event(self, kind, **extra):
        with self.log.open('a') as f:
            print(json.dumps(dict(type='event_msg',payload=dict(type=kind,turn_id=self.turn,**extra))),file=f)

    def test_one_claim_same_thread_never_uses_ordinary_queue(self):
        self.assertEqual(self.req(self.base)[1].get('ready'),True)
        code,job,_ = self.req(self.base,self.stage)
        self.assertEqual((code,job.get('status')),(200,'ready'))
        self.assertEqual(self.req(self.base,self.stage)[1]['id'],job['id'])
        self.assertEqual(self.adapter.calls,0)
        self.assertFalse(self.run_hook(thread=str(uuid4())))
        self.assertFalse(self.run_hook(turn='previous'))
        self.log_event('task_started')
        with ThreadPoolExecutor(4) as pool:
            deliveries = list(filter(bool,pool.map(lambda _:self.run_hook(),range(4))))
        self.assertEqual(len(deliveries),1)
        extra = deliveries[0]['hookSpecificOutput']['additionalContext']
        self.assertIn('一段原文',extra)
        self.assertNotIn('在左侧',extra)
        self.assertEqual(self.req('/api/jobs')[1][0]['status'],'claimed')
        self.assertEqual(self.req(self.base,dict(self.stage,action='withdraw'))[0],409)
        self.log_event('task_complete',last_agent_message='完成')
        self.assertEqual(self.req('/api/jobs')[1][0]['status'],'done')
        self.assertFalse(self.run_hook(turn=str(uuid4())))
        self.assertEqual(self.req('/api/jobs',dict(id=str(uuid4()),kind='batch',notes=self.stage['notes']))[0],409)

    def test_release_on_withdraw_expiry_and_abort(self):
        for reason in ('withdrawn','expired','aborted','missed','failed'):
            self.stage['id']=str(uuid4())
            self.turn=str(uuid4())
            self.assertEqual(self.req(self.base,self.stage)[0],200)
            if reason=='withdrawn':
                self.assertEqual(self.req(self.base,dict(self.stage,action='withdraw'))[0],200)
            elif reason=='expired':
                with self.desk.db() as c:
                    c.execute('UPDATE jobs SET created=? WHERE id=?',(time.time()-601,self.stage['id']))
            else:
                self.log_event('task_started')
                if reason!='missed':
                    self.assertTrue(self.run_hook())
                if reason=='aborted':
                    self.log_event('turn_aborted')
                else:
                    self.log_event('task_complete',last_agent_message='ok' if reason=='missed' else None)
            self.assertFalse(self.run_hook(turn=str(uuid4())))
            job=next(j for j in self.req('/api/jobs')[1] if j['id']==self.stage['id'])
            self.assertEqual((job['status'],job['result']['status']),('failed',reason))

    def test_cannot_mix_or_replace_a_ready_batch(self):
        self.assertEqual(self.req(self.base,dict(self.stage,threadId=str(uuid4())))[0],409)
        self.assertEqual(self.req(self.base,dict(self.stage,versions={'first':9}))[0],409)
        self.assertEqual(self.req(self.base,self.stage)[0],200)
        self.assertEqual(self.req(self.base,dict(self.stage,id=str(uuid4())))[0],409)
        self.assertEqual(self.req('/api/jobs',dict(id=str(uuid4()),kind='batch',
                                                 notes=[dict(id='second',text='其他')]))[0],409)
        self.assertEqual(self.req('/api/docs',dict(id='first',version=1,value=None))[0],409)
        self.assertEqual(self.req(self.base,dict(self.stage,action='withdraw',id=str(uuid4())))[0],409)
        self.assertTrue(self.run_hook())

    def test_ready_receipt_pushes_hook_claim_then_completion_without_polling(self):
        req=Request('http://'+self.host+'/api/events',headers={'Cookie':self.auth})
        with urlopen(req,timeout=3) as stream:
            def next_topic():
                while True:
                    line=stream.readline()
                    if line.startswith(b'data: '):
                        return line.strip()
                    if not line:
                        self.fail('stream closed')
            self.assertEqual(next_topic(),b'data: ready')
            self.assertEqual(self.req(self.base,self.stage)[0],200)
            self.assertEqual(next_topic(),b'data: jobs')
            self.assertTrue(self.run_hook())
            self.assertEqual(next_topic(),b'data: jobs')
            self.log_event('task_complete',last_agent_message='完成')
            self.assertEqual(next_topic(),b'data: jobs')
            self.assertEqual(self.req('/api/jobs')[1][0]['status'],'done')

    def test_prompt_can_read_a_sketch_and_an_index_without_echoing_base64(self):
        import base64
        import read_note
        adapter=bridge.Bridge(self.home,self.path/self.home)
        text='长背景'*500+'一段原文'
        adapter.sources=[dict(id='m',text=text,role='assistant')]
        self.adapter.prepare=adapter.prepare
        self.adapter.sources=adapter.sources
        image=(ROOT/'public/icon.png').read_bytes()
        entry=self.stage['notes'][0]
        entry.update(images=['data:image/png;base64,'+base64.b64encode(image).decode()],
                     sourceRef=dict(version=read_note.version(text),ranges=[[1500,1504]]))
        self.assertEqual(self.req(self.base,self.stage)[0],200)
        context=self.run_hook()['hookSpecificOutput']['additionalContext']
        self.assertIn('read_note.py',context)
        self.assertNotIn('长背景',context)
        self.assertNotIn('base64',context)
        path=self.path/self.home/'collab'/self.stage['id']/'1.png'
        self.assertIn(str(path.resolve()),context)
        self.assertEqual(path.read_bytes(),image)
        self.assertLess(len(context),650)

    def test_untrusted_and_busy_are_fail_closed(self):
        self.adapter.check_collab=lambda: dict(ready=False,reason='trust')
        self.assertEqual(self.req(self.base,self.stage)[0],409)
        self.adapter.check_collab=lambda: dict(ready=True)
        def busy():
            raise ValueError('Mac 正忙')
        self.adapter.handoff_cursor=busy
        self.assertEqual(self.req(self.base,self.stage)[0],409)
        self.assertEqual(self.req('/api/jobs')[1],[])

    def test_unrelated_or_unverifiable_hook_input_leaves_receipt_for_desktop(self):
        import pencil_hook
        self.assertEqual(self.req(self.base,self.stage)[0],200)
        event=dict(session_id=self.home,turn_id=self.turn,hook_event_name='UserPromptSubmit',
                   prompt='1. test',transcript_path=str(self.log))
        for extra in [dict(transcript_path=str(self.path/'other.jsonl')),
                      dict(transcript_path=None),dict(agent_id='child'),dict(hook_event_name='Stop')]:
            self.assertFalse(pencil_hook.receive(dict(event,**extra),self.path))
        self.assertTrue(self.run_hook())

    def test_missing_hook_cannot_be_silently_claimed_by_next_turn(self):
        self.assertEqual(self.req(self.base,self.stage)[0],200)
        self.log_event('task_started')
        self.assertEqual(self.req('/api/jobs')[1][0]['status'],'ready')
        self.assertFalse(self.run_hook(turn=str(uuid4())))
        self.assertEqual(self.req('/api/jobs')[1][0]['result']['status'],'missed')


class GuardTests(unittest.TestCase):
    def test_not_loaded_still_needs_an_actual_completion_and_an_empty_queue(self):
        with tempfile.TemporaryDirectory() as tmp, patch('bridge._RPC') as client:
            log=Path(tmp)/'test.jsonl'
            log.write_text('initial')
            tid=str(uuid4())
            adapter=bridge.Bridge(tid,tmp)
            status=dict(type='notLoaded')
            turn=dict(id='last',status='interrupted',completedAt=None)
            queue=[]
            def rpc(method,opts):
                return {'thread/read':dict(thread=dict(id=tid,path=str(log),status=status)),
                        'thread/turns/list':dict(data=[turn]),
                        'thread/queue/list':dict(data=queue)}[method]
            client.return_value.__enter__.return_value.call.side_effect=rpc
            client.return_value.__enter__.return_value.pages.side_effect=lambda method,opts: iter(rpc(method,opts)['data'])
            with self.assertRaises(ValueError): adapter.handoff_cursor()
            turn.update(status='completed',completedAt=1000)
            queue.append(dict(id='old'))
            with self.assertRaises(ValueError): adapter.handoff_cursor()
            queue.clear()
            status['type']='active'
            with self.assertRaises(ValueError): adapter.handoff_cursor()
            status['type']='notLoaded'
            self.assertEqual(adapter.handoff_cursor()['offset'],7)


class InstallationTests(unittest.TestCase):
    def test_isolated_install_repeat_and_uninstall_preserve_other_definitions(self):
        with tempfile.TemporaryDirectory(prefix='测试 配置 ') as tmp:
            home=Path(tmp)
            cfg=home/'.codex'
            cfg.mkdir()
            env={**os.environ,'HOME':tmp,'CODEX_HOME':str(cfg)}
            file=cfg/'hooks.json'
            original={'hooks':{'UserPromptSubmit':[{'hooks':[{'type':'command','command':'echo hello'}]}]},
                      'description':'keep'}
            file.write_text(json.dumps(original))
            def run(action):
                return subprocess.run([sys.executable,str(ROOT/'setup_hook.py'),action],
                                      env=env,text=True,capture_output=True)
            for _ in range(2):
                r=run('install')
                self.assertEqual(r.returncode,0,r.stderr)
            groups=json.loads(file.read_text())['hooks']['UserPromptSubmit']
            self.assertEqual(len(groups),2)
            command=groups[1]['hooks'][0]['command']
            self.assertFalse((cfg/'config.toml').exists())
            for text in ['{}','invalid',json.dumps(dict(session_id='../wrong',hook_event_name='UserPromptSubmit'))]:
                out=subprocess.run(command,shell=True,text=True,input=text,env=env,capture_output=True)
                self.assertEqual((out.returncode,out.stdout,out.stderr),(0,'',''))
            self.assertEqual(run('uninstall').returncode,0)
            self.assertEqual(json.loads(file.read_text()),original)
            file.write_text('invalid')
            self.assertNotEqual(run('install').returncode,0)
            self.assertEqual(file.read_text(),'invalid')
