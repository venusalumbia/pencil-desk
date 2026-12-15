"""Optional local Codex app-server transport. No HTTP listener, no transcript logs.

The extension remains the primary client. A second, short-lived client can add
a queued submission directly to a server that already has the thread loaded.
"""
import json
import os
from pathlib import Path
import shlex
import signal
import stat
import subprocess
import sys
import threading
import time
import uuid

ROOT = Path(__file__).resolve().parent
ENV = ROOT/'.pencil-link'
PYTHON = ENV/'bin/python'


def private_dir(create=False):
    folder = Path(os.environ.get('CODEX_HOME') or Path.home()/'.codex')/'pencil-links'
    if create:
        folder.mkdir(mode=0o700,exist_ok=True)
    info = folder.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid!=os.getuid() or info.st_mode & 0o077:
        raise PermissionError('需要当前用户专用的本机连接目录')
    return folder


def candidates():
    try:
        entries = []
        for path in private_dir().glob('v-*.sock'):
            try:
                if path.lstat().st_uid!=os.getuid():
                    continue
                # Codex can bind a shorter path under its private runtime
                # directory and put a symlink at the requested endpoint.
                target = path.resolve(strict=True)
                parent = target.parent.stat()
                if parent.st_uid!=os.getuid() or parent.st_mode & 0o077:
                    continue
                info = target.lstat()
                if stat.S_ISSOCK(info.st_mode) and info.st_uid==os.getuid():
                    entries.append((info.st_mtime_ns,path))
            except (OSError,RuntimeError):
                continue
        return [path for _,path in sorted(entries,reverse=True)]
    except OSError:
        return []


def server_args(args):
    # Leave version checks, non-stdio transports, CLI tools and setup alone.
    if args[:1]!=['app-server'] or (len(args)>1 and not args[1].startswith('-')):
        return None
    result = args[:1]
    it = iter(args[1:])
    for opt in it:
        if opt.startswith('--startup-') or opt in ('--help','-h','--print-startup-config'):
            return None
        if opt in ('--stdio','--listen=stdio://'):
            continue
        if opt=='--listen':
            if next(it,None)!='stdio://':
                return None
        elif opt.startswith('--listen='):
            return None
        else:
            result.append(opt)
    return result


def extension_binary():
    # Re-resolve after each extension update. Never recurse into a PATH shim.
    folder = Path.home()/'.vscode/extensions'
    rows = json.loads((folder/'extensions.json').read_bytes())
    for row in rows:
        if row['identifier']['id']!='openai.chatgpt':
            continue
        name = row['relativeLocation']
        if not name.startswith('openai.chatgpt-') or Path(name).name!=name:
            continue
        for arch in ('aarch64','x86_64'):
            path = folder/name/'bin'/('macos-'+arch)/'codex'
            if path.is_file() and os.access(path,os.X_OK):
                return str(path)
    raise RuntimeError('未找到当前 OpenAI VS Code 扩展附带的 Codex，请恢复默认 CLI 设置')


# Checked against the bundled CLI in the isolated VS Code smoke test.
EXTENSION_BASELINES = {'26.1209.41427'}


def compatibility(binary=None):
    try:
        package = Path(binary or extension_binary()).parents[2]/'package.json'
        meta = json.loads(package.read_bytes())
        version = meta['version']
        allowed = (meta.get('publisher') == 'openai' and meta.get('name') == 'chatgpt'
                   and version in EXTENSION_BASELINES)
        return dict(allowed=allowed, version=version)
    except (RuntimeError, OSError, ValueError, KeyError, TypeError, IndexError, AttributeError):
        return dict(allowed=False, version='未找到扩展或无法核对版本')


def connect(path):
    # The desktop helper also runs without a VS Code virtual environment.
    sys.path.insert(0, str(ROOT/'vendor/websockets-15.0.1-py3-none-any.whl'))
    from websockets.sync.client import unix_connect
    return unix_connect(str(path),open_timeout=1.5,close_timeout=.2,max_size=None,
                        compression=None,proxy=None)


