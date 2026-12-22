"""Windows: one connector per sign-in, a log file to read, and the Logs page. The Windows calls are
stood in for, so this runs anywhere."""
import importlib.util
import os
import struct
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("agent", os.path.join(HERE, "agent.py"))
agent = importlib.util.module_from_spec(spec)
spec.loader.exec_module(agent)

class Kernel:
    """A stand-in for kernel32's mutex calls: WaitForSingleObject answers `answer`."""

    def __init__(self, answer, handle=7):
        self.answer, self.handle, self.waits = answer, handle, []

    def CreateMutexW(self, _sec, _own, name):
        self.name = name
        return self.handle

    def WaitForSingleObject(self, handle, ms):
        self.waits.append(ms)
        return self.answer

class SingleCopy(unittest.TestCase):
    def test_the_first_copy_carries_on(self):
        k = Kernel(0)
        self.assertTrue(agent.windows_single_copy(wait=False, kernel32=k))
        self.assertEqual(k.name, "Local\\MyOwnDataCenterConnector")
        self.assertEqual(k.waits, [0], "a copy started at sign-in or by the five-minute check doesn’t wait")

    def test_a_copy_when_one_is_already_running_leaves(self):
        self.assertFalse(agent.windows_single_copy(wait=False, kernel32=Kernel(0x102)))

    def test_a_copy_started_by_an_update_waits_for_the_old_one(self):
        k = Kernel(0x80)
        self.assertTrue(agent.windows_single_copy(wait=True, kernel32=k))
        self.assertEqual(k.waits, [90_000])
        with mock.patch.dict(os.environ, {"MODC_CONNECTOR_AFTER": "1234"}):
            k = Kernel(0)
            self.assertTrue(agent.windows_single_copy(kernel32=k))
            self.assertEqual(k.waits, [90_000])
            self.assertNotIn("MODC_CONNECTOR_AFTER", os.environ, "not passed on to what this copy starts")

    def test_no_mutex_means_carry_on(self):
        self.assertTrue(agent.windows_single_copy(wait=False, kernel32=Kernel(0, handle=0)))

    def test_main_leaves_quietly_when_another_copy_runs(self):
        with tempfile.TemporaryDirectory() as d:
            cfg = os.path.join(d, "config.json")
            with open(cfg, "w") as f:
                f.write('{"server": "https://192.168.25.80:7780", "id": "a", "key": "b"}')
            with mock.patch.object(agent, "CONFIG", cfg), mock.patch.object(agent, "IS_WINDOWS", True), mock.patch.object(agent, "windows_single_copy", return_value=False), \
                    mock.patch.object(agent, "start_local_control") as control, mock.patch.object(agent, "log") as logged:
                agent.main([])
        control.assert_not_called()
        self.assertIn("already running", logged.call_args[0][0])

    def test_an_update_restart_tells_the_new_copy_to_wait(self):
        with mock.patch.object(agent, "IS_WINDOWS", True), mock.patch.object(agent.subprocess, "Popen") as popen, \
                mock.patch.object(agent.os, "_exit", side_effect=SystemExit(0)):
            with self.assertRaises(SystemExit):
                agent._exit_for_restart()
        self.assertEqual(popen.call_args.kwargs["env"]["MODC_CONNECTOR_AFTER"], str(os.getpid()))

    def test_older_copies_are_ended_but_never_this_one_or_its_launcher(self):
        seen = {}

        class R:
            stdout = "4242\r\n%d\r\n5151\r\n" % os.getpid()

        def run(cmd, **kw):
            seen["cmd"] = cmd
            return R()

        with mock.patch.object(agent, "log") as logged:
            self.assertEqual(agent.windows_end_stray_copies(run_cmd=run), [4242, 5151])
        script = seen["cmd"][-1]
        self.assertEqual(seen["cmd"][0], "powershell.exe")
        self.assertIn("-ne %d" % os.getpid(), script)
        self.assertIn("-ne %d" % os.getppid(), script)
        self.assertIn("*omarchy-connector*agent.py*", script, "the same match Turn off uses")
        self.assertIn("ended 2 older copies", logged.call_args[0][0])

    def test_nothing_to_end_says_nothing_and_a_failure_is_noted(self):
        class R:
            stdout = ""

        with mock.patch.object(agent, "log") as logged:
            self.assertEqual(agent.windows_end_stray_copies(run_cmd=lambda *a, **k: R()), [])
        logged.assert_not_called()

        def broken(*a, **k):
            raise OSError("no powershell")

        with mock.patch.object(agent, "log") as logged:
            self.assertEqual(agent.windows_end_stray_copies(run_cmd=broken), [])
        self.assertIn("stray copies:", logged.call_args[0][0])

    def test_main_starts_the_sweep_once_it_holds_the_rule(self):
        with tempfile.TemporaryDirectory() as d:
            cfg = os.path.join(d, "config.json")
            with open(cfg, "w") as f:
                f.write('{"server": "https://192.168.25.80:7780", "id": "a", "key": "b"}')
            started = []

            class T:
                def __init__(self, target=None, name=None, daemon=None):
                    self.target, self.name = target, name

                def start(self):
                    started.append(self.name)
                    if self.name == "strays":
                        raise SystemExit("stop here")

            with mock.patch.object(agent, "CONFIG", cfg), mock.patch.object(agent, "IS_WINDOWS", True), mock.patch.object(agent, "windows_single_copy", return_value=True), \
                    mock.patch.object(agent.threading, "Thread", T), mock.patch.object(agent, "log"):
                with self.assertRaises(SystemExit):
                    agent.main([])
            self.assertEqual(started, ["strays"])

