import hashlib
import os
from pathlib import Path
import re
import subprocess
import tempfile
import unittest
from bridge import Bridge
from server import check_notes

THREAD = '00000000-0000-4000-8000-000000000001'
SOURCE = '😀重复\n## 测试\n**重复** 与 重复\n### 下级\n原文内容\n## 后文'
VERSION = hashlib.sha256(SOURCE.encode()).hexdigest()


class References(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.folder = self.home / 'Library/Application Support/PencilDesk' / THREAD
        self.bridge = Bridge(THREAD, self.folder)
        self.bridge.sources = [dict(id='m', role='assistant', turnId='turn', text=SOURCE)]
        self.note = dict(id='n1', messageId='m', quote='测试', text='解释一下', index=2,
                         locator=dict(kind='section',sample='测试'),
                         sourceRef=dict(version=VERSION,ranges=[[5,34]]))

    def prompt(self, *notes, question=False):
        content = self.bridge.prepare('job',list(notes),question,round=3)
        return ''.join(part.get('text','') for part in content)

    def read(self,prompt,*args,thread=THREAD):
        key = re.search(r'read_note.py[\'"]? (\d+)',prompt)[1]
        return subprocess.run(['python3',str(Path(__file__).resolve().parents[1]/'read_note.py'),key,*args],
                              env=dict(os.environ,HOME=str(self.home),CODEX_THREAD_ID=thread),
                              capture_output=True,text=True)

    def test_bound_reader_survives_restart_and_limits_scope(self):
        msg = self.prompt(self.note)
        self.assertNotIn('原文内容',msg)
        self.assertNotIn('turn',msg)
        self.assertIn('整节',msg)
        self.bridge.sources = ()
        result = self.read(msg,'2')
        self.assertEqual(result.returncode,0,result.stderr)
        self.assertIn('### 下级\n原文内容',result.stdout)
        self.assertNotIn('后文',result.stdout)
        self.assertNotEqual(self.read(msg,'2',thread=THREAD[:-1]+'2').returncode,0)
        self.assertNotEqual(self.read(msg,'1').returncode,0)

    def test_question_has_bounded_inline_context_no_command(self):
        msg = self.prompt(self.note,question=True)
        self.assertIn('原文内容',msg)
        self.assertNotIn('后文',msg)
        self.assertNotIn('read_note',msg)

    def test_multiple_ranges_utf16_and_page_limit(self):
        source = '😀甲乙丙丁' + '慢'*2050 + '终点'
        self.bridge.sources[0]['text'] = source
        version = hashlib.sha256(source.encode()).hexdigest()
        n = dict(self.note,quote='甲丙',locator=dict(kind='text'),sourceRef=dict(version=version,ranges=[[2,3],[4,5]]))
        long = dict(self.note,index=3,quote='慢',sourceRef=dict(version=version,ranges=[[6,2058]]))
        msg = self.prompt(n,long)
        self.assertEqual(msg.count('read_note.py'),1)
        excerpt = self.read(msg,'2').stdout
        self.assertIn('甲',excerpt)
        self.assertIn('丙',excerpt)
        self.assertNotIn('乙',excerpt)
        page = self.read(msg,'3').stdout
        self.assertLessEqual(len(page),1100)
        self.assertNotIn('终点',page)
        self.assertIn('终点',self.read(msg,'3','--page','3').stdout)
        self.assertLess(len(self.prompt(long,question=True)),520)

    def test_stale_and_invalid_selection_fail_closed(self):
        for version, ranges in [('0'*64,[[5,34]]),(VERSION,[[1,3]]),(VERSION,[[5,600]])]:
            n = dict(self.note,sourceRef=dict(version=version,ranges=ranges))
            msg = self.prompt(n)
            self.assertNotIn('read_note.py',msg)
            self.assertNotIn('第2行',msg)
            self.assertIn('测试',msg)

    def test_bad_wire_offsets(self):
        for ranges in [[],[[False,1]],[[2,1]],[[2,4],[3,4]],[[1,2]]*129]:
            n=dict(self.note,sourceRef=dict(version=VERSION,ranges=ranges))
            with self.assertRaises(ValueError):
                check_notes(dict(kind='batch',notes=[n]))

    def test_correct_version_but_wrong_text_does_not_create_a_reference(self):
        note = dict(self.note,quote='完全不同的文字',locator=dict(kind='text'))
        self.assertNotIn('read_note.py',self.prompt(note))

    def test_repeated_word_gets_distinguishing_context(self):
        source = '第一处重复，第二处重复。'
        self.bridge.sources[0]['text'] = source
        note = dict(self.note,quote='重复',locator=dict(kind='text'),
                    sourceRef=dict(version=hashlib.sha256(source.encode()).hexdigest(),ranges=[[9,11]]))
        prompt = self.prompt(note)
        self.assertIn('第二处',self.read(prompt).stdout)
        self.assertIn('第二处',self.prompt(note,question=True))

    def test_snapshots_are_deduplicated_and_rechecked(self):
        import sqlite3
        msg = self.prompt(self.note,dict(self.note,index=4))
        with sqlite3.connect(self.folder/'references.sqlite3') as db:
            self.assertEqual(db.execute('SELECT count(*) FROM sources').fetchone()[0],1)
            db.execute("UPDATE sources SET body='错误版本'")
        self.assertNotEqual(self.read(msg,'2').returncode,0)

    def test_formatting_is_not_an_omission(self):
        source = '批注**文字**与其它内容'
        self.bridge.sources[0]['text'] = source
        n = dict(self.note,quote='批注文字内容',locator=dict(kind='text'),
                 sourceRef=dict(version=hashlib.sha256(source.encode()).hexdigest(),
                                ranges=[[0,2],[4,6],[11,13]]))
        self.assertIn('批注文字 … 内容',self.read(self.prompt(n)).stdout)
        self.assertIn('批注文字 … 内容',self.prompt(n,question=True))

    def test_main_submission_contains_runnable_command_only_once(self):
        from unittest.mock import patch
        with patch('bridge._RPC') as transport, patch.object(self.bridge,'_keep_consumer'):
            rpc = transport.return_value.__enter__.return_value
            rpc.call.return_value = {'queuedSubmission':{'id':'q'}}
            self.bridge.submit('job',[self.note,dict(self.note,index=3)],round=3)
            method,params = rpc.call.call_args.args
            self.assertEqual(method,'thread/queue/add')
            prompt = ''.join(p['text'] for p in params['input'])
            self.assertEqual(prompt.count('read_note.py'),1)
            self.assertIn('原文内容',self.read(prompt,'3').stdout)

    def test_group_spans_messages_and_merges_overlapping_references(self):
        extra = '第一行\n第二行\n第三行\n不该包含'
        self.bridge.sources.append(dict(id='other',role='assistant',turnId='two',text=extra))
        digest = hashlib.sha256(extra.encode()).hexdigest()
        target = dict(messageId='other',quote='第一行',locator={'kind':'lines'},
                      sourceRef=dict(version=digest,ranges=[[0,11]]))
        n = dict(self.note,targets=[self.note,target,
                 dict(target,quote='第二行',sourceRef=dict(version=digest,ranges=[[4,7]]))])
        check_notes(dict(kind='batch',notes=[n]))
        msg = self.prompt(n)
        self.assertNotIn('第三行',msg)
        self.assertIn('第一行',msg)
        self.assertEqual(msg.count('解释一下'),1)
        out = self.read(msg,'2').stdout
        self.assertIn('原文内容',out)
        self.assertEqual(out.count('第二行'),1)
        self.assertIn('第三行',out)
        self.assertNotIn('不该包含',out)
        self.assertIn('第三行',self.prompt(n,question=True))
        target['sourceRef']['ranges'] = [[7,4]]
        with self.assertRaises(ValueError):
            check_notes(dict(kind='batch',notes=[n]))

    def test_group_preserves_unindexed_quotes_in_fallback_and_questions(self):
        other = dict(messageId='old',quote='另一处文字')
        n = dict(self.note,targets=[self.note,other])
        self.assertIn('另一处文字',self.prompt(n,question=True))
        self.bridge.sources = []
        msg = self.prompt(n)
        self.assertIn('另一处文字',msg)
        self.assertIn('测试',msg)
        self.assertNotIn('read_note.py',msg)

    def test_free_ink_keeps_intent_once_and_reuses_index(self):
        n = dict(id='free',freeInk=True,index=1,text='自由标画：✓ 采纳「测试」',
                 targets=[dict(self.note,intent='accept')])
        check_notes(dict(kind='batch',notes=[n]))
        prompt = self.prompt(n)
        self.assertEqual(prompt.count('测试'),1)
        self.assertEqual(prompt.count('采纳'),1)
        self.assertNotIn('多处',prompt)
        self.assertIn('原文内容',self.read(prompt,'1').stdout)
