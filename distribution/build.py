"""Build on macOS with a clean build-only virtualenv. No user files are included."""
import argparse
from pathlib import Path
import subprocess
import sysconfig
import shutil
import sys

ROOT = Path(__file__).resolve().parents[1]


def build(work, arch, identity):
    work.mkdir(parents=True,exist_ok=True)
    cmd = [sys.executable,'-m','PyInstaller','--noconfirm','--clean','--onedir',
           '--name','pencil-desk','--target-architecture',arch,
           '--distpath',str(work/'out'),'--workpath',str(work/'build'),'--specpath',str(work),
           '--paths',str(ROOT/'vendor'),'--add-data',str(ROOT/'public')+':public',
           '--add-data',str(ROOT/'pairing.html')+':.',
           '--add-data',str(ROOT/'vendor/websockets-LICENSE.txt')+':vendor',
           '--exclude-module','venv','--exclude-module','tkinter','--exclude-module','pip']
    if identity:
        cmd.extend(['--codesign-identity',identity])
    subprocess.run(cmd+[str(ROOT/'runtime_entry.py')],check=True,cwd=ROOT)
    ui = work/'out/pencil-desk/_internal/public/index.html'
    cmd = '"$HOME/Library/Application Support/PencilDesk/managed/current/pencil-desk"'
    html = ui.read_text().replace('python3 setup_hook.py',cmd+' hook-config').replace(
        'python3 vscode_link.py',cmd+' link').replace('需要 Python 3.10 或更高版本。','')
    for phrase in ('在 Mac 擘画师项目目录运行','在 Mac 擘画师目录运行','在 Mac 项目目录运行','在 Mac 的擘画师目录中，运行'):
        html = html.replace(phrase,'在 Mac 终端运行')
    if 'python3 ' in html:
        raise RuntimeError('仍有未迁移的 Python 命令')
    ui.write_text(html)
    notices = work/'out/pencil-desk/_internal/notices'
    notices.mkdir()
    shutil.copy(Path(sysconfig.get_path('stdlib'))/'LICENSE.txt', notices/'Python.txt')
    (notices/'qrcodegen.txt').write_text((ROOT/'vendor/qrcodegen.py').read_text().split('import ')[0])
    subprocess.run([str(work/'out/pencil-desk/pencil-desk'),'doctor'],check=True,cwd=work)


if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('work',type=Path)
    parser.add_argument('--arch',choices=['arm64','x86_64','universal2'],default='universal2')
    parser.add_argument('--identity')
    args=parser.parse_args()
    build(args.work.resolve(),args.arch,args.identity)
