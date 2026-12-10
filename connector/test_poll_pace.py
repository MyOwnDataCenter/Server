"""Pace clamps, a long network gap, and an asleep GPU that stays at zero."""
import builtins
import io
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(__file__))
import agent  # noqa: E402


def dev(rx, tx):
    head = (
        "Inter-|   Receive                                                |  Transmit\n"
        " face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed\n"
    )
    return head + f"  eth0: {rx} 0 0 0 0 0 0 0 {tx} 0 0 0 0 0 0 0\n"


class Pace(unittest.TestCase):
    def test_clamp_never_goes_faster_than_normal(self):
        got = agent.clamp_intervals({"cpu": 0.1, "package": 1, "net": float("nan"), "disk": 99999, "extra": 1})
        self.assertEqual(got["cpu"], agent.DEFAULT_INTERVALS["cpu"])
        self.assertEqual(got["package"], agent.DEFAULT_INTERVALS["package"])
        self.assertEqual(got["net"], agent.DEFAULT_INTERVALS["net"])
        self.assertEqual(got["disk"], 3600)
        self.assertNotIn("extra", got)
        self.assertEqual(agent.clamp_intervals("nope"), dict(agent.DEFAULT_INTERVALS))
        self.assertEqual(agent.clamp_report(0.2), 3)
        self.assertEqual(agent.clamp_report(60), 60)
        self.assertEqual(agent.clamp_report(99999), 3600)
        self.assertEqual(agent.report_wait(3), 3)
        self.assertEqual(agent.report_wait(60), agent.DESKTOP_CHECK_INTERVAL)
        self.assertEqual(agent.report_wait("nope"), 3)

    def test_a_long_network_gap_is_not_a_rate(self):
        saved = agent._net_last
        try:
            agent._net_last = None
            clock = {"t": 0}
            text = {"body": dev(1000, 2000)}

            def read_file(_path):
                return text["body"]

            first = agent.net_io(read_file=read_file, now=lambda: clock["t"], max_gap=4)
            self.assertEqual(first, {"rx": 0, "tx": 0})
            clock["t"] = 100
            text["body"] = dev(5000, 9000)
            self.assertIsNone(agent.net_io(read_file=read_file, now=lambda: clock["t"], max_gap=4))
            clock["t"] = 102
            text["body"] = dev(7000, 11000)
            third = agent.net_io(read_file=read_file, now=lambda: clock["t"], max_gap=4)
            self.assertEqual(third["rx"], 1000)
            self.assertEqual(third["tx"], 1000)
        finally:
            agent._net_last = saved

    def test_set_intervals_refuses_a_faster_cpu(self):
        t = {"n": 0}
        n = {"cpu": 0}
        sampler = agent.Sampler(now=lambda: t["n"], read={"cpu": lambda: n.__setitem__("cpu", n["cpu"] + 1) or 1.0, "net": lambda: {"rx": 1, "tx": 1}})
        sampler.tick()
        sampler.set_intervals({"cpu": 0.1, "net": 2})
        t["n"] = 0.5
        sampler.tick()
        self.assertEqual(n["cpu"], 1)
        self.assertEqual(sampler._net_max_gap, 4)

    def test_an_asleep_nvidia_card_stays_at_zero(self):
        saved = agent._last_nvidia
        asleep = agent.nvidia_asleep
        try:
            agent._last_nvidia = [{"name": "Asleep", "used": 40, "vendor": "nvidia"}]
            agent.nvidia_asleep = lambda *_a, **_k: True
            rows = agent.gpus(list_dir=lambda _root: [], read_file=lambda _path: "", now=lambda: 0)
            self.assertEqual(rows[0]["used"], 0)
            self.assertEqual(rows[0]["name"], "Asleep")
        finally:
            agent._last_nvidia = saved
            agent.nvidia_asleep = asleep

    def test_a_rejected_network_gap_is_retried_on_the_next_tick(self):
        saved = agent._net_last
        real_open = builtins.open
        clock = {"t": 0.0}
        text = {"body": dev(1000, 1000)}
        reads = {"n": 0}

        def fake_open(path, *args, **kwargs):
            if path == "/proc/net/dev":
                reads["n"] += 1
                return io.StringIO(text["body"])
            return real_open(path, *args, **kwargs)

        try:
            agent._net_last = None
            builtins.open = fake_open
            sampler = agent.Sampler(now=lambda: clock["t"], read={"net": agent.net_io})
            sampler.set_intervals({"net": 30})
            sampler.tick()
            self.assertEqual(sampler.peek()["net"], {"rx": 0, "tx": 0})
            clock["t"] = 100
            text["body"] = dev(1000 + 100 * 1000, 1000 + 50 * 1000)
            sampler.tick()
            self.assertEqual(sampler.peek()["net"], {"rx": 0, "tx": 0})
            self.assertNotIn("net", sampler._last)
            clock["t"] = 102
            text["body"] = dev(1000 + 100 * 1000 + 2000, 1000 + 50 * 1000 + 4000)
            sampler.tick()
            self.assertEqual(sampler.peek()["net"], {"rx": 1000, "tx": 2000})
            # A missing file is tried once more, then left until the interval.
            text["body"] = ""
            clock["t"] = 200
            sampler.tick()
            self.assertEqual(sampler.peek()["net"], {"rx": 1000, "tx": 2000})
            clock["t"] = 200.2
            sampler.tick()
            self.assertIsNone(sampler.peek()["net"])
            seen = reads["n"]
            clock["t"] = 200.4
            sampler.tick()
            self.assertEqual(reads["n"], seen)
        finally:
            builtins.open = real_open
            agent._net_last = saved

    def test_an_idle_warm_sampler_wakes_with_a_fresh_cpu(self):
        clock = {"t": 0.0}
        reads = {"n": 0}

        def cpu():
            reads["n"] += 1
            return float(reads["n"])

        sampler = agent.Sampler(now=lambda: clock["t"], read={"cpu": cpu}, spawn=lambda _target: None)
        sampler.tick()
        self.assertEqual(reads["n"], 1)
        self.assertEqual(sampler.peek()["cpu"], 1.0)
        # Inside the interval an idle sampler keeps the reading it already has.
        clock["t"] = 0.5
        self.assertEqual(sampler.wake()["cpu"], 1.0)
        self.assertEqual(reads["n"], 1)
        # Past the interval, the snapshot sent on wake is the new reading.
        clock["t"] = 2.0
        snap = sampler.wake()
        self.assertEqual(reads["n"], 2)
        self.assertEqual(snap["cpu"], 2.0)

    def test_a_paced_connector_does_not_sample_forever_while_idle(self):
        sampler = agent.create_sampler(now=lambda: 0, read={"cpu": lambda: 1.0}, spawn=lambda target: object())
        conn = agent.Connection({"abilities": {}})
        conn.pkg = "pacman"
        sent = []
        conn.send = sent.append
        conn._paced = True
        conn._report_interval = 60
        conn._metrics_at = 0
        conn._report_step(sampler, 0, 10)
        self.assertEqual(sent, [])
