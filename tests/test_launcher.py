"""Exercise the macOS launcher with a loopback-only fake server and temporary data."""
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import launcher

ROOT = Path(__file__).resolve().parents[1]
FIRST_THREAD = "00000000-0000-4000-8000-000000000002"
OTHER_THREAD = "00000000-0000-4000-8000-000000000001"


@unittest.skipUnless(sys.platform == "darwin", "uses macOS process tools")
class LauncherTest(unittest.TestCase):
    def test_waits_for_the_managed_listener_after_process_exit(self):
        record = {"pid": 123, "thread": FIRST_THREAD}
        with patch.object(launcher, "alive", side_effect=[True, False]), \
             patch.object(launcher.os, "kill") as terminate, \
             patch.object(launcher, "save_record"), \
             patch.object(launcher, "port_used", side_effect=[True, True, False]) as busy, \
             patch.object(launcher.time, "sleep"):
            launcher.stop(record)
            terminate.assert_called_once_with(record["pid"], launcher.signal.SIGTERM)
            self.assertEqual(busy.call_count, 3)

    def test_start_reopen_switch_stop_and_port_collision(self):
        with tempfile.TemporaryDirectory(prefix="desk-launcher-") as folder:
            work = Path(folder)
            with socket.socket() as reservation:
                reservation.bind(("127.0.0.1", 0))
                port = reservation.getsockname()[1]
            (work / "server.py").write_text("""
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer
class Health(BaseHTTPRequestHandler):
    def do_GET(self):
        assert self.path == '/health'
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b'{"app":"pencil-desk","ready":true}')
HTTPServer(('127.0.0.1',int(sys.argv[-1])),Health).serve_forever()
""")
            runner = work / "test-run.py"
            runner.write_text(f"""
import sys
from pathlib import Path
sys.path.insert(0,{str(ROOT)!r})
import launcher
launcher.ROOT = Path({str(work)!r})
launcher.SUPPORT = launcher.ROOT / 'private test data'
launcher.SERVER = launcher.ROOT / 'server.py'
launcher.PORT = {port}
launcher.main()
""")
            env = {key:value for key,value in os.environ.items() if key != 'CODEX_THREAD_ID'}

            def launch(*args, thread=None):
                local = dict(env)
                if thread:
                    local["CODEX_THREAD_ID"] = thread
                return subprocess.run([sys.executable, str(runner), '--no-open', *args],
                                      capture_output=True, text=True, timeout=18, env=local, stdin=subprocess.DEVNULL)

            def metadata():
                return json.loads((work / 'private test data/launcher.json').read_text())

            try:
                unbound = launch()
                self.assertNotEqual(unbound.returncode, 0)
                self.assertIn("--thread", unbound.stderr)
                first = launch('--thread', FIRST_THREAD)
                self.assertEqual(first.returncode, 0, first.stderr)
                original = metadata()
                self.assertEqual(original['thread'], FIRST_THREAD)
                again = launch()
                self.assertEqual(again.returncode, 0, again.stderr + str(original))
                self.assertEqual(metadata()['pid'], original['pid'])
                self.assertNotEqual(launch(thread=OTHER_THREAD).returncode, 0)
                self.assertEqual(metadata()['pid'], original['pid'])
                switched = launch('--restart', thread=OTHER_THREAD)
                self.assertEqual(switched.returncode, 0, switched.stderr)
                self.assertEqual(metadata()['thread'], OTHER_THREAD)
                self.assertNotEqual(metadata()['pid'], original['pid'])
                self.assertEqual(launch('--stop').returncode, 0)
                self.assertEqual(launch('--stop').returncode, 0)
                with socket.socket() as occupied:
                    occupied.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                    occupied.bind(('127.0.0.1',port))
                    occupied.listen()
                    busy = launch()
                    self.assertNotEqual(busy.returncode, 0)
                    self.assertIn('其他服务', busy.stderr)
                self.assertEqual(launch().returncode, 0)
                self.assertEqual(metadata()['thread'], OTHER_THREAD)
            finally:
                launch('--stop')
