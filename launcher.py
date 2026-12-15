"""Start and reopen the local Pencil Desk pairing page on macOS."""
import argparse
import fcntl
import http.client
import json
import os
from pathlib import Path
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import time
from uuid import UUID

ROOT = Path(__file__).resolve().parent
if sys.flags.isolated:
    sys.path.insert(0,str(ROOT))
SERVER = ROOT / "server.py"
SUPPORT = Path.home() / "Library/Application Support/PencilDesk"
PORT = 8426
LOCAL_ONLY = False


def server_command():
    if getattr(sys,'frozen',False):
        return [sys.executable, 'serve']
    return [sys.executable, str(SERVER)]


def process_info(pid):
    if not isinstance(pid, int) or pid <= 1:
        return "", ""
    command = ["/bin/ps", "-ww", "-p", str(pid), "-o", "uid=", "-o", "lstart=", "-o", "command="]
    result = subprocess.run(command, capture_output=True, text=True, env={**os.environ, "LC_ALL": "en_US.UTF-8"})
    fields = result.stdout.strip().split(None, 6)
    if result.returncode != 0 or len(fields) != 7:
        return "", ""
    return " ".join(fields[:6]), fields[-1]


def alive(record):
    stamp, command = process_info(record.get("pid"))
    arguments = record.get("arguments")
    return bool(stamp and stamp == record.get("identity") and arguments and command.endswith(" " + arguments))


def read_record():
    try:
        entry = json.loads((SUPPORT / "launcher.json").read_text())
        return entry if isinstance(entry, dict) else {}
    except (FileNotFoundError, ValueError):
        return {}


def save_record(record):
    path = SUPPORT / "launcher.new"
    path.write_text(json.dumps(record, ensure_ascii=False))
    path.replace(SUPPORT / "launcher.json")


def stop(record):
    if alive(record):
        try:
            os.kill(record["pid"], signal.SIGTERM)
        except ProcessLookupError:
            pass
        for _ in range(50):
            if not alive(record):
                break
            time.sleep(0.1)
        else:
            raise RuntimeError("服务仍在退出，请稍后再试。")
        # The macOS process can vanish just before its listening socket closes.
        # Only wait after stopping our own instance. start() still refuses to
        # take over a port that remains occupied.
        deadline = time.monotonic() + 2
        while time.monotonic() < deadline and port_used():
            time.sleep(0.05)
    save_record({"thread": record.get("thread")})


def port_used():
    with socket.socket() as sock:
        sock.settimeout(0.3)
        return sock.connect_ex(("127.0.0.1", PORT)) == 0


def healthy(pid):
    connection = http.client.HTTPConnection("127.0.0.1", PORT, timeout=0.6)
    try:
        connection.request("GET", "/health")
        response = connection.getresponse()
        payload = json.loads(response.read(1024))
        if response.status != 200 or not isinstance(payload, dict) or payload.get("app") != "pencil-desk" or payload.get("ready") is not True:
            return False
    except (OSError, ValueError, http.client.HTTPException):
        return False
    finally:
        connection.close()
    owner = subprocess.run(
        ["/usr/sbin/lsof", "-nP", "-a", "-p", str(pid), f"-iTCP:{PORT}", "-sTCP:LISTEN", "-t"],
        text=True, capture_output=True,
    )
    return str(pid) in owner.stdout.splitlines()


def child_environment():
    env = os.environ.copy()
    if env.get("PENCIL_CODEX_BIN") or shutil.which("codex") or env.get("CODEX_APP_RUNTIME_CLI_PATH"):
        return env
    # Finder double-clicks can have a shorter PATH than the Codex desktop terminal.
    binaries = ["ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
                "Codex.app/Contents/Resources/codex"]
    for folder in [Path("/Applications"), Path.home() / "Applications"]:
        for binary in binaries:
            candidate = folder / binary
            if candidate.is_file() and os.access(candidate, os.X_OK):
                env["PENCIL_CODEX_BIN"] = str(candidate)
                return env
    # Standard macOS VS Code installations also ship the CLI.
    import platform
    arch = {'arm64':'aarch64','x86_64':'x86_64'}.get(platform.machine())
    for base in (Path.home()/'.vscode/extensions', Path.home()/'.vscode-insiders/extensions'):
        builds = sorted(base.glob('openai.chatgpt-*/bin/macos-'+str(arch)+'/codex'),
                        key=lambda path:path.stat().st_mtime, reverse=True)
        for candidate in builds:
            if candidate.is_file() and os.access(candidate,os.X_OK):
                env['PENCIL_CODEX_BIN'] = str(candidate)
                return env
    return env


def current_thread():
    # Never fall back to the most recent conversation or the desktop window.
    raw = os.environ.get('CODEX_THREAD_ID','')
    try:
        tid = str(UUID(raw))
    except ValueError:
        raise RuntimeError('未取得有效的 CODEX_THREAD_ID，请在目标本地 Codex 对话中重试。') from None
    from bridge import _RPC
    env = child_environment()
    if env.get('PENCIL_CODEX_BIN'):
        os.environ['PENCIL_CODEX_BIN'] = env['PENCIL_CODEX_BIN']
    try:
        with _RPC() as rpc:
            meta = rpc.call('thread/read',{'threadId':tid})['thread']
    except (OSError, RuntimeError, KeyError, TypeError):
        raise RuntimeError('无法通过本机 Codex 核对当前对话，请检查 CLI、登录和用户目录。') from None
    if meta.get('id') != tid:
        raise RuntimeError('当前对话核对失败，未切换。')
    return tid


