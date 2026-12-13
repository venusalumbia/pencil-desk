"""Codex may claim a queued message *before* publishing its active status."""
import tempfile
import unittest
from unittest.mock import patch
from uuid import uuid4

from bridge import Bridge, _RpcError


class Server:
    def __init__(self, snapshots, busy=0):
        self.snapshots = iter(snapshots)
        self.head = [dict(id="q", clientUserMessageId="mine")]
        self.busy = busy
        self.resumes = self.reads = 0
        self.seen = []
        self.started = []
        self.explicit = False

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        pass

    def call(self, method, params):
        def state(status):
            return dict(thread=dict(id=params['threadId'], status=dict(type=status)))
        if method == 'thread/queue/list':
            return dict(data=list(self.head))
        if method == 'thread/resume':
            self.resumes += 1
            if self.busy:
                self.busy -= 1
                raise _RpcError(method, dict(message='already has an active writer'))
            if not self.explicit:
                self.head.clear()
            return state('idle')
        if method == 'thread/read':
            self.reads += 1
            status, self.latest = next(self.snapshots, ('idle', ['mine']))
            return state(status)
        if method == 'thread/turns/list':
            self.seen.append(self.latest)
            return dict(data=[dict(id=cid, status='interrupted' if cid=='starting' else 'completed',
                                   completedAt=None if cid=='starting' else 1,
                                   items=[dict(type='userMessage',clientId='mine' if cid=='starting' else cid)])
                              for cid in self.latest])
        if method == 'thread/queue/start':
            self.started.append(params['queuedSubmissionId'])
            self.head.clear()
            return dict(turn=dict(id='started'))
        raise AssertionError(method)

    def wait_completed(self, thread, turn_id, timeout):
        assert turn_id=='started'
        self.seen.append(['explicit'])


class ConsumerTests(unittest.TestCase):
    def run_consumer(self, rpc, *args):
        with tempfile.TemporaryDirectory() as tmp, patch('bridge._RPC',return_value=rpc), \
                patch('bridge.time.sleep') as sleep:
            Bridge(str(uuid4()),tmp)._keep_consumer(*args)
            self.assertLess(sleep.call_count,20)

    def test_empty_queue_and_initial_idle_are_not_a_completion(self):
        # Reproduced with both the desktop and the VS Code bundled app servers.
        rpc=Server([('idle',['previous']), ('idle',['starting']), ('active',[]), ('idle',['mine'])])
        self.run_consumer(rpc)
        self.assertIn(['mine'],rpc.seen)
        self.assertEqual(rpc.started,[])

    def test_fast_turn_finishes_before_first_status_read(self):
        rpc=Server([('idle',['mine'])])
        self.run_consumer(rpc)
        self.assertEqual(rpc.seen,[['mine']])
        self.assertEqual(rpc.started,[])

    def test_queue_can_omit_client_id_but_the_accepted_submission_has_it(self):
        rpc=Server([('idle',[]), ('active',[]), ('idle',['mine'])])
        rpc.head=[dict(id='q')]
        self.run_consumer(rpc,dict(queueId='q',clientId='mine'))
        self.assertIn(['mine'],rpc.seen)

    def test_two_auto_claims_wait_for_both_answers(self):
        rpc=Server([('idle',['mine']), ('active',[]), ('idle',['next','mine'])])
        rpc.head.append(dict(id='q2',clientUserMessageId='next'))
        self.run_consumer(rpc)
        self.assertEqual(rpc.seen,[['mine'],['next','mine']])
        self.assertEqual(rpc.started,[])

    def test_busy_editor_draining_its_queue_needs_no_further_action(self):
        rpc=Server([],busy=1)
        original=rpc.call
        def drained(method,params):
            if method=='thread/resume':
                rpc.head.clear()
            return original(method,params)
        rpc.call=drained
        self.run_consumer(rpc)
        self.assertEqual(rpc.resumes,1)
        self.assertFalse(rpc.seen or rpc.started)

    def test_temporary_history_error_after_claim_keeps_writer_alive(self):
        rpc=Server([('idle',[]),('active',[]),('idle',['mine'])])
        original=rpc.call
        def transient(method,params):
            if method=='thread/turns/list' and rpc.reads==1:
                raise _RpcError(method,dict(message='temporarily unavailable'))
            return original(method,params)
        rpc.call=transient
        self.run_consumer(rpc)
        self.assertIn(['mine'],rpc.seen)

    def test_owner_exits_before_consuming_then_resume_once_available(self):
        rpc=Server([('idle',['mine'])],busy=1)
        self.run_consumer(rpc)
        self.assertEqual(rpc.resumes,2)
        self.assertEqual(rpc.seen,[['mine']])

    def test_already_claimed_by_editor_does_not_take_over(self):
        rpc=Server([])
        rpc.head.clear()
        self.run_consumer(rpc)
        self.assertEqual(rpc.resumes,0)

    def test_removed_submission_never_resumes_just_for_an_unrelated_queue(self):
        rpc=Server([])
        self.run_consumer(rpc,dict(queueId='removed',clientId='not-mine'))
        self.assertEqual(rpc.resumes,0)

    def test_selected_message_can_be_on_the_second_page(self):
        rpc=Server([('idle',['first','mine'])])
        original=rpc.call
        def paged(method,params):
            if method=='thread/queue/list' and rpc.head and not params.get('cursor'):
                return dict(data=[dict(id='first',clientUserMessageId='first')],nextCursor='again')
            return original(method,params)
        rpc.call=paged
        self.run_consumer(rpc,dict(queueId='q',clientId='mine'))
        self.assertEqual(rpc.seen,[['first','mine']])

    def test_disappeared_input_has_bounded_idle_wait_and_is_never_replayed(self):
        rpc=Server([('idle',['old'])]*8)
        with patch('bridge.time.monotonic',side_effect=[0,6,16]):
            self.run_consumer(rpc)
        self.assertEqual(rpc.reads,3)
        self.assertFalse(rpc.started)

    def test_older_server_needs_explicit_start(self):
        rpc=Server([('idle',['previous']), ('idle',['mine'])])
        rpc.explicit=True
        self.run_consumer(rpc)
        self.assertEqual(rpc.started,['q'])
        self.assertIn(['explicit'],rpc.seen)