class Logs(unittest.TestCase):
    def test_the_log_file_rolls_over_and_the_logs_page_reads_both_halves(self):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "connector.log")
            with mock.patch.object(agent, "LOG_FILE_MAX", 200):
                for i in range(30):
                    agent._log_to_file("[connector] line %d" % i, path)
            self.assertTrue(os.path.exists(path + ".1"))
            self.assertLessEqual(os.path.getsize(path + ".1"), 300)
            out = agent.windows_logs("connector", 1000, log_file=path)["logs"].splitlines()
            self.assertTrue(out[-1].endswith("[connector] line 29"))
            self.assertTrue(any(l.endswith("line 25") for l in out), "older lines from connector.log.1 come first")
            self.assertEqual(len(agent.windows_logs("connector", 3, log_file=path)["logs"].splitlines()), 3)
            self.assertIn("No log lines yet", agent.windows_logs("connector", 50, log_file=os.path.join(d, "none.log"))["logs"])

    def test_windows_system_logs_come_from_the_event_log(self):
        calls = []

        class R:
            stdout, stderr = "Event[0]:\n  Log Name: System\n", ""

        def run(cmd, **kw):
            calls.append(cmd)
            return R()

        out = agent.windows_logs("system", 1500, run_cmd=run)
        self.assertEqual(calls[0][:3], ["wevtutil", "qe", "System"])
        self.assertIn("/rd:true", calls[0])
        self.assertIn("Log Name: System", out["logs"])
        with self.assertRaises(RuntimeError):
            agent.windows_logs("kernel", 10)
        with mock.patch.object(agent, "IS_WINDOWS", True), mock.patch.object(agent, "windows_logs", return_value={"logs": "x"}) as wl:
            self.assertEqual(agent.host_logs({"type": "connector"}), {"logs": "x"})
        wl.assert_called_once_with("connector", 1500)

    def test_log_writes_the_file_and_survives_no_stderr(self):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "connector.log")
            with mock.patch.object(agent, "LOG_FILE", path), mock.patch.object(agent.sys, "stderr", None):
                agent.log("connected to", "https://192.168.25.80:7780")
            with open(path, encoding="utf-8") as f:
                self.assertTrue(f.read().rstrip().endswith("[connector] connected to https://192.168.25.80:7780"))

class CloseReason(unittest.TestCase):
    def test_the_servers_reason_for_closing_is_kept(self):
        ws = agent.WS.__new__(agent.WS)
        reason = "Replaced: this computer connected again".encode()
        ws.buf = bytes([0x88, 2 + len(reason)]) + struct.pack(">H", 4000) + reason
        ws.sock = None
        with self.assertRaises(ConnectionError) as e:
            ws.recv()
        self.assertEqual(str(e.exception), "Closed by the server (4000): Replaced: this computer connected again")

if __name__ == "__main__":
    unittest.main()
