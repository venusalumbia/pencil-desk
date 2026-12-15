"""Test real signed archives and plugin lifecycle in a disposable Mac home."""
import os
from pathlib import Path
import platform
import subprocess
import sys
import tempfile
import unittest

ROOT=Path(__file__).resolve().parents[1]
DIST=ROOT/'distribution'


@unittest.skipUnless(sys.platform=='darwin','uses macOS distribution tools')
class Distribution(unittest.TestCase):
    def setUp(self):
        work=tempfile.TemporaryDirectory(prefix='签名 测试 ')
        self.addCleanup(work.cleanup)
        self.home=Path(work.name)
        self.root=self.home/'Library/Application Support/PencilDesk'
        self.managed=self.root/'managed'
        self.env=dict(HOME=work.name,PATH='/usr/bin:/bin:/usr/sbin:/sbin')
        self.key=self.home/'key.pem'
        subprocess.run(['/usr/bin/openssl','genrsa','-out',self.key,'2048'],check=True,stderr=subprocess.DEVNULL)
        self.program=self.home/'out/pencil-desk/pencil-desk'
        self.program.parent.mkdir(parents=True)
        self.skill=self.home/'.agents/skills/pencil-desk'
        self.release('1.0.0')

    def release(self,version):
        self.program.write_text('#!/bin/sh\necho "'+version+' $1"\n[ "$1" != status ] || echo 擘画师未运行。\n')
        self.program.chmod(0o700)
        dest=self.home/version
        self.assertTrue((DIST/'package.py').exists(),'missing signed marketplace generator')
        subprocess.run([sys.executable,DIST/'package.py',self.home/'out/pencil-desk',dest,
                        '--version',version,'--key',self.key,'--arch',platform.machine()],check=True,stdout=subprocess.DEVNULL)
        self.scripts=dest/'marketplace/plugins/pencil-desk/skills/pencil-desk-setup/scripts'
        self.install=self.scripts/'control.sh'

    def call(self, action, ok=True):
        p=subprocess.run(['/bin/bash',self.install,action],env=self.env,cwd=self.home,
                         text=True,capture_output=True,timeout=20)
        self.assertEqual(p.returncode==0,ok,(p.stderr,p.stdout))
        return p.stdout

    def test_tamper_rejected_and_no_execution(self):
        archive=next((self.scripts/'payload').glob('*.tar.gz'))
        archive.write_bytes(archive.read_bytes()+b'bad')
        self.call('install',False)
        self.assertFalse((self.managed/'current').exists())
        next((self.scripts/'payload').glob('*.txt')).write_text('0.0.1 abc')
        self.call('install',False)
        self.assertFalse(self.skill.exists())

    def test_update_pending_rollback_and_non_destructive_removal(self):
        self.call('install')
        self.assertTrue((self.skill/'SKILL.md').is_file())
        (self.root/'devices.sqlite3').write_bytes(b'paired')
        self.release('1.1.0')
        self.call('update')
        self.assertIn('1.0.0 status',self.call('status'))
        self.assertIn('1.1.0 open',self.call('open'))
        self.call('rollback')
        self.assertIn('1.0.0 status',self.call('status'))
        self.call('uninstall')
        self.assertFalse(self.skill.is_symlink())
        self.assertFalse((self.managed/'current').exists())
        self.assertEqual((self.root/'devices.sqlite3').read_bytes(),b'paired')

    def test_unrelated_skill_is_never_replaced(self):
        self.skill.mkdir(parents=True)
        (self.skill/'SKILL.md').write_text('my own skill')
        self.call('install',False)
        self.assertEqual((self.skill/'SKILL.md').read_text(),'my own skill')

    def test_failed_upgrade_keeps_working_release(self):
        self.call('install')
        self.release('1.1.0')
        self.call('update')
        (self.managed/'releases/1.1.0/pencil-desk').chmod(0o600)
        self.assertIn('1.0.0 open',self.call('open'))
        self.assertIn('1.0.0 status',self.call('status'))

    def test_remove_does_not_delete_unowned_files(self):
        self.call('install')
        note=self.managed/'releases/my-note.txt'
        note.write_text('mine')
        self.call('uninstall')
        self.assertEqual(note.read_text(),'mine')

    def test_old_versions_pruned_only_after_successful_activation(self):
        self.call('install')
        for v in ('1.1.0','1.2.0'):
            self.release(v)
            self.call('update')
            self.call('open')
        self.assertEqual(sorted(p.name for p in (self.managed/'releases').iterdir()),['1.1.0','1.2.0'])

    def test_invalid_signer_and_downgrade_ignored(self):
        initial=self.install
        self.call('install')
        self.release('1.1.0')
        self.call('update')
        self.call('open')
        self.install=initial
        self.call('update')
        self.assertFalse((self.managed/'pending').exists())
        (initial.parent/'release.pub').write_text('unknown key')
        self.call('update',False)

    def test_simultaneous_install_is_serialized(self):
        from concurrent.futures import ThreadPoolExecutor
        with ThreadPoolExecutor(max_workers=2) as pool:
            list(pool.map(self.call,['install','install']))
        self.assertEqual((self.managed/'current').resolve().name,'1.0.0')

    def test_offline_marketplace_provides_both_archives_without_a_private_key(self):
        dest=self.home/'mac'
        subprocess.run([sys.executable,DIST/'package.py',self.program.parent,dest,
                        '--version','1.0.0','--key',self.key,'--arch','arm64',
                        '--intel-dir',self.program.parent],check=True,stdout=subprocess.DEVNULL)
        self.assertEqual(len(list((dest/'marketplace').rglob('*.tar.gz'))),2)
        self.assertFalse(any(b'PRIVATE KEY-----' in path.read_bytes()
                             for path in dest.rglob('*') if path.is_file()))
