"""Optional macOS desktop session. No login item, global environment or TCP listener."""
import fcntl
import json
import os
from pathlib import Path
import plistlib
import re
import select
import stat
import subprocess
import sys
import threading
import time
import uuid

ROOT = Path(__file__).resolve().parent
if __name__ == '__main__':
    sys.path.insert(0, str(ROOT))
import vscode_link


def home():
    return Path(os.environ.get('CODEX_HOME') or Path.home()/'.codex').resolve()


def same_home(hello):
    value = hello.get('codexHome') if isinstance(hello, dict) else None
    try:
        return isinstance(value, str) and Path(value).is_absolute() and Path(value).resolve() == home()
    except (OSError, RuntimeError, ValueError):
        return False


def private_socket(path):
    """Codex sometimes symlinks a long path to a private runtime directory."""
    try:
        target = path.resolve(strict=True)
        for folder in (path.parent, target.parent):
            info = folder.lstat()
            if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
                return False
        info = target.lstat()
        return (path.lstat().st_uid == os.getuid() == info.st_uid and stat.S_ISSOCK(info.st_mode))
    except (OSError, RuntimeError):
        return False


def candidates():
    paths = []
    try:
        paths.extend(vscode_link.private_dir().glob('d-*.sock'))
    except OSError:
        pass
    custom = os.environ.get('PENCIL_CODEX_SOCKET')
    if custom and Path(custom).is_absolute():
        paths.append(Path(custom))
    paths.append(home()/'app-server-control/app-server-control.sock')
    return [p for p in dict.fromkeys(paths) if private_socket(p)]


def loaded(rpc, target=None):
    """No resume, new writer or history read while probing a candidate."""
    params, seen, ids = {}, set(), []
    for _ in range(32):
        page = rpc.call('thread/loaded/list', params)
        rows = page['data']
        if not isinstance(rows, list) or not all(isinstance(x, str) for x in rows):
            raise TypeError('无法核对本机对话')
        if target is not None and target in rows:
            return True
        ids.extend(rows)
        cursor = page.get('nextCursor')
        if not cursor:
            return ids if target is None else False
        if not isinstance(cursor, str) or cursor in seen:
            break
        seen.add(cursor)
        params = {'cursor': cursor}
    raise TypeError('无法核对本机对话分页')


def installation():
    for base in (Path('/Applications'), Path.home()/'Applications'):
        for name, rel in [('ChatGPT', 'codex-cli/CodexCLI.app/Contents/MacOS/codex'),
                          ('Codex', 'codex')]:
            app = base/(name+'.app')
            binary = app/'Contents/Resources'/rel
            if binary.is_file() and os.access(binary, os.X_OK):
                return app, binary
    raise RuntimeError('未找到支持的 Mac 桌面版及其内置 Codex。')


# Exact transport baselines, not a claim that every GUI feature is supported.
# Expand only after re-running the isolated socket and queue tests.
BASELINES = {('com.openai.codex', '26.1209.41427', '40556', '0.177.4')}


def compatibility(app=None):
    try:
        if app is None:
            app, _ = installation()
        info = plistlib.loads((app/'Contents/Info.plist').read_bytes())
        pkg = json.loads((app/'Contents/Resources/codex-cli/codex-package.json').read_bytes())
        version = info['CFBundleShortVersionString']
        cli = pkg['version']
        key = (info['CFBundleIdentifier'], version, str(info['CFBundleVersion']), cli)
        return dict(allowed=key in BASELINES, version=f'{version} · CLI {cli}')
    except (RuntimeError, OSError, ValueError, KeyError, TypeError, plistlib.InvalidFileException):
        return dict(allowed=False, version='未找到桌面版或无法核对版本')


def require_supported(app):
    info = compatibility(app)
    if not info['allowed']:
        raise RuntimeError('暂未验证该版本（'+info['version']+'），已暂停加速。请从 Dock 正常打开。')


def running():
    result = subprocess.run(['/bin/ps','-axo','comm='], capture_output=True, text=True,
                            timeout=3, check=True)
    return any(line.strip().endswith(('/ChatGPT.app/Contents/MacOS/ChatGPT',
                                      '/Codex.app/Contents/MacOS/Codex'))
               for line in result.stdout.splitlines())


def gui_command(app, endpoint):
    # open --env applies to a new instance only. Never use -n, quit an app,
    # install a service, or write to the user's Codex or launchd configuration.
    path = str(endpoint)
    if not re.fullmatch(r'/[a-zA-Z0-9_./-]+', path) or len(os.fsencode(path)) >= 104:
        raise RuntimeError('当前 Codex 目录不适合临时连接，请使用普通启动。')
    return ['/usr/bin/open','-W','--env','CODEX_APP_SERVER_WS_URL=ws+unix://localhost'+path+':/rpc',
            '--env','CODEX_APP_SERVER_FORCE_CLI=0',str(app)]


