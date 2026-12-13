"""A paired device may choose a VS Code conversation, never submit an arbitrary UUID."""
import json
import os
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import Mock, patch
from uuid import uuid4

import test_service
import server
from ide_threads import VSCodeCatalog


class Index:
    def __init__(self, home):
        self.rows, self.calls = [], []
        self.root = home/'sessions'
        self.root.mkdir()
        self.page_size=200
    def add(self, title='修改导航', origin='codex_vscode', **kw):
        tid=str(uuid4())
        path=self.root/('rollout-'+tid+'.jsonl')
        path.touch()
        row=dict(id=tid, cwd='/Users/private/projects/demo', source='vscode',
                 name=title, preview='sensitive full prompt', originator=origin,
                 path=str(path), updatedAt=int(time.time()))
        row.update(kw)
        self.rows.append(row)
        return row
    def __enter__(self): return self
    def __exit__(self,*args): pass
    def call(self,method,params):
        assert method=='thread/list',method
        assert params['currentAccountOnly'] and not params['archived']
        assert params['sourceKinds']==['vscode'] and params['useStateDbOnly']
        self.calls.append(params)
        if 'includedThreadIds' in params:
            return {'data':[r for r in self.rows if r['id'] in params['includedThreadIds']]}
        start=int(params.get('cursor') or 0)
        stop=start+self.page_size
        return {'data':self.rows[start:stop],'nextCursor':str(stop) if stop<len(self.rows) else None}