def relay(connection):
    # Only frame conversion. No inspection, rewriting or persistence of RPCs.
    from websockets.exceptions import ConnectionClosed
    eof = threading.Event()

    def forward():
        try:
            with os.fdopen(os.dup(sys.stdin.fileno()),'rb') as reader:
                for line in reader:
                    if line.strip():
                        connection.send(line.rstrip(b'\r\n'),text=True)
                eof.set()
        except ConnectionClosed:
            pass
        finally:
            connection.close()

    threading.Thread(target=forward,daemon=True).start()
    try:
        for message in connection:
            sys.stdout.buffer.write(message.encode()+b'\n')
            sys.stdout.buffer.flush()
    except ConnectionClosed:
        if not eof.is_set():
            raise


def editor(binary,args):
    command = server_args(args)
    if command is None or not compatibility(binary)["allowed"]:
        os.execv(binary,[binary,*args])
    child = path = None
    connected = False
    try:
        path = private_dir(True)/('v-'+uuid.uuid4().hex[:12]+'.sock')
        if len(os.fsencode(path))>=104:
            raise OSError('本地路径过长')
        child = subprocess.Popen([binary,*command,'--listen','unix://'+str(path)],
                                 stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL)
        deadline = time.monotonic()+5
        while not path.is_socket():
            if child.poll() is not None or time.monotonic()>deadline:
                raise OSError('启动本机连接失败')
            time.sleep(.02)
        with connect(path) as connection:
            connected = True
            relay(connection)
    except Exception:
        if connected:
            raise  # Never restart or repeat a request after reading client input.
        print('擘画师加速不可用，使用扩展原有连接。',file=sys.stderr)
    finally:
        if child and child.poll() is None:
            child.terminate()
            try:
                child.wait(3)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()
        if path and (path.is_socket() or path.is_symlink()):
            path.unlink(missing_ok=True)
    if not connected:
        os.execv(binary,[binary,*args])


def setup():
    if sys.version_info<(3,10):
        raise SystemExit('需要 Python 3.10 或更高版本')
    if not compatibility()['allowed']:
        raise SystemExit('尚未验证当前 VS Code 扩展版本，请保留默认 CLI 并使用普通连接。')
    if getattr(sys, 'frozen', False):
        from runtime_paths import public_executable, managed
        wrapper = managed()/'pencil-codex'
        wrapper.parent.mkdir(mode=0o700,parents=True,exist_ok=True)
        command = shlex.join([public_executable(),'link','editor'])
        from setup_hook import atomic
        atomic(wrapper,('#!/bin/sh\nexec '+command+' "$@"\n').encode())
        wrapper.chmod(0o700)
        print('在 VS Code 设置 chatgpt.cliExecutable 中填入以下路径，重新加载窗口后生效')
        print(wrapper)
        return
    import venv
    venv.EnvBuilder(with_pip=True).create(ENV)
    subprocess.run([str(PYTHON),'-I','-m','pip','install','--only-binary=:all:',
                    '--no-deps','websockets==15.0.1'],check=True)
    launcher = ENV/'bin/pencil-codex'
    command = shlex.join([str(PYTHON),'-I',str(Path(__file__).resolve()),'editor'])
    launcher.write_text('#!/bin/sh\nexec '+command+' "$@"\n')
    launcher.chmod(0o700)
    print('在 VS Code 设置 chatgpt.cliExecutable 中填入以下路径，重新加载窗口后生效')
    print(launcher)


def main():
    if sys.argv[1:]==['setup']:
        setup()
    elif sys.argv[1:2]==['editor']:
        def stop(*args):
            raise SystemExit
        signal.signal(signal.SIGTERM,stop)
        signal.signal(signal.SIGHUP,stop)
        editor(extension_binary(),sys.argv[2:])
    elif len(sys.argv)==3 and sys.argv[1]=='connect':
        with connect(Path(sys.argv[2])) as conn:
            relay(conn)
    else:
        raise SystemExit('可选安装命令为 python3 vscode_link.py setup')


if __name__ == '__main__':
    main()
