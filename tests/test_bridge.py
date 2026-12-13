import base64
import hashlib
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

from bridge import Bridge, BridgeError, _RpcError, _build_input, _rollout_images, _answer


class BridgeTests(unittest.TestCase):
    def test_batch_groups_notes_with_their_drawings_and_omits_anchor_metadata(self):
        image = 'data:image/png;base64,' + base64.b64encode(b'\x89PNG\r\n\x1a\n').decode()
        second_image = image.replace('data:image/png', 'data:image/jpeg')
        result = _build_input([
            {'id':'private-note-a','index':9,'messageId':'source-1',
             'spans':[{'start':23,'end':37,'text':'第一段唯一的标题内容'}],
             'quote':'第一段唯一的标题内容', 'context':'前文背景：第一段唯一的标题内容。',
             'text':'改这里', 'images':[image]},
            {'id':'private-note-b', 'quote':'第二段', 'messageId':'source-2', 'text':'再看看'},
            {'id':'private-note-c','index':11,'messageId':'source-1','quote':'下方流程需核实',
             'text':'核对图示', 'images':[second_image]},
        ], False, summary='先处理结构', round=3)
        message = '\n'.join(item['text'] for item in result if item['type'] == 'text')
        self.assertTrue(message.startswith('总说明'))
        self.assertLess(message.index('先处理结构'), message.index('批注 9'))
        self.assertIn('第 3 轮批注', message)
        self.assertLess(message.index('改这里'), message.index('核对图示'))
        self.assertLess(message.index('核对图示'), message.index('再看看'))
        self.assertEqual(message.count('同一原消息'), 1)
        self.assertIn('第一段唯一的标题内容', message)
        for field in ('private-note', 'source-1', 'source-2', '前文背景', '"start"', 'UTF-16'):
            self.assertNotIn(field, message)
        drawings = [(result[i - 1]['text'], item['url'])
                    for i, item in enumerate(result) if item['type'] == 'image']
        self.assertEqual([url for _, url in drawings], [image, second_image])
        self.assertIn('改这里', drawings[0][0])
        self.assertIn('核对图示', drawings[1][0])

    def test_context_is_capped_around_a_legacy_ambiguous_anchor(self):
        context = '无关' * 225 + '特定章节：是，先校验文件。' + '后续' * 225
        result = _build_input([
            {'id':'a','quote':'是','context':context,'text':'改成否',
             'spans':[{'start':700,'end':701,'text':'是'}]},
        ], False)
        message = '\n'.join(item['text'] for item in result)
        self.assertIn('特定章节：是，先校验文件', message)
        self.assertLess(len(message), 250)
        self.assertNotIn('后续' * 50, message)

    def test_compact_context_can_identify_a_repeated_quote_in_the_source(self):
        result = _build_input([
            {'id':'a','quote':'重复使用的引文', 'context':'图表部分：重复使用的引文',
             'contextNeeded':True,'text':'这里保留'},
        ], False)
        self.assertIn('图表部分', '\n'.join(item['text'] for item in result))

    def test_legacy_batch_receipt_is_returned_without_contacting_codex(self):
        with tempfile.TemporaryDirectory() as tmp:
            bridge = Bridge('00000000-0000-4000-8000-000000000001', tmp)
            old_content = [
                {'type':'text','text':'我在会话中留下了 1 条批注，请结合各自的原文和附图处理。','text_elements':[]},
                {'type':'text','text':'批注 1（编号 old）\n我的批注：旧意见','text_elements':[]},
            ]
            old_digest = hashlib.sha256(json.dumps(old_content,sort_keys=True).encode()).hexdigest()
            receipt = {'status':'queued','queueId':'legacy-queue','clientId':'legacy-client'}
            for job, state in [('completed', {'result':receipt}), ('sending', {})]:
                with bridge._journal(job) as (stored, save):
                    stored.update(digest=old_digest, question=False, dispatching=True, **state)
                    save()
            with patch('bridge._RPC', side_effect=AssertionError('should not dispatch')):
                notes = [{'id':'old','text':'旧意见'}]
                self.assertEqual(bridge.submit('completed',notes,round=1), receipt)
                with self.assertRaises(BridgeError) as uncertain:
                    bridge.submit('sending',notes,round=2)
                self.assertTrue(uncertain.exception.uncertain)
                self.assertEqual(uncertain.exception.code,'delivery_unknown')
                with self.assertRaises(BridgeError) as conflict:
                    bridge.submit('completed',[{'id':'old','text':'替换过的意见'}],round=1)
                self.assertEqual(conflict.exception.code,'id_conflict')

    def test_legacy_in_progress_question_resumes_the_existing_turn(self):
        with tempfile.TemporaryDirectory() as tmp:
            bridge = Bridge('00000000-0000-4000-8000-000000000001', tmp)
            old_content = [
                {'type':'text','text':'请回答下面的问题，结合原会话、圈选内容及附图。','text_elements':[]},
                {'type':'text','text':'批注 1（编号 old）\n我的批注：旧问题','text_elements':[]},
            ]
            old_digest = hashlib.sha256(json.dumps(old_content,sort_keys=True).encode()).hexdigest()
            with bridge._journal('existing-question') as (stored, save):
                stored.update(digest=old_digest,question=True,dispatching=True,
                              turn='old-turn',target='existing-child',mode='side_chat')
                save()
            rpc = Mock()
            rpc.call.return_value = {'thread':{'id':'existing-child'}}
            rpc.pages.return_value = iter([
                {'id':'old-turn','status':'completed','items':[
                    {'type':'agentMessage','phase':'final_answer','text':'旧问题的答复'}
                ]}
            ])
            with patch('bridge._RPC') as transport:
                transport.return_value.__enter__.return_value = rpc
                outcome = bridge.submit('existing-question',[{'id':'old','text':'旧问题'}],True)
            self.assertEqual((outcome['turnId'],outcome['answer']),('old-turn','旧问题的答复'))
            rpc.call.assert_called_once_with('thread/read',{'threadId':'existing-child'})

    def test_answer_prefers_final_over_progress(self):
        turn = {'status':'completed','items':[
            {'type':'agentMessage','phase':'commentary','text':'working'},
            {'type':'agentMessage','phase':'final_answer','text':'done'}
        ]}
        self.assertEqual(_answer(turn),'done')

    def test_interrupted_question_is_not_a_success(self):
        with self.assertRaises(BridgeError):
            _answer({'status':'interrupted','items':[]})

    def test_busy_writer_uses_a_real_read_only_fork(self):
        with tempfile.TemporaryDirectory() as tmp:
            source = '00000000-0000-4000-8000-000000000001'
            child = {'id':'child','forkedFromId':source,'attachedToThreadId':None}
            rpc = Mock()
            rpc.call.side_effect = [_RpcError('thread/fork',{'message':'already has an active writer'}),
                                    {'thread':child}]
            self.assertEqual(Bridge(source,tmp)._fork(rpc,{'historyMode':'paginated'}),child)
            methods = [c.args[0] for c in rpc.call.call_args_list]
            self.assertEqual(methods,['thread/fork','thread/fork'])
            self.assertEqual(rpc.call.call_args.args[1]['sandbox'],'read-only')
            self.assertNotIn('attachToSource',rpc.call.call_args.args[1])

    def test_image_recovery_requires_identical_source_path(self):
        with tempfile.TemporaryDirectory() as temp:
            f = Path(temp) / 'rollout.jsonl'
            content = [{'type':'input_text','text':'<image name=[Image #1] path="/old/p.png">'},
                       {'type':'input_image','image_url':'data:image/png;base64,AAAA'}]
            f.write_text(json.dumps({'type':'response_item','payload':{'role':'user','content':content}}))
            self.assertEqual(_rollout_images(f, {'/old/p.png','/other/p.png'}),
                             {'/old/p.png':'data:image/png;base64,AAAA'})

