"""What's running on a joined computer, by program, and closing one of its user's programs."""
import os
import signal
import tempfile
import unittest
from unittest import mock

import agent


def fake_proc(root):
    def add(pid, ppid, comm, args, rss_pages):
        d = os.path.join(root, str(pid))
        os.mkdir(d)
        rest = ["S", str(ppid)] + ["0"] * 9 + ["0", "0"] + ["0"] * 8 + [str(rss_pages)]
        with open(os.path.join(d, "stat"), "w", encoding="utf-8") as f:
            f.write(f"{pid} ({comm}) {' '.join(rest)}\n")
        with open(os.path.join(d, "cmdline"), "wb") as f:
            f.write(b"".join(a.encode() + b"\0" for a in args))

    add(1, 0, "systemd", ["/sbin/init"], 100)
    add(500, 1, "Hyprland", ["Hyprland"], 50_000)
    add(600, 500, "firefox", ["/usr/lib/firefox/firefox"], 200_000)
    add(601, 600, "Isolated Web Co", ["/usr/lib/firefox/firefox", "-contentproc"], 100_000)
    add(700, 1, "python3", ["/usr/bin/python3", "/home/me/.local/share/omarchy-connector/agent.py"], 30_000)
    add(800, 1, "kworker/0:1", [], 0)
    add(950, 1, "chrome", ["/opt/google/chrome/chrome --type=renderer --user-data-dir=/tmp/profile-x"], 5_000)


class Processes(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        fake_proc(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def test_grouped_by_program_and_sorted_by_memory(self):
        with mock.patch.object(agent, "IS_WINDOWS", False), mock.patch.object(agent, "IS_MAC", False):
            r = agent.processes_list(sample=0.01, proc=self.tmp.name)
        names = [g["name"] for g in r["groups"]]
        self.assertEqual(names, ["firefox", "Hyprland", "My Own Data Center", "chrome", "init"])
        by = {g["name"]: g for g in r["groups"]}
        self.assertEqual(by["firefox"]["count"], 2)
        self.assertEqual(by["firefox"]["mem"], 300_000 * agent._PROC_PAGE)
        self.assertEqual(by["firefox"]["keep"], "")
        self.assertEqual(by["Hyprland"]["keep"], "Your sign-in session")
        self.assertEqual(by["My Own Data Center"]["keep"], "My Own Data Center")
        self.assertEqual(by["init"]["keep"], "The system")

    def test_closing_signals_only_that_programs_processes(self):
        sent = []
        kill = lambda pid, sig: sent.append((pid, sig))  # noqa: E731
        with mock.patch.object(agent, "IS_WINDOWS", False), mock.patch.object(agent, "IS_MAC", False):
            self.assertEqual(agent.processes_end({"name": "firefox", "pids": [600, 601, 700, 999]}, proc=self.tmp.name, kill=kill), {"ended": 2})
            self.assertEqual(sent, [(600, signal.SIGTERM), (601, signal.SIGTERM)])
            sent.clear()
            agent.processes_end({"name": "firefox", "pids": [600], "force": True}, proc=self.tmp.name, kill=kill)
            self.assertEqual(sent, [(600, signal.SIGKILL)])
            sent.clear()
            with self.assertRaisesRegex(RuntimeError, "sign-in session"):
                agent.processes_end({"name": "Hyprland", "pids": [500]}, proc=self.tmp.name, kill=kill)
            with self.assertRaisesRegex(RuntimeError, "my own data center"):
                agent.processes_end({"name": "python3", "pids": [700]}, proc=self.tmp.name, kill=kill)
            with self.assertRaisesRegex(RuntimeError, "Nothing to close"):
                agent.processes_end({"name": "init", "pids": [1]}, proc=self.tmp.name, kill=kill)
            self.assertEqual(sent, [])

    def test_needs_manage(self):
        self.assertIs(agent.ACTIONS["processes-list"], agent.processes_list)
        self.assertIs(agent.ACTIONS["processes-end"], agent.processes_end)


if __name__ == "__main__":
    unittest.main()
