"""The MODC app's channel to the connector: status, abilities on or off, pause. This user only."""
import http.client
import json
import os
import tempfile
import unittest
from unittest import mock

import agent


def call(port, method, path, token, body=None, headers=None):
    c = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    h = {"Authorization": f"Bearer {token}", "Content-Type": "application/json"}
    h.update(headers or {})
    c.request(method, path, body=json.dumps(body) if body is not None else None, headers=h)
    r = c.getresponse()
    data = json.loads(r.read() or b"{}")
    c.close()
    return r.status, data


class FakeConn:
    def __init__(self):
        self.sent = []
        self.allowed = {}
        self.ws = None

    def send(self, msg):
        self.sent.append(msg)


class LocalControl(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.config = os.path.join(self.tmp.name, "config.json")
        self.cfg = {"server": "https://192.168.25.80:7780", "id": "a1", "key": "k", "abilities": {"terminal": True, "files": True}}
        with open(self.config, "w") as f:
            json.dump(self.cfg, f)
        self.patches = [mock.patch.object(agent, "CONFIG", self.config), mock.patch.object(agent, "IS_WINDOWS", False), mock.patch.object(agent, "IS_MAC", False), mock.patch.object(agent, "in_lxc", lambda *a, **k: False)]
        for p in self.patches:
            p.start()
        agent._local.update({"cfg": self.cfg, "conn": None, "connected_since": None, "error": ""})
        self.local = os.path.join(self.tmp.name, "local.json")
        self.server = agent.start_local_control(path=self.local)
        with open(self.local) as f:
            self.where = json.load(f)
        self.port, self.token = self.where["port"], self.where["token"]

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        for p in self.patches:
            p.stop()
        agent._local.update({"cfg": None, "conn": None, "connected_since": None, "error": ""})
        self.tmp.cleanup()

    def test_local_file_is_private_and_names_the_port(self):
        self.assertEqual(os.stat(self.local).st_mode & 0o777, 0o600)
        self.assertEqual(self.where["pid"], os.getpid())

    def test_status(self):
        code, s = call(self.port, "GET", "/v1/status", self.token)
        self.assertEqual(code, 200)
        self.assertEqual(s["serverHost"], "192.168.25.80")
        self.assertFalse(s["connected"])
        self.assertTrue(s["abilities"]["terminal"])
        self.assertFalse(s["abilities"]["desktop"])
        agent._local["conn"] = FakeConn()
        agent._local["connected_since"] = 1_700_000_000.0
        _, s = call(self.port, "GET", "/v1/status", self.token)
        self.assertTrue(s["connected"])
        self.assertEqual(s["since"], 1_700_000_000_000)

    def test_refuses_without_the_token_from_a_browser_or_another_host(self):
        self.assertEqual(call(self.port, "GET", "/v1/status", "wrong")[0], 403)
        self.assertEqual(call(self.port, "GET", "/v1/status", self.token, headers={"Origin": "https://evil.example"})[0], 403)
        self.assertEqual(call(self.port, "GET", "/v1/status", self.token, headers={"Host": "evil.example"})[0], 403)

    def test_abilities_change_here_save_and_tell_the_server(self):
        conn = FakeConn()
        agent._local["conn"] = conn
        agent._local["connected_since"] = 1.0
        with mock.patch.object(agent, "info", lambda allowed=None: {"hostname": "box"}), mock.patch.object(agent, "sync_connector_files", lambda *a, **k: None):
            code, s = call(self.port, "POST", "/v1/abilities", self.token, {"abilities": {"terminal": False, "desktop": True, "nonsense": True}})
        self.assertEqual(code, 200)
        self.assertFalse(s["abilities"]["terminal"])
        self.assertTrue(s["abilities"]["desktop"])
        with open(self.config) as f:
            saved = json.load(f)
        self.assertEqual(saved["abilities"]["terminal"], False)
        self.assertNotIn("nonsense", saved["abilities"])
        self.assertFalse(conn.allowed["terminal"])
        self.assertEqual(conn.sent[-1]["op"], "hello")
        self.assertFalse(conn.sent[-1]["abilities"]["terminal"])

    def test_a_mac_cant_turn_on_what_it_cant_do(self):
        with mock.patch.object(agent, "IS_MAC", True):
            _, s = call(self.port, "POST", "/v1/abilities", self.token, {"abilities": {"backup": True}})
        self.assertNotIn("backup", s["abilities"])

    def test_pause_and_resume_are_saved(self):
        _, s = call(self.port, "POST", "/v1/pause", self.token, {"paused": True})
        self.assertTrue(s["paused"])
        with open(self.config) as f:
            self.assertTrue(json.load(f)["paused"])
        _, s = call(self.port, "POST", "/v1/pause", self.token, {"paused": False})
        self.assertFalse(s["paused"])
        with open(self.config) as f:
            self.assertNotIn("paused", json.load(f))


if __name__ == "__main__":
    unittest.main()