def bind_current(record, tid):
    if not record.get('control'):
        raise RuntimeError('旧版服务仍在运行。请在草稿同步和任务结束后关闭擘画师，再打开。')
    conn = http.client.HTTPConnection('127.0.0.1', PORT, timeout=5)
    try:
        conn.request('POST','/local/bind',json.dumps({'threadId':tid}),
                     {'Content-Type':'application/json','X-Pencil-Control':record['control']})
        resp = conn.getresponse()
        info = json.loads(resp.read(2048))
        if resp.status != 200 or info.get('threadId') != tid:
            raise RuntimeError('服务未确认目标对话，请检查正在运行的擘画师版本。')
        return info['directed']
    except (ValueError, KeyError, http.client.HTTPException):
        raise RuntimeError('擘画师未能确认绑定结果。') from None
    finally:
        conn.close()


def start(thread):
    if port_used():
        raise RuntimeError(f"端口 {PORT} 已有其他服务在使用。请先关闭占用该端口的服务。")
    data = SUPPORT / thread
    data.mkdir(parents=True, exist_ok=True)
    log = data / "server.log"
    command = server_command() + ["--thread", thread, "--data", str(data), "--port", str(PORT)]
    if LOCAL_ONLY:
        command.extend(['--bind','127.0.0.1'])
    env = child_environment()
    # Distinct from pairing credentials. Never put the control key in a URL
    # or command line. The child pops it before launching any Codex processes.
    control = env['PENCIL_DESK_CONTROL'] = secrets.token_urlsafe(32)
    env.pop('CODEX_THREAD_ID',None)
    with log.open("ab") as output:
        child = subprocess.Popen(command, cwd=ROOT, env=env, start_new_session=True,
                                 stdin=subprocess.DEVNULL, stdout=output, stderr=subprocess.STDOUT)
    try:
        stamp, _ = process_info(child.pid)
        # Framework Python can re-exec its interpreter during startup. Its arguments and start date persist.
        record = {"thread": thread, "control":control, "pid": child.pid, "identity": stamp, "arguments": " ".join(command[1:])}
        if not record["identity"]:
            raise RuntimeError(f"无法确认服务进程。请查看 {log}")
        save_record(record)
        deadline = time.monotonic() + 12
        while time.monotonic() < deadline and child.poll() is None:
            if healthy(child.pid):
                return
            time.sleep(0.15)
        raise RuntimeError(f"服务启动失败。请查看 {log}")
    except BaseException:
        if child.poll() is None:
            child.terminate()
        raise


def main():
    p = argparse.ArgumentParser(description="启动擘画师批注台并打开本机配对页。")
    p.add_argument("--thread", help="绑定的 Codex 聊天 UUID")
    p.add_argument("--no-open", action="store_true", help="保持后台运行，跳过打开浏览器")
    mode = p.add_mutually_exclusive_group()
    mode.add_argument("--stop", action="store_true", help="停止启动器管理的服务，保留会话数据")
    mode.add_argument("--restart", action="store_true", help="重新启动服务，可与 --thread 一起切换会话")
    mode.add_argument("--current",action="store_true",help="由 Skill 定位并切换到调用方的本地对话")
    mode.add_argument("--status",action="store_true",help="仅检查本机受管服务状态")
    args = p.parse_args()
    if args.current and args.thread:
        p.error("--current 不接受手填会话编号")
    current = current_thread() if args.current else None
    os.umask(0o077)
    SUPPORT.mkdir(parents=True, exist_ok=True)
    with (SUPPORT / "launcher.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        record = read_record()
        if args.status:
            if alive(record):
                if not healthy(record["pid"]):
                    raise RuntimeError("服务进程仍在运行，但暂未就绪。")
                print("擘画师正在运行。")
            elif port_used():
                raise RuntimeError("端口已被其他进程使用，无法确认服务状态。")
            else:
                print("擘画师未运行。")
            return
        if args.stop:
            if not alive(record) and port_used():
                raise RuntimeError("端口由未识别的服务占用，未终止任何进程。")
            stop(record)
            print("批注台已停止。")
            return
        selected = current or args.thread or os.environ.get("CODEX_THREAD_ID") or record.get("thread")
        if not selected and sys.stdin.isatty():
            selected = input("首次使用，请粘贴要绑定的 Codex 会话 ID（UUID）：").strip()
        if not selected:
            raise RuntimeError("请在目标 Codex 会话内启动，或使用 --thread 指定会话 UUID。")
        try:
            thread = str(UUID(selected))
        except (TypeError, ValueError):
            raise RuntimeError("聊天 ID 无效，请使用 --thread 指定完整的 Codex 聊天 UUID。") from None
        if args.restart:
            stop(record)
        if not args.restart and alive(record):
            if not args.current and record.get("thread") != thread:
                raise RuntimeError("批注台已在运行。请在 Mac 打开目标对话，在 iPad 点 ⟳ 切换。如需更改新设备的初始对话，可用 --restart --thread 指定。")
            if not healthy(record["pid"]):
                raise RuntimeError("批注台进程正在运行，但配对服务未就绪。使用 --restart 重启。")
        else:
            start(thread)
            record = read_record()
        if args.current:
            if bind_current(record,thread):
                print("已绑定当前对话，已通知配对端。网页有未完成操作时请先保存。")
            else:
                print("已绑定当前对话。未确定唯一的配对设备，请用目标 iPad 扫码。")
            save_record(dict(record,thread=thread))
        url = f"http://127.0.0.1:{PORT}/pair"
        if not args.current:
            print(f"已绑定聊天 {thread}")
        print(f"Mac 配对页 {url}",flush=True)
        if not args.no_open:
            subprocess.run(["/usr/bin/open", url], check=True)


if __name__ == "__main__":
    try:
        main()
    except (OSError, RuntimeError, subprocess.SubprocessError) as error:
        print(f"批注台：{error}", file=sys.stderr)
        sys.exit(1)