def check_idle(rpc):
    for tid in loaded(rpc):
        state = rpc.call('thread/read', {'threadId': tid, 'includeTurns': False})['thread']
        if state['status']['type'] not in ('idle', 'notLoaded', 'systemError'):
            return False
        if rpc.call('thread/queue/list', {'threadId': tid, 'limit': 1})['data']:
            return False
    return True


def serve(app, binary, endpoint, report):
    """Independent session owner. The web service isn't in the GUI's data path."""
    from bridge import _RPC, BridgeError
    launch = gui_command(app, endpoint)
    env = {k:v for k,v in os.environ.items() if not k.startswith(('CODEX_', 'PENCIL_'))}
    env['CODEX_HOME'] = str(home())
    child = subprocess.Popen([str(binary),'app-server','--listen','unix://'+str(endpoint)],
                             env=env, cwd=Path.home(), stdin=subprocess.DEVNULL,
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    cleanup = True
    try:
        deadline = time.monotonic()+7
        while not private_socket(endpoint):
            if child.poll() is not None or time.monotonic() > deadline:
                raise RuntimeError('共享后台未就绪，请从 Dock 正常打开。')
            time.sleep(.04)
        with _RPC(link=endpoint) as rpc:
            if loaded(rpc):
                raise RuntimeError('新后台状态异常，请从 Dock 正常打开。')
        if running():
            raise RuntimeError('请先保存工作并完全退出桌面版，再点启动。')
        require_supported(app)  # The app may have updated while exiting.
        gui = subprocess.Popen(launch, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            gui.wait(timeout=.6)
            raise RuntimeError('桌面版未能保持运行，请从 Dock 正常打开。')
        except subprocess.TimeoutExpired:
            cleanup = False
            report('已请求加速启动。打开目标对话，发送后以「直连」标记为准。')
        gui.wait()
        # Only after GUI exit: let any last answer finish. Never stop an
        # unrelated daemon. Require two consecutive clean samples.
        idle = failures = 0
        while child.poll() is None and idle < 2:
            try:
                with _RPC(link=endpoint) as rpc:
                    rpc.probing = False
                    while child.poll() is None and idle < 2:
                        time.sleep(1)
                        idle = idle+1 if check_idle(rpc) else 0
                        failures = 0
            except (BridgeError, OSError, KeyError, TypeError):
                idle = 0
                failures += 1
                time.sleep(1)
                if failures >= 3:
                    # Unknown activity is not authorization to kill a writer.
                    return
        cleanup = True
    finally:
        if cleanup:
            if child.poll() is None:
                child.terminate()
                child.wait(timeout=8)
            if endpoint.is_socket() or endpoint.is_symlink():
                endpoint.unlink(missing_ok=True)


def session(report):
    os.umask(0o077)
    app, binary = installation()
    if running():
        raise RuntimeError('请先保存工作，用 ⌘Q 退出桌面版，再点启动。不会自动退出。')
    require_supported(app)
    folder = vscode_link.private_dir(True).resolve()
    with (folder/'desktop.lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise RuntimeError('已有加速会话正在运行或等待回答完成。') from None
        serve(app, binary, folder/('d-'+uuid.uuid4().hex[:12]+'.sock'), report)


def start():
    """Return only a launch acknowledgement; verify the actual writer at send time."""
    if sys.platform != 'darwin':
        raise RuntimeError('此功能仅支持 macOS。')
    command = ([sys.executable,'desktop-session'] if getattr(sys,'frozen',False)
               else [sys.executable,'-I',str(Path(__file__).resolve()),'--session'])
    proc = subprocess.Popen(command,
                            start_new_session=True, stdin=subprocess.DEVNULL,
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    threading.Thread(target=proc.wait,daemon=True).start()
    with proc.stdout as output:
        if select.select([output], [], [], 16)[0]:
            line = output.readline(4096)
            if line:
                return json.loads(line)
    raise RuntimeError('未收到启动结果，请检查桌面版状态，避免重复启动。')


def main():
    def report(message, ok=True):
        try:
            print(json.dumps(dict(ok=ok, message=message)), flush=True)
        except OSError:
            pass  # Closing the pairing page or web service cannot stop the session.
    try:
        session(report)
    except RuntimeError as exc:
        report(str(exc), False)
    except Exception:
        report('无法启动临时连接，请从 Dock 正常打开。', False)


if __name__ == '__main__' and sys.argv[1:] == ['--session']:
    main()
