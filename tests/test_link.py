import os
from pathlib import Path
import socket
import tempfile
from unittest import TestCase
from unittest.mock import patch,Mock,MagicMock
import vscode_link
from bridge import Bridge, BridgeError, submission_channel


class LinkTests(TestCase):
    def test_only_local_stdio_can_be_upgraded(self):
        parse=vscode_link.server_args
        self.assertEqual(parse(['app-server','--stdio']),['app-server'])
        self.assertEqual(parse(['app-server','--listen','stdio://','--analytics-default-enabled']),
                         ['app-server','--analytics-default-enabled'])
        for args in (['--version'],['app-server','--listen','unix://'],['app-server','proxy'],
                     ['app-server','generate-ts'],['app-server','--startup-oauth']):
            self.assertIsNone(parse(args))

    def test_socket_directory_must_be_private_and_not_symlinked(self):
        with tempfile.TemporaryDirectory(dir='/tmp') as root,patch.dict(os.environ,CODEX_HOME=root):
            folder=vscode_link.private_dir(True)
            with socket.socket(socket.AF_UNIX) as s:
                s.bind(str(folder/'v-123.sock'))
                self.assertEqual(list(vscode_link.candidates()),[folder/'v-123.sock'])
                folder.chmod(0o755)
                self.assertEqual(list(vscode_link.candidates()),[])
                folder.rename(Path(root)/'moved')
                folder.symlink_to(Path(root)/'moved')
                self.assertEqual(list(vscode_link.candidates()),[])

    def test_only_reachable_owner_and_no_retry_after_delivery_attempt(self):
        missing,unrelated,owner=Mock(),Mock(),Mock()
        missing.call.side_effect=BridgeError('transport','closed')
        unrelated.call.return_value={'data':['other']}
        owner.call.return_value={'data':['target']}
        with patch('bridge.vscode_link.compatibility',return_value={'allowed':True}), \
             patch('bridge.vscode_link.candidates',return_value=['a','b','c']), \
             patch('bridge._RPC',side_effect=[missing,unrelated,owner]) as factory:
            with self.assertRaises(BridgeError):
                with submission_channel('target',('vscode',)) as rpc:
                    self.assertIs(rpc,owner)
                    raise BridgeError('transport','unknown receipt')
            self.assertEqual(factory.call_count,3)
            for x in (missing,unrelated,owner):
                x.close.assert_called_once()

    def test_unavailable_link_falls_back_before_sending(self):
        with patch('bridge.vscode_link.compatibility',return_value={'allowed':True}), \
             patch('bridge.vscode_link.candidates',return_value=['dead']), \
             patch('bridge._RPC',side_effect=[BridgeError('transport','closed'),MagicMock()]) as factory:
            with submission_channel('target',('vscode',)) as rpc:
                self.assertTrue(rpc)
            self.assertEqual(factory.call_count,2)
