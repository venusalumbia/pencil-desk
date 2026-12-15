"""Private executable dispatch. All packaged children re-enter here, never via system Python."""
import os
from pathlib import Path
import subprocess
import sys


def check_updates():
    import time
    from runtime_paths import managed
    root = managed()
    client = root/'client'
    stamp = root/'last-check'
    if not (client/'origin').read_text().strip():
        return
    if stamp.is_file() and 0 <= time.time()-stamp.stat().st_mtime < 86400:
        return
    stamp.touch()
    with (root/'update.log').open('w') as log:
        return subprocess.Popen(['/bin/bash',str(client/'control.sh'),'refresh'],
                         cwd=Path.home(),start_new_session=True,stdin=subprocess.DEVNULL,
                         stdout=log,stderr=log,close_fds=True,
                         env={'HOME':str(Path.home()),'PATH':'/usr/bin:/bin:/usr/sbin:/sbin'})


def remove_data(root):
    """Explicit purge only. Never follow user aliases or remove unknown top-level files."""
    import re
    import shutil
    for path in root.iterdir():
        if path.is_symlink():
            continue
        if path.is_dir() and (path.name=='lan-https' or
                (re.fullmatch('[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}',path.name)
                 and (path/'desk.sqlite3').is_file())):
            shutil.rmtree(path)
        elif path.name in ('devices.sqlite3','devices.sqlite3-shm','devices.sqlite3-wal',
                            'devices.sqlite3-journal','launcher.json','handoff-idle-v1','https.json'):
            path.unlink()


def detach(action):
    import fcntl
    import launcher
    import setup_hook
    from runtime_paths import managed
    if action not in ('uninstall','purge'):
        raise ValueError('无效卸载操作')
    root = managed().parent
    wrapper = managed()/'pencil-codex'
    if wrapper.exists():
        for name in ('Code','Code - Insiders'):
            base = Path.home()/'Library/Application Support'/name/'User'
            for cfg in [base/'settings.json', *base.glob('profiles/*/settings.json')]:
                if cfg.is_file() and str(wrapper) in cfg.read_text():
                    raise RuntimeError('请先在 VS Code 恢复 chatgpt.cliExecutable 默认值后再卸载。')
    with (root/'launcher.lock').open('a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX)
        record = launcher.read_record()
        if launcher.alive(record):
            if not record.get('arguments','').startswith('serve --thread '):
                raise RuntimeError('另一个源码版服务仍在运行，请先结束后再卸载。')
            launcher.stop(record)
        if setup_hook.config().is_file():
            setup_hook.configure(False)
        if wrapper.is_file() and not wrapper.is_symlink() and 'pencil-desk' in wrapper.read_text():
            wrapper.unlink()
        if action=='purge':
            remove_data(root)


def main():
    os.umask(0o077)
    action = sys.argv.pop(1) if len(sys.argv)>1 else 'help'
    if action == 'check-updates':
        return check_updates()
    if action == 'detach' and len(sys.argv)==2:
        return detach(sys.argv[1])
    if action == 'serve':
        import server
        return server.main()
    if action == 'read':
        import read_note
        return read_note.main()
    if action == 'hook':
        import pencil_hook
        return pencil_hook.main()
    if action == 'hook-config':
        import setup_hook
        return setup_hook.main()
    if action == 'link':
        import vscode_link
        return vscode_link.main()
    if action == 'desktop-session':
        import desktop_link
        return desktop_link.main()
    if action == 'doctor':
        import server
        import ssl
        import sqlite3
        from websockets.sync.client import unix_connect
        from websockets.exceptions import ConnectionClosed
        for p in [server.ROOT/'pairing.html',server.PUBLIC/'index.html',server.PUBLIC/'app.js']:
            if not p.is_file():
                raise RuntimeError('网页资源缺失')
        server.QrCode.encode_text('test',server.QrCode.Ecc.MEDIUM)
        print('Pencil Desk OK',ssl.OPENSSL_VERSION,sqlite3.sqlite_version)
        return
    import launcher
    if action=='idle':
        # A stable machine-readable exit code, independent of UI language.
        port=os.environ.get('PENCIL_DESK_LOOPBACK_PORT')
        if port:
            launcher.PORT=int(port)
        raise SystemExit(1 if launcher.alive(launcher.read_record()) or launcher.port_used() else 0)
    modes = {'open':'--current','stop':'--stop','status':'--status'}
    if action not in modes or sys.argv[1:]:
        raise SystemExit('用法：pencil-desk open | stop | status | read | hook-config | link setup | doctor')
    sys.argv.append(modes[action])
    if os.environ.get('PENCIL_DESK_LOOPBACK_PORT'):
        launcher.PORT = int(os.environ['PENCIL_DESK_LOOPBACK_PORT'])
        if not 1024 < launcher.PORT < 65535:
            raise ValueError('无效的本机端口')
        launcher.LOCAL_ONLY = True
        sys.argv.append('--no-open')
    launcher.main()


if __name__=='__main__':
    try:
        main()
    except (OSError, RuntimeError, ValueError, subprocess.SubprocessError) as exc:
        sys.exit(f'擘画师：{exc}')