class IndexTests(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home=Path(tmp.name)
        self.rpc=Index(self.home)
        self.catalog=VSCodeCatalog(lambda:self.rpc,self.home)
    def test_scoped_entries_only_no_paths_ids_or_body(self):
        for origin in ['Codex Desktop','pencil_desk',None,'cursor','codex_vscode_copilot','']:
            self.rpc.add(origin=origin)
        for kw in [dict(attachedToThreadId='parent'),dict(parentThreadId='parent'),
                   dict(ephemeral=True),dict(path=None),dict(source='cli'),
                   dict(path='/outside/history'),dict(id='not-a-uuid'),dict(cwd=None),
                   dict(source={'subAgent':{}}),dict(archived=True)]:
            self.rpc.add(**kw)
        vs=self.rpc.add()
        self.rpc.add('下一项','VS Code')
        page=self.catalog.list('pad',vs['id'])
        self.assertEqual(len(page['rows']),2)
        row=page['rows'][0]
        self.assertEqual((row['project'],row['title'],row['current']),('demo','修改导航',True))
        for value in (vs['id'],vs['preview'],'/Users','private','jsonl',str(self.home)):
            self.assertNotIn(value,json.dumps(page))
        self.assertEqual(self.catalog.resolve('pad',row['choice']),vs['id'])
        for bad in [vs['id'],'',None,12,[],{},row['choice']+'0']:
            with self.assertRaises(ValueError): self.catalog.resolve('pad',bad)
        with self.assertRaises(ValueError): self.catalog.resolve('another',row['choice'])
        with patch('ide_threads.time.monotonic',return_value=time.monotonic()+7200):
            with self.assertRaises(ValueError): self.catalog.resolve('pad',row['choice'])
    def test_page_through_non_editor_rows_distinguish_names_and_revalidate(self):
        self.rpc.page_size=1
        self.rpc.add(origin='Codex Desktop')
        first=self.rpc.add(title=None,preview='第一行\n'+'s'*190)
        self.rpc.add('另一个工程',cwd='/Users/private/other/demo')
        rows=self.catalog.list('pad','none')['rows']
        self.assertEqual(len(rows),2)
        self.assertNotEqual(rows[0]['projectKey'],rows[1]['projectKey'])
        self.assertNotIn('s'*60,rows[0]['title'])
        self.assertIn('第一行',rows[0]['title'])
        first['originator']='Codex Desktop'
        with self.assertRaises(ValueError):self.catalog.resolve('pad',rows[0]['choice'])
        self.rpc.rows.clear()
        with self.assertRaises(ValueError):self.catalog.resolve('pad',rows[1]['choice'])
    def test_page_tokens_cannot_be_used_to_open_threads(self):
        self.rpc.page_size=1
        for i in range(14):self.rpc.add(str(i))
        page=self.catalog.list('pad','none')
        self.assertTrue(page['more'])
        with self.assertRaises(ValueError):self.catalog.resolve('pad',page['more'])
        with self.assertRaises(ValueError):self.catalog.list('another','none',page['more'])
        extra=self.catalog.list('pad','none',page['more'])
        self.assertNotEqual(page['rows'][0]['title'],extra['rows'][0]['title'])

    def test_question_fork_inheriting_the_original_title_stays_private_after_restart(self):
        # thread/list does not reliably include forkedFromId, and legitimate
        # branches by the user are still valid targets.
        parent=self.rpc.add()
        child=self.rpc.add()
        user_branch=self.rpc.add(title='我的分支',forkedFromId=parent['id'])
        root=self.home/'desk'
        self.enterContext(patch.dict(os.environ,CODEX_HOME=str(self.home)))
        desks=server.Workspaces(parent['id'],root)
        desks.vscode.rpc=lambda:self.rpc
        old=desks.vscode.list('pad',parent['id'])['rows'][1]['choice']
        rpc=Mock()
        rpc.call.return_value={'thread':dict(child,forkedFromId=parent['id'])}
        desks.get(parent['id']).adapter._fork(rpc,parent)
        with self.assertRaises(ValueError):desks.vscode.resolve('pad',old)
        reopened=server.Workspaces(parent['id'],root)
        reopened.vscode.rpc=lambda:self.rpc
        page=reopened.vscode.list('pad',parent['id'])['rows']
        self.assertEqual([r['title'] for r in page],[parent['name'],user_branch['name']])


class PickerHTTPTests(unittest.TestCase):
    req=test_service.TestService.req
    tearDown=test_service.TestService.tearDown
    def setUp(self):
        test_service.TestService.setUp(self)
        self.rpc=Index(Path(self.tmp.name))
        self.row=self.rpc.add()
        self.target=self.row['id']
        server.desks.vscode=VSCodeCatalog(lambda:self.rpc,Path(self.tmp.name))
        self.body=dict(threadId=self.home)
        self.browse='/api/vscode/list?thread='+self.home
        self.choose='/api/vscode/select?thread='+self.home
    def test_picker_requires_pairing_valid_selection_and_current_workspace(self):
        self.assertEqual(self.req(self.browse,self.body,headers={'Cookie':''})[0],401)
        self.assertEqual(self.req(self.browse,self.body,headers={'Origin':'https://elsewhere'})[0],403)
        self.assertEqual(self.req(self.browse,dict(threadId=self.target))[0],409)
        with patch('server.desktop_thread',side_effect=AssertionError('must not consult Mac desktop')):
            status,data,headers=self.req(self.browse,self.body)
            self.assertEqual(status,200)
            self.assertEqual(headers['Cache-Control'],'no-store')
            choice=data['rows'][0]['choice']
            self.assertEqual(self.req(self.choose,dict(self.body,choice=self.target))[0],409)
            self.assertEqual(self.req('/api/history?thread='+self.target)[0],403)
            body=dict(self.body,choice=choice)
            status,result,_=self.req(self.choose,body)
            self.assertEqual(status,200)
            self.assertEqual(result['threadId'],self.target)
            self.assertIn('history',result)
            cached=self.req(self.choose,dict(body,cached=[result['tag']]))[1]
            self.assertNotIn('history',cached)
            self.assertEqual(self.req('/api/history?thread='+self.target)[0],200)
            self.assertTrue(all(c['includedThreadIds']==[self.target] for c in self.rpc.calls[1:]))
    def test_lost_source_after_history_does_not_grant(self):
        choice=self.req(self.browse,self.body)[1]['rows'][0]['choice']
        def disappear():
            self.rpc.rows.clear()
            return dict(title='gone',messages=[dict(text='test')])
        with patch.object(server.desks.get(self.target).adapter,'history',side_effect=disappear):
            self.assertEqual(self.req(self.choose,dict(self.body,choice=choice))[0],409)
        self.assertEqual(self.req('/api/history?thread='+self.target)[0],403)
        self.assertEqual(self.req('/api/history?thread='+self.home)[0],200)
