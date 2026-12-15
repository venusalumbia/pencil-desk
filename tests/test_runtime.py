"""Verify the packaged variant without disabling the source launch path."""
import os
from pathlib import Path
import shlex
import sys
import tempfile
import unittest
from unittest.mock import patch

import launcher
import setup_hook
import test_references as refs


class RuntimeTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix='Mac 用户 ')
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.exe = self.home/'Library/Application Support/PencilDesk/managed/current/pencil-desk'
        self.exe.parent.mkdir(parents=True)
        self.exe.touch()
        for context in (patch.dict(os.environ, HOME=tmp.name, CODEX_HOME=str(self.home/'.codex')),
                        patch.object(sys, 'frozen', True, create=True),
                        patch.object(sys, 'executable', str(self.exe))):
            context.start()
            self.addCleanup(context.stop)

    def test_packaged_server_uses_subcommand_and_no_python_script(self):
        self.assertEqual(launcher.server_command()[:2], [str(self.exe), 'serve'])

    def test_packaged_reference_uses_native_reader(self):
        fixture = refs.References()
        fixture.setUp()
        self.addCleanup(fixture.doCleanups)
        text = fixture.prompt(fixture.note)
        self.assertIn(shlex.join([str(self.exe),'read']),text)
        self.assertNotIn('python3',text)

    def test_packaged_hook_preserves_external_entries(self):
        path = setup_hook.config()
        path.parent.mkdir()
        original = '{"hooks":{"UserPromptSubmit":[{"hooks":[{"type":"command","command":"echo unrelated"}]}]}}'
        path.write_text(original)
        setup_hook.configure(True)
        line = setup_hook.definition()['command']
        self.assertTrue(line.endswith(shlex.join([str(self.exe),'hook'])),line)
        self.assertTrue(setup_hook.ours(line,current=True))
        setup_hook.configure(False)
        self.assertIn('echo unrelated',path.read_text())
        self.assertNotIn('pencil-desk',path.read_text())

    def test_remove_only_owned_data_and_explicit_purge(self):
        import runtime_entry
        root=self.home/'Library/Application Support/PencilDesk'
        (root/'devices.sqlite3').write_text('user')
        (root/'private').write_text('mine')
        (root/'managed/keep').touch()
        runtime_entry.remove_data(root)
        self.assertFalse((root/'devices.sqlite3').exists())
        self.assertTrue((root/'managed/keep').exists())
        self.assertEqual((root/'private').read_text(),'mine')

    def test_no_update_agent_for_offline_build(self):
        import runtime_entry
        folder=self.exe.parent.parent/'client'
        folder.mkdir()
        (folder/'origin').write_text('\n')
        runtime_entry.check_updates()
        self.assertFalse((folder.parent/'last-check').exists())

    def test_background_update_is_throttled_and_has_no_account_environment(self):
        import runtime_entry
        from time import sleep
        folder=self.exe.parent.parent/'client'
        folder.mkdir()
        (folder/'origin').write_text('https://example.org')
        (folder/'control.sh').write_text('echo "$1:$CODEX_THREAD_ID" >> "$HOME/out"')
        with patch.dict(os.environ,CODEX_THREAD_ID='private'):
            child = runtime_entry.check_updates()
            self.assertIsNone(runtime_entry.check_updates())
            self.assertEqual(child.wait(timeout=5),0)
        for _ in range(50):
            if (self.home/'out').exists():
                break
            sleep(.02)
        self.assertEqual((self.home/'out').read_text(),'refresh:\n')
