import os
from pathlib import Path
import socket
import tempfile
import unittest
from unittest.mock import Mock, MagicMock, patch
from uuid import uuid4

import desktop_link as desktop
from bridge import Bridge, BridgeError, submission_channel


class DesktopLinkTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(dir='/tmp')
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        env = patch.dict(os.environ, CODEX_HOME=str(self.root), PENCIL_CODEX_SOCKET='')
        env.start()
        self.addCleanup(env.stop)

    def test_only_private_named_sockets_and_same_home(self):
        official = self.root/'app-server-control'
        official.mkdir(mode=0o700)
        target = self.root/'real.sock'
        path = official/'app-server-control.sock'
        path.symlink_to(target)
        self.assertEqual(desktop.candidates(), [])
        with socket.socket(socket.AF_UNIX) as listener:
            listener.bind(str(target))
            self.assertEqual(desktop.candidates(), [path])
            official.chmod(0o755)
            self.assertEqual(desktop.candidates(), [])
            official.chmod(0o700)
            self.root.chmod(0o755)
            self.assertEqual(desktop.candidates(), [])
        self.assertTrue(desktop.same_home(dict(codexHome=str(self.root))))
        self.assertFalse(desktop.same_home(dict(codexHome=str(self.root/'other'))))
        self.assertFalse(desktop.same_home({}))

    def test_only_load_probe_and_exact_owner_even_on_second_page(self):
        a, b = Mock(), Mock()
        a.call.return_value = {'data':['wrong']}
        b.call.side_effect = [{'data':['different'], 'nextCursor':'next'}, {'data':['right']},{'data':[]}]
        with patch('desktop_link.compatibility',return_value={'allowed':True}), \
             patch('desktop_link.candidates',return_value=['a','b']), \
             patch('bridge._RPC',side_effect=[a,b]):
            with submission_channel('right',('desktop',)) as client:
                self.assertIs(client,b)
                self.assertFalse(client.probing)
            self.assertEqual([c.args for c in b.call.call_args_list],
                             [('thread/loaded/list',{}), ('thread/loaded/list',{'cursor':'next'}),
                              ('thread/queue/list',{'threadId':'right','limit':1})])
            a.close.assert_called_once()
            b.close.assert_called_once()

    def test_malformed_cursor_falls_back_before_submission(self):
        bad, normal = Mock(), MagicMock()
        bad.call.return_value = {'data':[], 'nextCursor':'repeat'}
        with patch('desktop_link.compatibility',return_value={'allowed':True}), \
             patch('desktop_link.candidates',return_value=['a']), \
             patch('bridge._RPC',side_effect=[bad,normal]):
            with submission_channel('right',('desktop',)) as client:
                self.assertIs(client,normal.__enter__.return_value)
            self.assertEqual(bad.call.call_count,2)

    def test_ack_loss_preserves_journal_and_does_not_fall_back(self):
        thread,job=str(uuid4()),str(uuid4())
        adapter=Bridge(thread,self.root/'data')
        owner=Mock()
        owner.call.side_effect=[{'data':[thread]},{'data':[]},BridgeError('transport','lost ack')]
        note=[dict(id='a',index=1,text='one batch',quote='abc')]
        with patch('desktop_link.compatibility',return_value={'allowed':True}), \
             patch('desktop_link.candidates',return_value=['endpoint']), \
             patch('bridge._RPC',return_value=owner) as factory:
            with self.assertRaises(BridgeError) as first:
                adapter.submit(job,note,accelerators=("desktop",))
            self.assertTrue(first.exception.uncertain)
            with self.assertRaises(BridgeError) as second:
                adapter.submit(job,note,accelerators=("desktop",))
            self.assertEqual(second.exception.code,'delivery_unknown')
            factory.assert_called_once()
            self.assertEqual([c.args[0] for c in owner.call.call_args_list],
                             ['thread/loaded/list','thread/queue/list','thread/queue/add'])

    def test_launch_is_local_one_shot_and_never_forces_another_instance(self):
        env=dict(os.environ)
        command=desktop.gui_command('/Applications/ChatGPT.app',self.root/'d-test.sock')
        self.assertEqual(command[:3],['/usr/bin/open','-W','--env'])
        self.assertNotIn('-n',command)
        self.assertEqual(command[3],f'CODEX_APP_SERVER_WS_URL=ws+unix://localhost{self.root}/d-test.sock:/rpc')
        self.assertEqual(env,dict(os.environ))
        with self.assertRaises(RuntimeError):
            desktop.gui_command('app',self.root/'invalid:path')
        with patch('desktop_link.installation',return_value=('app','binary')), \
             patch('desktop_link.running',return_value=True),patch('desktop_link.serve') as start, \
             patch('desktop_link.os.umask'):
            with self.assertRaisesRegex(RuntimeError,'⌘Q'):
                desktop.session(Mock())
            start.assert_not_called()

    def test_idle_requires_an_empty_queue_and_no_active_turn(self):
        for state, queue, expected in [('active',[],False),('idle',['batch'],False),('idle',[],True)]:
            rpc=Mock()
            rpc.call.side_effect=[{'data':['t']},{'thread':{'status':{'type':state}}},{'data':queue}]
            self.assertEqual(desktop.check_idle(rpc),expected)
