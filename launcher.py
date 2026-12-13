"""Start and reopen the local Pencil Desk pairing page on macOS."""
import argparse
import fcntl
import http.client
import json
import os
from pathlib import Path
import shutil
import signal
import socket
import subprocess
import sys
import time
from uuid import UUID

ROOT = Path(__file__).resolve().parent
SERVER = ROOT / "server.py"
SUPPORT = Path.home() / "Library/Application Support/PencilDesk"
PORT = 8426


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
    return env


def start(thread):
    if port_used():
        raise RuntimeError(f"端口 {PORT} 已有其他服务在使用。请先关闭占用该端口的服务。")
    data = SUPPORT / thread
    data.mkdir(parents=True, exist_ok=True)
    log = data / "server.log"
    command = [sys.executable, str(SERVER), "--thread", thread, "--data", str(data), "--port", str(PORT)]
    with log.open("ab") as output:
        child = subprocess.Popen(command, cwd=ROOT, env=child_environment(), start_new_session=True,
                                 stdin=subprocess.DEVNULL, stdout=output, stderr=subprocess.STDOUT)
    try:
        stamp, _ = process_info(child.pid)
        # Framework Python can re-exec its interpreter during startup. Its arguments and start date persist.
        record = {"thread": thread, "pid": child.pid, "identity": stamp, "arguments": " ".join(command[1:])}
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
    args = p.parse_args()
    os.umask(0o077)
    SUPPORT.mkdir(parents=True, exist_ok=True)
    with (SUPPORT / "launcher.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        record = read_record()
        if args.stop:
            stop(record)
            print("批注台已停止。")
            return
        selected = args.thread or os.environ.get("CODEX_THREAD_ID") or record.get("thread")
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
            if record.get("thread") != thread:
                raise RuntimeError("批注台已在运行。请在 Mac 打开目标对话，在 iPad 点 ⟳ 切换。如需更改新设备的初始对话，可用 --restart --thread 指定。")
            if not healthy(record["pid"]):
                raise RuntimeError("批注台进程正在运行，但配对服务未就绪。使用 --restart 重启。")
        else:
            start(thread)
        url = f"http://127.0.0.1:{PORT}/pair"
        print(f"已绑定聊天 {thread}\nMac 配对页 {url}", flush=True)
        if not args.no_open:
            subprocess.run(["/usr/bin/open", url], check=True)


if __name__ == "__main__":
    try:
        main()
    except (OSError, RuntimeError, subprocess.SubprocessError) as error:
        print(f"批注台：{error}", file=sys.stderr)
        sys.exit(1)
