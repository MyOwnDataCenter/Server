"""Incus setup runs as the signed-in user and takes a password only when sudo asks."""
import os
import tempfile
import threading
import time
import unittest
from unittest import mock

import agent

def _payloads(sent):
    out = b""
    for item in sent:
        if isinstance(item, (bytes, bytearray)) and len(item) >= 4:
            out += bytes(item[4:])
    return out

class SudoPrompt(unittest.TestCase):
    def test_only_a_sudo_password_prompt_is_waiting(self):
        self.assertTrue(agent.sudo_password_prompt(b"[sudo] password for joseph: "))
        self.assertTrue(agent.sudo_password_prompt(b"starting\n[sudo] password for joseph: "))
        self.assertTrue(agent.sudo_password_prompt(b"Password:"))
        self.assertTrue(agent.sudo_password_prompt(b"\x1b[1m[sudo] password for joseph: "))
        self.assertFalse(agent.sudo_password_prompt(b"It asks for your password when it needs it."))
        self.assertFalse(agent.sudo_password_prompt(b"[sudo] password for joseph: \nInstalling Incus\n"))

SCRIPT = b"""#!/usr/bin/env python3
import sys
import termios
import time
time.sleep(0.3)
fd = sys.stdin.fileno()
attr = termios.tcgetattr(fd)
attr[3] &= ~termios.ECHO
termios.tcsetattr(fd, termios.TCSANOW, attr)
sys.stdout.write("starting\\n")
sys.stdout.write("[sudo] password for tester: ")
sys.stdout.flush()
first = sys.stdin.readline()
sys.stdout.write("match\\n" if first == "s3cret\\n" else "mismatch\\n")
sys.stdout.flush()
sys.stdout.write("[sudo] password for tester: ")
sys.stdout.flush()
second = sys.stdin.readline()
sys.stdout.write("again\\n" if second == "next\\n" else "mismatch2\\n")
sys.stdout.flush()
"""

class SetupTask(unittest.TestCase):
    def test_password_is_delivered_only_when_sudo_asks(self):
        sent = []
        conn = mock.Mock()
        conn.ws.send_binary = sent.append
        conn.send = sent.append
        with tempfile.TemporaryDirectory() as work:
            task = agent.open_setup_task(conn, 7, SCRIPT, work)
            try:
                task.write(b"s3cret\n")
                out = self._wait(sent, b"[sudo] password for tester:")
                self.assertNotIn(b"match", out)
                self.assertNotIn(b"mismatch", out)
                task.write(b"s3cret\nnext\n")
                out = self._wait(sent, b"match")
                self.assertNotIn(b"again", out)
                self.assertNotIn(b"mismatch", out)
                task.write(b"next\n")
                out = self._wait(sent, b"again")
                self.assertNotIn(b"mismatch", out)
            finally:
                task.close()

    def test_setup_refuses_without_containers_and_a_script_that_is_not_ours(self):
        sent = []
        conn = agent.Connection.__new__(agent.Connection)
        conn.allowed = {"containers": False}
        conn.channels = {}
        conn.cfg = {"server": "https://example.test", "id": "i", "key": "k"}
        conn.send = sent.append
        conn.handle({"op": "open", "ch": 3, "kind": "setup"})
        self.assertEqual(sent[-1]["op"], "closed")
        self.assertIn("system containers", sent[-1]["reason"])

        sent.clear()
        conn.allowed = {"containers": True}
        with tempfile.TemporaryDirectory() as work:
            with mock.patch.object(agent, "_download_connector_file", return_value=b"echo no\n"), mock.patch.object(agent, "DATA_DIR", work):
                conn.handle({"op": "open", "ch": 4, "kind": "setup"})
                deadline = time.time() + 2
                while time.time() < deadline and not any(isinstance(m, dict) and m.get("ch") == 4 for m in sent):
                    time.sleep(0.02)
        closed = [m for m in sent if isinstance(m, dict) and m.get("op") == "closed" and m.get("ch") == 4]
        self.assertTrue(closed, sent)
        self.assertIn("not usable", closed[-1]["reason"])

    def test_unknown_connector_file_is_refused_before_any_download(self):
        with self.assertRaisesRegex(RuntimeError, "Unknown connector file"):
            agent._download_connector_file({"server": "https://127.0.0.1:1", "id": "i", "key": "k"}, "evil.sh")
        self.assertIn("machines-add-lxc", agent.connector_download_names())

    def _wait(self, sent, needle):
        deadline = time.time() + 3
        while time.time() < deadline:
            out = _payloads(sent)
            if needle in out:
                return out
            time.sleep(0.02)
        self.fail(f"never saw {needle!r} in {_payloads(sent)!r}")

if __name__ == "__main__":
    unittest.main()
