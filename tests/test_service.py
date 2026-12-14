from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from http.server import ThreadingHTTPServer
from pathlib import Path
from urllib.request import Request,urlopen
from urllib.error import HTTPError
from unittest.mock import patch
import json
import sqlite3
import tempfile
import threading
import time
import unittest
import uuid

import server

class TestBridge:
    def __init__(self):
        self.calls=0
        self.batches=[]
        self.submissions=[]

    def watch(self, changed, stop):
        stop.wait(30)

    def history(self):
        return {'title':'联调','messages':[{'id':'m','role':'assistant','text':'一段原文'}]}

    def submit(self,id_,notes,question,*,round=None,summary=''):
        self.calls+=1
        self.submissions.append(notes[0]["text"])
        if not question:
            self.batches.append((id_, round, summary))
            if notes[0].get('text') == 'rejected':
                raise ValueError('rejected')
        return {'status':'answered','mode':'side_chat','answer':notes[0]['text']} if question else {'status':'queued'}

class TestService(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory()
        self.factory=lambda tid,folder:TestBridge()
        self.home=str(uuid.uuid4())
        server.desks=server.Workspaces(self.home,Path(self.tmp.name),self.factory)
        self.desk=server.desks.get(self.home)
        self.adapter=self.desk.adapter
        self.http=ThreadingHTTPServer(('127.0.0.1',0),server.Handler)
        self.host='127.0.0.1:'+str(self.http.server_port)
        server.hosts={self.host}
        self.t=threading.Thread(target=self.http.serve_forever,daemon=True)
        self.t.start()
        server.PAIR[server.digest('temporary-pair')]=time.time()+10
        self.auth=self.req('/api/pair',{'code':'temporary-pair'})[2]['Set-Cookie'].split(';')[0]

    def tearDown(self):
        self.http.shutdown()
        self.http.server_close()
        self.t.join()
        self.tmp.cleanup()

    def req(self,path,data=None,headers=None):
        hs={'Content-Type':'application/json'}
        if hasattr(self,'auth'): hs['Cookie']=self.auth
        hs.update(headers or {})
        req=Request('http://'+self.host+path,data=json.dumps(data).encode() if data is not None else None,headers=hs)
        try:r=urlopen(req,timeout=4)
        except HTTPError as err:r=err
        with r:
            raw=r.read()
            return r.status,json.loads(raw) if raw else None,r.headers

    def wait_for_jobs(self, count):
        for _ in range(50):
            jobs = self.req('/api/jobs')[1]
            if len(jobs) == count and all(job['status'] not in ('pending','running') for job in jobs):
                return jobs
            time.sleep(.01)
        self.fail('Jobs did not reach a terminal state')

    def test_desktop_start_requires_loopback_page_and_exact_origin(self):
        route='/local/desktop/start'
        origin='http://'+self.host
        with patch.object(server,'port',self.http.server_port,create=True), \
             patch.object(server,'args',create=True) as args:
            args.bind='127.0.0.1'
            with urlopen(origin+'/pair') as r:
                page=r.read().decode()
        self.assertIn('启动桌面版并尝试加速',page)
        self.assertIn(server.DESKTOP_TOKEN,page)
        headers={'Origin':origin,'X-Desktop-Token':server.DESKTOP_TOKEN}
        with patch('server.desktop_link.start',return_value={'ok':True}) as start:
            self.assertEqual(self.req(route,{})[0],403)
            self.assertEqual(self.req(route,{},dict(headers,Origin='http://other'))[0],403)
            self.assertEqual(self.req(route,{},dict(Origin=origin))[0],403)
            with patch.object(server.Handler,'local_admin',return_value=False):
                self.assertEqual(self.req(route,{},headers)[0],403)
            start.assert_not_called()
            self.assertEqual(self.req(route,{},headers)[1],{'ok':True})
            start.assert_called_once_with()

    def test_authentication_and_cache(self):
        self.assertEqual(self.req('/api/history',headers={'Cookie':''})[0],401)
        self.assertEqual(self.req('/api/pair',{'code':'temporary-pair'})[0],401)
        self.assertEqual(self.req('/api/jobs',{},headers={'Origin':'http://example.com'})[0],403)
        self.assertEqual(self.req('/api/session',headers={'Host':'unexpected.example'})[0],403)
        status,h,headers=self.req('/api/history')
        self.assertEqual((status,h['title']),(200,'联调'))
        self.assertEqual(self.req('/api/history',headers={'If-None-Match':headers['ETag']})[0],304)

    def test_drafts_persist_and_stale_edit_is_detected(self):
        data={'id':'a','value':{'text':'first'},'version':0}
        _,receipt,_=self.req('/api/docs',data)
        self.assertGreater(receipt['version'],0)
        self.assertEqual(self.req('/api/docs',data)[0],409)
        self.assertEqual(self.req('/api/docs?since=0')[1][0]['value'],data['value'])
        self.assertEqual(self.req('/api/docs?since='+str(receipt['version']))[1],[])

    def test_retries_and_concurrent_delivery(self):
        data={'id':str(uuid.uuid4()),'kind':'question','notes':[{'id':'a','text':'为何？'}]}
        with ThreadPoolExecutor(2) as pool:
            statuses=list(pool.map(lambda _:self.req('/api/jobs',data)[0],range(2)))
        self.assertEqual(sorted(statuses),[200,202])
        for _ in range(50):
            job=self.req('/api/jobs')[1][0]
            if job['status']=='done':break
            time.sleep(.01)
        self.assertEqual(job['result']['answer'],'为何？')
        self.assertNotIn('round',job)
        self.assertNotIn('summary',job)
        self.assertEqual(self.adapter.calls,1)
        data['id']=str(uuid.uuid4())
        self.assertEqual(self.req('/api/jobs',data)[0],409)

    def test_concurrent_batch_rounds_are_assigned_in_one_transaction(self):
        batches = [{'id':str(uuid.uuid4()),'kind':'batch','summary':'总目标',
                    'round':1,'notes':[{'id':ref,'text':'意见'}]} for ref in ('a','b')]
        with ThreadPoolExecutor(2) as pool:
            results = list(pool.map(lambda body:self.req('/api/jobs',body),batches))
        self.assertEqual(sorted(result[0] for result in results),[202,409])
        accepted, rejected = sorted(results)
        self.assertEqual((accepted[1]['round'],accepted[1]['summary']),(1,'总目标'))
        self.assertEqual(rejected[1]['round'],2)
        lost = next(body for body in batches if body['id'] != accepted[1]['id'])
        lost['round']=2
        self.assertEqual(self.req('/api/jobs',lost)[0],202)
        self.assertEqual(self.req('/api/jobs',lost)[1]['round'],2)
        legacy = {'id':str(uuid.uuid4()),'kind':'batch','notes':[{'id':'c','text':'旧客户端'}]}
        self.assertEqual(self.req('/api/jobs',legacy)[0],202)
        jobs = self.wait_for_jobs(3)
        self.assertEqual([(j['round'],j['summary']) for j in jobs],[(3,''),(2,'总目标'),(1,'总目标')])
        self.assertEqual(sorted((r,s) for _,r,s in self.adapter.batches),[(1,'总目标'),(2,'总目标'),(3,'')])

    def test_failed_batch_can_be_retried_with_same_round_and_notes(self):
        data={'id':str(uuid.uuid4()),'kind':'batch','round':1,'summary':'原来',
              'notes':[{'id':'a','text':'rejected'}]}
        self.assertEqual(self.req('/api/jobs',data)[0],202)
        self.assertEqual(self.wait_for_jobs(1)[0]['status'],'failed')
        data.update(id=str(uuid.uuid4()),summary='再次',notes=[{'id':'a','text':'accepted'}])
        self.assertEqual(self.req('/api/jobs',data)[0],202)
        jobs = self.wait_for_jobs(2)
        self.assertEqual([(j['round'],j['summary'],j['status']) for j in jobs],
                         [(1,'再次','done'),(1,'原来','failed')])

    def test_bootstrap_backfills_only_historical_batch_receipts_in_order(self):
        old_db = Path(self.tmp.name)/'before-update.db'
        with patch.object(self.desk,'path',old_db):
            with self.desk.db() as conn:
                conn.execute('CREATE TABLE jobs(id TEXT PRIMARY KEY, kind TEXT, status TEXT, '
                             'payload TEXT, refs TEXT, result TEXT, created REAL)')
                conn.executemany('INSERT INTO jobs VALUES (?,?,?,?,?,?,?)', [
                    ('old-failed','batch','failed','[]','[]','{"error":"rejected"}',1),
                    ('old-a','batch','done','[]','[]','{"status":"delivered"}',2),
                    ('old-q','question','done','[]','[]','{"status":"answered"}',3),
                    ('old-b','batch','done','[]','[]','{"status":"queued"}',4),
                    ('old-uncertain','batch','uncertain','[]','[]','{"error":"unknown"}',5),
                ])
            self.desk.bootstrap()
            self.desk.bootstrap()
            with self.desk.db() as conn:
                jobs = {r['id']:server.job_dict(r) for r in conn.execute('SELECT * FROM jobs')}
        self.assertEqual((jobs['old-a']['round'],jobs['old-b']['round']),(1,2))
        self.assertIsNone(jobs['old-failed']['round'])
        self.assertIsNone(jobs['old-uncertain']['round'])
        self.assertNotIn('round',jobs['old-q'])


    def test_wifi_address_precedes_vpn_default_route(self):
        def mac_command(args, **options):
            if args[0].endswith('networksetup'):
                return 'Hardware Port: Wi-Fi\nDevice: en7\n'
            if args[0].endswith('scutil'):
                return '   utun4 : flags : 0x5 (IPv4,DNS)\n     en7 : flags : 0x5 (IPv4,DNS)'
            if args[-2:] == ['getifaddr', 'en7']:
                return '192.0.2.42\n'
            raise AssertionError(args)

        with patch.object(server.subprocess, 'check_output', side_effect=mac_command):
            with patch.object(server.socket, 'socket') as tunnel:
                tunnel.return_value.__enter__.return_value.getsockname.return_value = ('172.19.0.1', 12345)
                self.assertEqual(server.local_ip(), '192.0.2.42')

    def test_push_is_authenticated_invalidates_cache_and_returns_delta(self):
        self.assertEqual(self.req('/api/events',headers={'Cookie':''})[0],401)
        _,base,h=self.req('/api/history')
        req=Request('http://'+self.host+'/api/events',headers={'Cookie':self.auth})
        with urlopen(req,timeout=3) as stream:
            self.assertEqual(stream.headers.get_content_type(),'text/event-stream')
            self.assertEqual(stream.readline(),b'data: ready\n')
            stream.readline()
            msg={'id':'new','role':'assistant','text':'最新消息'}
            self.adapter.history=lambda: dict(base,messages=base['messages']+[msg])
            self.desk.notify('history')
            self.assertEqual(stream.readline(),b'data: history\n')
            stream.readline()
            headers={'If-None-Match':h['ETag'],'X-Desk-Delta':'1'}
            code,delta,h2=self.req('/api/history',headers=headers)
            self.assertEqual((code,delta['base'],delta['keep'],delta['messages']),(200,h['ETag'],1,[msg]))
            self.assertEqual(self.req('/api/history',headers={'If-None-Match':h2['ETag']})[0],304)
            self.assertEqual(self.req('/api/history',headers={'If-None-Match':h['ETag']})[1]['messages'],base['messages']+[msg])
            self.req('/api/docs',{'id':'test','value':{},'version':0})
            self.assertEqual(stream.readline(),b'data: docs\n')


class SwitchingTest(unittest.TestCase):
    # Use the real HTTP handlers, with a fresh device cookie and separate adapters.
    setUp=TestService.setUp
    tearDown=TestService.tearDown
    req=TestService.req

    def test_device_grants_do_not_reveal_other_conversations(self):
        b=str(uuid.uuid4())
        self.assertEqual(self.req('/api/history?thread='+b)[0],403)
        self.assertEqual(self.req('/api/switch',{},headers={'Cookie':''})[0],401)
        self.assertEqual(self.req('/api/switch',{},headers={'Origin':'http://example.org'})[0],403)
        self.assertEqual(self.req('/api/approve-switch',{'code':'123456'})[0],404)
        with patch('server.desktop_thread',return_value=b):
            status,info,_=self.req('/api/switch',{})
            self.assertEqual(status,200)
            self.assertNotIn('approvalCode',info)
            self.assertEqual(info['threadId'],b)
            self.assertTrue(info['history']['messages'])
        self.assertEqual(self.req('/api/session?thread='+b)[1]['threadId'],b)
        server.PAIR[server.digest('second')]=time.time()+30
        second=self.req('/api/pair',{'code':'second'})[2]['Set-Cookie'].split(';')[0]
        for route in ('history','docs','events','jobs'):
            self.assertEqual(self.req('/api/'+route+'?thread='+b,headers={'Cookie':second})[0],403)
        with patch('server.desktop_thread',return_value=b):
            self.assertEqual(self.req('/api/switch',{},headers={'Cookie':second})[1]['threadId'],b)
        self.assertEqual(self.req('/api/history?thread='+b,headers={'Cookie':second})[0],200)

    def test_existing_pairings_skip_code_without_extending_their_expiry(self):
        folder=Path(self.tmp.name)/'upgrade'
        folder.mkdir()
        now=time.time()
        users=[('old',0,now+60),('previously-approved',1,now+60),('expired',1,now-60)]
        with closing(sqlite3.connect(folder/'devices.sqlite3')) as c, c:
            c.execute('CREATE TABLE devices(token TEXT PRIMARY KEY, expires REAL, home TEXT, approved INTEGER DEFAULT 0)')
            c.executemany('INSERT INTO devices VALUES (?,?,?,?)',[
                (server.digest(name),expiry,self.home,flag) for name,flag,expiry in users])
        server.desks=server.Workspaces(self.home,folder,self.factory)
        target=str(uuid.uuid4())
        with patch('server.desktop_thread',return_value=target) as current:
            for name in ('old','previously-approved'):
                headers={'Cookie':'desk_session='+name}
                status,result,_=self.req('/api/switch',{},headers=headers)
                self.assertEqual((status,result.get('threadId')),(200,target))
                self.assertNotIn('approvalCode',result)
            current.reset_mock()
            self.assertEqual(self.req('/api/switch',{},headers={'Cookie':'desk_session=expired'})[0],401)
            current.assert_not_called()
        with closing(sqlite3.connect(folder/'devices.sqlite3')) as c:
            self.assertEqual(dict(c.execute('SELECT token,expires FROM devices')),
                             {server.digest(name):expiry for name,_,expiry in users if expiry>now})

    def test_empty_missing_or_moving_route_leaves_old_thread_alone(self):
        b=str(uuid.uuid4())
        old=self.req('/api/session')[1]['threadId']
        for signal in [ValueError('没有可读对话'),[b,old]]:
            with patch('server.desktop_thread',side_effect=signal):
                self.assertGreaterEqual(self.req('/api/switch',{})[0],400)
            self.assertEqual(self.req('/api/history?thread='+b)[0],403)
        with patch('server.desktop_thread',return_value=b),patch.object(TestBridge,'history',return_value={'messages':[]}):
            self.assertGreaterEqual(self.req('/api/switch',{})[0],400)
        self.assertEqual(self.req('/api/history?thread='+b)[0],403)
        self.assertEqual(self.req('/api/session')[1]['threadId'],old)

    def test_switch_reuses_only_a_matching_snapshot_after_revalidation(self):
        with patch('server.desktop_thread',return_value=self.home):
            original=self.req('/api/switch',{})[1]
            hint={'cached':[original['tag']]}
            self.assertEqual(self.req('/api/switch',hint)[1],
                             {'threadId':self.home,'tag':original['tag']})
            self.adapter.history=lambda:dict(title='更新后',messages=[{'id':'m','text':'新消息'}])
            changed=self.req('/api/switch',hint)[1]
            self.assertNotEqual(changed['tag'],original['tag'])
            self.assertEqual(changed['history']['messages'][0]['text'],'新消息')

    def test_delayed_question_and_send_stay_with_page_when_desktop_changes(self):
        a=self.req('/api/session')[1]['threadId']
        b=str(uuid.uuid4())
        def save(t):
            return self.req('/api/docs?thread='+t,dict(threadId=t,id='same',value={'text':t},version=0))
        def job(t,kind):
            return dict(threadId=t,id=str(uuid.uuid4()),kind=kind,notes=[{'id':kind,'text':t}])
        self.assertEqual(save(a)[0],200)
        started=threading.Event()
        finish=threading.Event()
        self.addCleanup(finish.set)
        adapter=server.desks.get(a).adapter
        original=adapter.submit
        def slow(*args,**kwargs):
            if args[2]:
                started.set()
                finish.wait(5)
            return original(*args,**kwargs)
        adapter.submit=slow
        with patch('server.desktop_thread',return_value=b):
            self.assertEqual(self.req('/api/jobs?thread='+a,job(a,'question'))[0],202)
            self.assertTrue(started.wait(2))
            self.assertEqual(self.req('/api/switch?thread='+a,{'threadId':a})[1]['threadId'],b)
            self.assertEqual(self.req('/api/jobs',job(a,'batch') | {'threadId':None})[0],409)
            self.assertEqual(self.req('/api/docs',{'id':'test','value':{}})[0],409)
            self.assertEqual(self.req('/api/docs?thread='+b)[1],[])
            self.assertEqual(save(b)[0],200)
            self.assertEqual(self.req('/api/jobs?thread='+b,job(a,'batch'))[0],409)
            for t in [a,b]:
                self.assertEqual(self.req('/api/docs?thread='+t)[1][0]['value']['text'],t)
                status,receipt,_=self.req('/api/jobs?thread='+t,job(t,'batch'))
                self.assertEqual((status,receipt['round']),(202,1))
        finish.set()
        for t,expected in [(b,1),(a,2)]:
            for _ in range(80):
                jobs=self.req('/api/jobs?thread='+t)[1]
                if all(j['status']=='done' for j in jobs): break
                time.sleep(.02)
            self.assertEqual(len(jobs),expected)
            self.assertEqual(server.desks.get(t).adapter.submissions,[t]*expected)
        self.assertEqual(next(j['result']['answer'] for j in jobs if j['kind']=='question'),a)
        with patch('server.desktop_thread',return_value=a):
            self.assertEqual(self.req('/api/switch?thread='+b,{'threadId':b})[1]['threadId'],a)
        server.desks=server.Workspaces(a,Path(self.tmp.name),self.factory)
        self.assertEqual(self.req('/api/session?thread='+b)[1]['threadId'],b)
        self.assertEqual(self.req('/api/docs?thread='+b)[1][0]['value']['text'],b)


    def test_v04_pairing_can_switch_only_to_the_desktop_target(self):
        with self.desk.db() as c:
            c.execute('INSERT INTO sessions VALUES (?,?)',(server.digest('legacy'),time.time()+60))
            c.execute("INSERT INTO docs VALUES ('d',5,'{}')")
        server.desks=server.Workspaces(self.home,Path(self.tmp.name),self.factory)
        old={'Cookie':'desk_session=legacy'}
        self.assertEqual(self.req('/api/docs',headers=old)[1][0]['id'],'d')
        target,unknown=str(uuid.uuid4()),str(uuid.uuid4())
        with patch('server.desktop_thread',return_value=target):
            result=self.req('/api/switch',{'threadId':unknown},headers=old)[1]
            self.assertEqual(result.get('threadId'),target)
        self.assertEqual(self.req('/api/docs?thread='+unknown,headers=old)[0],403)
        self.assertEqual(self.req('/api/docs?thread='+self.home,headers=old)[1][0]['id'],'d')