class LocatorTests(unittest.TestCase):
    def test_item_and_section_resolve_against_original_markdown(self):
        source = '## 旧版\n1. 重复项\n\n## 新版\n1. **重复项**\n   这一行不需要重发。\n2. 其他项\n\n## 结束'
        messages = [{'id':'r','role':'assistant','text':source}]
        notes = [
            dict(messageId='r', quote='重复项', text='改掉这一项',
                 locator=dict(kind='item',label='1.',heading='新版',sample='重复项'), images=[]),
            dict(messageId='r', quote='新版', text='保留章节结构',
                 locator=dict(kind='section',label='',heading='',sample='新版'), images=[])]
        output = ''.join(v['text'] for v in _build_input(notes,False,messages=messages))
        self.assertIn('第5行',output)
        self.assertIn('整项',output)
        self.assertIn('第4行',output)
        self.assertIn('整节',output)
        self.assertNotIn('不需要重发',output)
        self.assertEqual(output.count('重复项'),1)
        self.assertNotIn('附近原文',output)

    def test_unresolved_location_does_not_guess(self):
        note = dict(messageId='m',quote='是',context='图表：「是」',contextNeeded=True,
                    locator=dict(kind='text',sample='是',label='',heading=''))
        for source in ('是\n是','已变更'):
            out = _build_input([note],True,messages=[dict(id='m',role='assistant',text=source)])
            msg = ''.join(v['text'] for v in out)
            self.assertIn('图表',msg)
            self.assertNotIn('第1行',msg)

    def test_rollout_wakes_on_complete_visible_records_only(self):
        from bridge import RolloutTail
        with tempfile.TemporaryDirectory() as d:
            file = Path(d)/'x.jsonl'
            file.write_text('historical data\n')
            tail = RolloutTail(file)
            def add(record):
                with file.open('ab') as f: f.write(record)
                return tail.changed()
            self.assertFalse(add(b'{"type":"response_item","payload":{"type":"message","role":"assistant","phase":"commentary"}}\n'))
            self.assertFalse(add(b'{"type":"response_item","payload":{"type":"message","role":"us'))
            self.assertTrue(add(b'er"}}\n'))
            self.assertFalse(add(b'{"type":"event_msg","payload":{"type":"token_count"}}\n'))
            self.assertTrue(add(b'{"type":"event_msg","payload":{"type":"task_complete"}}\n'))
            self.assertFalse(tail.changed())
            file.write_text('')
            self.assertTrue(tail.changed())

    def test_ambiguous_word_on_one_line_keeps_its_short_context(self):
        note = dict(messageId='m',quote='保留',context='第二列「保留」',contextNeeded=True,
                    locator=dict(kind='text',sample='第二列保留',label='',heading=''))
        source = '第一列保留，第二列保留'
        out = _build_input([note],False,messages=[dict(id='m',role='assistant',text=source)])
        self.assertIn('第二列',''.join(v['text'] for v in out))

    def test_native_events_ignore_progress_and_other_threads(self):
        from bridge import _visible_event
        self.assertTrue(_visible_event('turn/completed',{'threadId':'a'},'a'))
        self.assertFalse(_visible_event('turn/completed',{'threadId':'b'},'a'))
        self.assertTrue(_visible_event('item/started',{'threadId':'a','item':{'type':'userMessage'}},'a'))
        self.assertFalse(_visible_event('item/completed',{'threadId':'a','item':{
            'type':'agentMessage','phase':'commentary'}},'a'))
