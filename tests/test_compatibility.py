"""No real launcher, editor settings or model is used here."""
import json
from pathlib import Path
import plistlib
import tempfile
from unittest import TestCase
from unittest.mock import patch, MagicMock, Mock
from uuid import uuid4

from bridge import Bridge, BridgeError, submission_channel
import desktop_link
import vscode_link


class CompatibilityTests(TestCase):
    def setUp(self):
        t = tempfile.TemporaryDirectory()
        self.addCleanup(t.cleanup)
        self.root = Path(t.name)

    def test_unknown_build_or_cli_never_launches(self):
        app = self.root/'Demo.app'
        folder = app/'Contents/Resources/codex-cli'
        folder.mkdir(parents=True)
        info = app/'Contents/Info.plist'
        package = folder/'codex-package.json'
        for build, version, allowed in [('40556','0.177.4',True), ('40557','0.177.4',False),
                                         ('40556','0.178.0',False)]:
            info.write_bytes(plistlib.dumps(dict(CFBundleIdentifier='com.openai.codex',
                CFBundleShortVersionString='26.1209.41427',CFBundleVersion=build)))
            package.write_text(json.dumps(dict(version=version)))
            self.assertEqual(desktop_link.compatibility(app)['allowed'],allowed)
        with patch.object(desktop_link,'installation',return_value=(app,'cli')), \
             patch.object(desktop_link,'running',return_value=False), \
             patch('desktop_link.os.umask'),patch('desktop_link.serve') as launch:
            with self.assertRaisesRegex(RuntimeError,'已暂停'):
                desktop_link.session(Mock())
            launch.assert_not_called()
        info.write_bytes(b'broken')
        self.assertFalse(desktop_link.compatibility(app)['allowed'])

    def test_extension_update_passes_original_arguments_to_official_cli(self):
        binary=str(self.root/'bin/macos-aarch64/codex')
        meta=self.root/'package.json'
        meta.write_text(json.dumps(dict(publisher='openai',name='chatgpt',version='99.0')))
        with patch('vscode_link.os.execv',side_effect=SystemExit) as execute, \
             patch('vscode_link.private_dir') as folder:
            with self.assertRaises(SystemExit):
                vscode_link.editor(binary,['app-server','--stdio'])
            execute.assert_called_once_with(binary,[binary,'app-server','--stdio'])
            folder.assert_not_called()

    def test_default_never_checks_any_version_or_socket(self):
        adapter=Bridge(str(uuid4()),self.root)
        with patch('bridge.desktop_link.compatibility') as desk, patch('bridge.vscode_link.compatibility') as vs, \
             patch('bridge._RPC') as plain, patch.object(adapter,'_keep_consumer'):
            rpc=plain.return_value.__enter__.return_value
            rpc.call.return_value={'queuedSubmission':{'id':'q'}}
            receipt=adapter.submit('default',[dict(id='x',text='hi')])
            self.assertNotIn('direct',receipt)
            self.assertNotIn('fallback',receipt)
            desk.assert_not_called()
            vs.assert_not_called()

    def test_unsupported_version_never_probes_and_keeps_ordinary_queue(self):
        with patch('desktop_link.compatibility',return_value={'allowed':False}), \
             patch('desktop_link.candidates') as probe,patch('vscode_link.compatibility') as vs, \
             patch('bridge._RPC') as plain:
            with submission_channel('target',['desktop']) as rpc:
                self.assertIs(rpc,plain.return_value.__enter__.return_value)
            probe.assert_not_called()
            vs.assert_not_called()

    def test_queue_unavailable_before_dispatch_falls_back_once(self):
        bad, plain=Mock(),MagicMock()
        tid=str(uuid4())
        bad.call.side_effect=[{'data':[tid]}, BridgeError('unsupported','missing')]
        adapter=Bridge(tid,self.root)
        with patch('desktop_link.compatibility',return_value={'allowed':True}), \
             patch('desktop_link.candidates',return_value=['endpoint']), \
             patch('bridge._RPC',side_effect=[bad,plain]), patch.object(adapter,'_keep_consumer'):
            rpc=plain.__enter__.return_value
            rpc.call.return_value={'queuedSubmission':{'id':'q'}}
            receipt=adapter.submit('one',[dict(id='x',text='hi')],accelerators=['desktop'])
            self.assertTrue(receipt['fallback'])
            self.assertEqual([x.args[0] for x in bad.call.call_args_list],
                             ['thread/loaded/list','thread/queue/list'])
            self.assertEqual(rpc.call.call_count,1)
            self.assertEqual(rpc.call.call_args.args[0],'thread/queue/add')

    def test_invalid_receipt_locks_job_instead_of_retrying(self):
        adapter=Bridge(str(uuid4()),self.root)
        with patch('bridge._RPC') as factory:
            rpc=factory.return_value.__enter__.return_value
            rpc.call.return_value={'queuedSubmission':{}}
            for _ in range(2):
                with self.assertRaises(BridgeError) as e:
                    adapter.submit('one',[dict(id='x',text='hi')])
                self.assertTrue(e.exception.uncertain)
            self.assertEqual(rpc.call.call_count,1)
