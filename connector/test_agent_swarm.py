import hashlib
import io
import json
import os
import tarfile
import tempfile
import threading
import shutil
import subprocess
import time
import unittest
from pathlib import Path
from unittest import mock

import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
import agent

class SelfUpdateTests(unittest.TestCase):
    def test_info_includes_agent_sha(self):
        facts = agent.info()
        self.assertRegex(facts["agentSha"], r"^[0-9a-f]{64}$")
        self.assertIn("helperSha", facts)

    def test_update_self_verifies_sha_and_ast_and_replaces_atomically(self):
        with tempfile.TemporaryDirectory() as tmp:
            target = os.path.join(tmp, "agent.py")
            with open(target, "wb") as f:
                f.write(b"#!/usr/bin/env python3\nOLD = 1\n")
            new_code = b"#!/usr/bin/env python3\nNEW = 2\n"
            good_sha = hashlib.sha256(new_code).hexdigest()

            with self.assertRaisesRegex(RuntimeError, "checksum"):
                agent.update_self({"sha256": "0" * 64}, {}, target_path=target, fetch=lambda: new_code)
            with open(target, "rb") as f:
                self.assertIn(b"OLD = 1", f.read())

            bad_py = b"def broken(:\n"
            bad_sha = hashlib.sha256(bad_py).hexdigest()
            with self.assertRaisesRegex(RuntimeError, "valid Python"):
                agent.update_self({"sha256": bad_sha}, {}, target_path=target, fetch=lambda: bad_py)
            with open(target, "rb") as f:
                self.assertIn(b"OLD = 1", f.read())

            restarted = threading.Event()
            res = agent.update_self({"sha256": good_sha}, {}, target_path=target, on_restart=restarted.set, fetch=lambda: new_code)
            self.assertEqual(res["sha256"], good_sha)
            self.assertTrue(res["restarting"])
            with open(target, "rb") as f:
                self.assertEqual(f.read(), new_code)
            self.assertEqual(os.stat(target).st_mode & 0o777, 0o700)
            self.assertTrue(restarted.wait(2.0))

    def test_update_self_refreshes_helpers_the_computer_may_run(self):
        with tempfile.TemporaryDirectory() as tmp:
            target = os.path.join(tmp, "agent.py")
            data = os.path.join(tmp, "data")
            os.makedirs(data)
            with open(target, "wb") as f:
                f.write(b"#!/usr/bin/env python3\nOLD = 1\n")
            new_code = b"#!/usr/bin/env python3\nNEW = 2\n"
            vm = b"#!/usr/bin/env python3\nVM = 1\n"
            lxc = b"#!/usr/bin/env python3\nLXC = 1\n"
            helper = b"#!/usr/bin/env python3\nHELPER = 1\n"
            bad = b"def broken(:\n"
            wrap = b"#!/usr/bin/env python3\nWRAP = 1\n"
            files = {"vm-helper.py": vm, "virtio-multi-output": wrap, "lxc-helper.py": lxc, "helper.py": helper, "evil.py": b"print(1)\n"}

            def fetch_named(name):
                return files[name]

            sudo_calls = []

            def sudo_install(src, dest):
                sudo_calls.append((src, dest))
                return False

            restarted = threading.Event()
            res = agent.update_self(
                {
                    "sha256": hashlib.sha256(new_code).hexdigest(),
                    "files": [
                        {"name": "vm-helper.py", "sha256": hashlib.sha256(vm).hexdigest()},
                        {"name": "virtio-multi-output", "sha256": hashlib.sha256(wrap).hexdigest()},
                        {"name": "lxc-helper.py", "sha256": hashlib.sha256(lxc).hexdigest()},
                        {"name": "helper.py", "sha256": hashlib.sha256(helper).hexdigest()},
                        {"name": "evil.py", "sha256": hashlib.sha256(files["evil.py"]).hexdigest()},
                    ],
                },
                {"server": "https://server.example", "id": "a" * 12, "key": "k" * 43},
                target_path=target,
                on_restart=restarted.set,
                fetch=lambda: new_code,
                fetch_named=fetch_named,
                abilities={"vms": True, "containers": True, "storage": True},
                data_dir=data,
                helper_path=os.path.join(tmp, "root-helper.py"),
                sudo_install=sudo_install,
            )
            self.assertEqual(res["sha256"], hashlib.sha256(new_code).hexdigest())
            self.assertTrue(restarted.wait(2.0))
            with open(os.path.join(data, "vm-helper.py"), "rb") as f:
                self.assertEqual(f.read(), vm)
            with open(os.path.join(data, "virtio-multi-output"), "rb") as f:
                self.assertEqual(f.read(), wrap)
            with open(os.path.join(data, "lxc-helper.py"), "rb") as f:
                self.assertEqual(f.read(), lxc)
            self.assertEqual(os.stat(os.path.join(data, "vm-helper.py")).st_mode & 0o777, 0o700)
            self.assertFalse(os.path.exists(os.path.join(data, "evil.py")))
            self.assertIn("helper.py", res["helpers"]["skipped"])
            self.assertFalse(os.path.exists(os.path.join(tmp, "root-helper.py")))
            self.assertEqual([dest for _src, dest in sudo_calls], [os.path.join(tmp, "root-helper.py")])

            files["lxc-helper.py"] = bad
            stamp = os.stat(os.path.join(data, "vm-helper.py")).st_mtime_ns
            agent.sync_connector_files(
                {},
                {"vms": True, "containers": True, "storage": True},
                fetch_named=fetch_named,
                data_dir=data,
                helper_path=os.path.join(tmp, "root-helper.py"),
                sudo_install=lambda _src, dest: sudo_calls.append(dest) or True,
                expected=[{"name": "lxc-helper.py", "sha256": hashlib.sha256(bad).hexdigest()}],
            )
            with open(os.path.join(data, "lxc-helper.py"), "rb") as f:
                self.assertEqual(f.read(), lxc)
            self.assertEqual(os.stat(os.path.join(data, "vm-helper.py")).st_mtime_ns, stamp)

            written = {}

            def sudo_ok(src, dest):
                with open(src, "rb") as f:
                    written[dest] = f.read()
                return True

            synced = agent.sync_connector_files(
                {},
                {"storage": True},
                fetch_named=fetch_named,
                data_dir=data,
                helper_path=os.path.join(tmp, "root-helper.py"),
                sudo_install=sudo_ok,
                expected=[{"name": "helper.py", "sha256": hashlib.sha256(helper).hexdigest()}],
            )
            self.assertIn("helper.py", synced["updated"])
            self.assertEqual(written[os.path.join(tmp, "root-helper.py")], helper)

    def test_run_syncs_helpers_before_it_connects(self):
        conn = agent.Connection({"server": "https://127.0.0.1:9", "id": "a" * 12, "key": "k" * 43, "abilities": {"vms": True, "manage": True}})

        def boom(cfg, abilities, **_kwargs):
            self.assertEqual(cfg["server"], "https://127.0.0.1:9")
            self.assertTrue(abilities.get("vms"))
            raise SystemExit("synced")

        with mock.patch.object(agent, "sync_connector_files", boom):
            with self.assertRaises(SystemExit):
                conn.run()

    def test_info_reports_vm_and_container_helper_checksums(self):
        facts = agent.info()
        self.assertIn("vmHelperSha", facts)
        self.assertIn("lxcHelperSha", facts)
        self.assertRegex(facts["vmHelperSha"], r"^$|^[0-9a-f]{64}$")
        self.assertRegex(facts["lxcHelperSha"], r"^$|^[0-9a-f]{64}$")

    def test_info_reports_cpu_flags_from_cpuinfo(self):
        if not os.path.exists("/proc/cpuinfo"):
            self.skipTest("cpuinfo is only on Linux")
        facts = agent.info()
        self.assertIsInstance(facts.get("cpuFlags"), list)
        self.assertTrue(facts["cpuFlags"])
        with open("/proc/cpuinfo", encoding="utf-8") as handle:
            text = handle.read()
        flags_line = next(line for line in text.splitlines() if line.lower().startswith("flags"))
        reported = set(facts["cpuFlags"])
        for flag in flags_line.split(":", 1)[1].split():
            self.assertIn(flag, reported)

    def test_cpu_flags_keeps_every_flag_past_128(self):
        flags = [f"flag{i}" for i in range(130)]
        text = "flags\t\t: " + " ".join(flags) + "\n"
        with mock.patch.object(agent, "read", return_value=text):
            self.assertEqual(agent.cpu_flags(), flags)

    def test_host_addresses_skips_bridges_and_loopback(self):
        raw = json.dumps([
            {"ifname": "lo", "addr_info": [{"family": "inet", "local": "127.0.0.1"}]},
            {"ifname": "docker0", "addr_info": [{"family": "inet", "local": "172.17.0.1"}]},
            {"ifname": "br-abc", "addr_info": [{"family": "inet", "local": "172.18.0.1"}]},
            {"ifname": "incusbr0", "addr_info": [{"family": "inet", "local": "10.140.0.1"}]},
            {"ifname": "lxcbr0", "addr_info": [{"family": "inet", "local": "10.0.3.1"}]},
            {"ifname": "podman0", "addr_info": [{"family": "inet", "local": "10.88.0.1"}]},
            {"ifname": "enp3s0", "addr_info": [{"family": "inet", "local": "192.168.1.20"}, {"family": "inet6", "local": "fe80::1"}]},
            {"ifname": "tailscale0", "addr_info": [{"family": "inet", "local": "100.64.1.8"}]},
            {"ifname": "enp3s0", "addr_info": [{"family": "inet", "local": "not-an-ip"}]},
        ])
        self.assertEqual(agent.host_addresses(raw), ["192.168.1.20", "100.64.1.8"])
        self.assertIsInstance(agent.info()["addresses"], list)

    def test_update_self_requires_manage_ability(self):
        conn = agent.Connection.__new__(agent.Connection)
        conn.allowed = {"manage": False}
        conn.cfg = {"server": "https://127.0.0.1:7780", "id": "a" * 12, "key": "k" * 43}
        sent = []
        conn.send = sent.append
        conn.call({"id": 7, "name": "update-self", "args": {"sha256": "0" * 64}})
        self.assertEqual(len(sent), 1)
        self.assertFalse(sent[0]["ok"])
        self.assertIn("managing", sent[0]["error"].lower())

    def test_app_install_requires_manage_and_keeps_compose_checks(self):
        refused = agent.Connection.__new__(agent.Connection)
        refused.allowed = {"manage": False}
        sent = []
        refused.send = sent.append
        with mock.patch.object(agent, "app_install", side_effect=AssertionError("must not install")):
            refused.call({"id": 3, "name": "app-install", "args": {"apps": [{"appId": "demo", "compose": "services:\n  web:\n    image: x\n"}]}})
        self.assertEqual(len(sent), 1)
        self.assertFalse(sent[0]["ok"])
        self.assertIn("managing", sent[0]["error"].lower())

        allowed = agent.Connection.__new__(agent.Connection)
        allowed.allowed = {"manage": True}
        sent = []
        allowed.send = sent.append
        allowed.call({"id": 4, "name": "app-install", "args": {"apps": [{"appId": "../x", "compose": "services:\n  web:\n    image: x\n"}]}})
        self.assertFalse(sent[0]["ok"])
        self.assertIn("installed", sent[0]["error"].lower())

        sent = []
        allowed.send = sent.append
        huge = "services:\n  web:\n    image: x\n" + ("#\n" * 200_000)
        allowed.call({"id": 5, "name": "app-install", "args": {"apps": [{"appId": "demo", "compose": huge}]}})
        self.assertFalse(sent[0]["ok"])
        self.assertIn("installed", sent[0]["error"].lower())

        sent = []
        allowed.send = sent.append
        with mock.patch.object(agent, "app_install", return_value=True) as install:
            allowed.call({"id": 6, "name": "app-install", "args": {"apps": [{"appId": "demo", "compose": "services:\n  web:\n    image: x\n"}]}})
        install.assert_called_once()
        self.assertTrue(sent[0]["ok"])
        self.assertEqual(sent[0]["data"], True)

    def test_lan_link_reports_wired_when_vms_are_off(self):
        conn = agent.Connection.__new__(agent.Connection)
        conn.allowed = {"manage": True, "vms": False, "containers": False}
        sent = []
        conn.send = sent.append
        with mock.patch.object(agent, "current_lan_link", return_value={"ok": True, "iface": "enp3s0"}):
            conn.call({"id": 8, "name": "lan-link", "args": {}})
        self.assertEqual(len(sent), 1)
        self.assertTrue(sent[0]["ok"], sent[0].get("error"))
        self.assertEqual(sent[0]["data"].get("wiredLan"), True)

    def test_app_install_checks_a_library_folder_on_this_computer(self):
        with tempfile.TemporaryDirectory() as tmp:
            movies = os.path.join(tmp, "movies")
            os.mkdir(movies)
            compose = "services:\n  web:\n    image: x\n"
            with mock.patch.object(agent.os.path, "expanduser", return_value=os.path.join(tmp, "root")):
                with self.assertRaisesRegex(RuntimeError, "isn’t a folder"):
                    agent.app_install({"apps": [{"appId": "jellyfin", "compose": compose, "libraries": {"VIDEOS_DIR": os.path.join(tmp, "missing")}}]})
                with mock.patch.object(agent.shutil, "which", side_effect=lambda name: "/bin/podman" if name == "podman" else None), mock.patch.object(agent, "run", return_value=""):
                    agent.app_install({"apps": [{"appId": "jellyfin", "compose": compose, "libraries": {"VIDEOS_DIR": movies + "/", "MUSIC_DIR": "inside"}}]})
            env = (Path(tmp) / "root" / "jellyfin" / ".env").read_text()
            self.assertIn(f"VIDEOS_DIR={movies}\n", env)
            self.assertIn(f"MUSIC_DIR={os.path.join(tmp, 'root', 'jellyfin', 'library', 'music_dir')}\n", env)
            self.assertTrue((Path(tmp) / "root" / "jellyfin" / "library" / "music_dir").is_dir())

    def test_app_install_uses_the_omarchy_compose_project(self):
        compose = "services:\n  nginx:\n    image: nginx\n"
        calls = []

        def fake_run(cmd, **kw):
            calls.append(list(cmd) if isinstance(cmd, (list, tuple)) else [cmd])
            return ""

        with tempfile.TemporaryDirectory() as tmp:
            root = os.path.join(tmp, "root")
            with mock.patch.object(agent.os.path, "expanduser", return_value=root), mock.patch.object(agent.shutil, "which", side_effect=lambda name: "/bin/podman" if name == "podman" else None), mock.patch.object(agent, "run", side_effect=fake_run):
                agent.app_install({"apps": [{"appId": "nginx", "compose": compose}]})
            written = (Path(root) / "nginx" / "compose.yml").read_text()
        ups = [argv for argv in calls if "compose" in argv and "up" in argv]
        self.assertEqual(len(ups), 1)
        self.assertIn("-p", ups[0])
        self.assertIn("omarchy-nginx", ups[0])
        self.assertIn("container_name: nginx_nginx_1", written)

    def test_app_install_writes_docker_hub_short_names_when_registries_conf_is_missing(self):
        compose = "services:\n  nginx:\n    image: nginx\n"
        with tempfile.TemporaryDirectory() as tmp:
            home = os.path.join(tmp, "home")
            os.mkdir(home)
            root = os.path.join(tmp, "root")
            env = os.environ.copy()
            env["HOME"] = home
            env.pop("XDG_CONFIG_HOME", None)
            registries = os.path.join(home, ".config", "containers", "registries.conf")
            self.assertFalse(os.path.exists(registries))
            with mock.patch.dict(os.environ, env, clear=True), mock.patch.object(agent.os.path, "expanduser", return_value=root), mock.patch.object(agent.shutil, "which", side_effect=lambda name: "/bin/podman" if name == "podman" else None), mock.patch.object(agent, "run", return_value=""):
                agent.app_install({"apps": [{"appId": "nginx", "compose": compose}]})
            self.assertTrue(os.path.isfile(registries))
            written = Path(registries).read_text()
            self.assertIn("docker.io", written)
            self.assertEqual(written, 'unqualified-search-registries = ["docker.io"]\n')

    def test_app_start_restart_and_import_write_docker_hub_short_names_when_registries_conf_is_missing(self):
        def fake_run(cmd, **kw):
            argv = list(cmd) if isinstance(cmd, (list, tuple)) else [cmd]
            if argv and argv[0] in ("podman", "docker") and "compose" in argv:
                if "ps" in argv:
                    return '[{"State":"running"}]'
                return ""
            if argv and argv[0] == "podman" and "ps" in argv:
                return '[{"Names":["notes_web_1"],"State":"running","Labels":{"com.docker.compose.project":"omarchy-notes"}}]'
            return ""

        with tempfile.TemporaryDirectory() as tmp:
            home = os.path.join(tmp, "home")
            os.mkdir(home)
            root = os.path.join(tmp, "root")
            dest = os.path.join(root, "nginx")
            os.makedirs(dest)
            Path(dest, "compose.yml").write_text("services:\n  nginx:\n    image: nginx\n")
            env = os.environ.copy()
            env["HOME"] = home
            env.pop("XDG_CONFIG_HOME", None)
            registries = os.path.join(home, ".config", "containers", "registries.conf")
            with mock.patch.dict(os.environ, env, clear=True), mock.patch.object(agent.os.path, "expanduser", return_value=root), mock.patch.object(agent.shutil, "which", side_effect=lambda name: "/bin/podman" if name == "podman" else None), mock.patch.object(agent, "run", side_effect=fake_run):
                self.assertFalse(os.path.exists(registries))
                agent.app_control({"appId": "nginx", "verb": "start"})
                self.assertEqual(Path(registries).read_text(), 'unqualified-search-registries = ["docker.io"]\n')
                os.remove(registries)
                agent.app_control({"appId": "nginx", "verb": "restart"})
                self.assertEqual(Path(registries).read_text(), 'unqualified-search-registries = ["docker.io"]\n')
            os.remove(registries)
            moves = os.path.join(tmp, "moves")
            os.makedirs(moves)
            stage = os.path.join(tmp, "stage")
            os.makedirs(os.path.join(stage, "notes"))
            os.makedirs(os.path.join(stage, "volumes"))
            Path(stage, "notes", "compose.yml").write_text("services:\n  web:\n    image: adminer:6\n")
            Path(stage, "record.json").write_text(json.dumps({"name": "Notes"}))
            Path(stage, "env.json").write_text("{}")
            archive = os.path.join(moves, "notes--1700000000000.tar.gz")
            with tarfile.open(archive, "w:gz") as tar:
                tar.add(os.path.join(stage, "notes"), arcname="notes")
                tar.add(os.path.join(stage, "record.json"), arcname="record.json")
                tar.add(os.path.join(stage, "env.json"), arcname="env.json")
                tar.add(os.path.join(stage, "volumes"), arcname="volumes")
            with mock.patch.dict(os.environ, env, clear=True), mock.patch.object(agent.os.path, "expanduser", return_value=root), mock.patch.object(agent, "_moves_dir", return_value=moves), mock.patch.object(agent.shutil, "which", side_effect=lambda name: "/bin/podman" if name == "podman" else None), mock.patch.object(agent, "run", side_effect=fake_run):
                self.assertFalse(os.path.exists(registries))
                agent.app_import_finish({"appId": "notes", "file": "notes--1700000000000.tar.gz"})
            self.assertEqual(Path(registries).read_text(), 'unqualified-search-registries = ["docker.io"]\n')

    def test_app_install_leaves_an_existing_registries_conf_alone(self):
        compose = "services:\n  nginx:\n    image: nginx\n"
        existing = 'unqualified-search-registries = ["example.test"]\n'
        with tempfile.TemporaryDirectory() as tmp:
            home = os.path.join(tmp, "home")
            registries_dir = os.path.join(home, ".config", "containers")
            os.makedirs(registries_dir)
            registries = os.path.join(registries_dir, "registries.conf")
            Path(registries).write_text(existing)
            root = os.path.join(tmp, "root")
            env = os.environ.copy()
            env["HOME"] = home
            env.pop("XDG_CONFIG_HOME", None)
            with mock.patch.dict(os.environ, env, clear=True), mock.patch.object(agent.os.path, "expanduser", return_value=root), mock.patch.object(agent.shutil, "which", side_effect=lambda name: "/bin/podman" if name == "podman" else None), mock.patch.object(agent, "run", return_value=""):
                agent.app_install({"apps": [{"appId": "nginx", "compose": compose}]})
            self.assertEqual(Path(registries).read_text(), existing)

    def test_app_install_lan_identity_rewrites_host_network_and_macvlan(self):
        host_compose = "services:\n  server:\n    image: x\n    network_mode: host\n"
        two_compose = "services:\n  web:\n    image: x\n  db:\n    image: y\n"
        helper = []

        def fake_run(cmd, **kw):
            argv = list(cmd) if isinstance(cmd, (list, tuple)) else [cmd]
            if argv and argv[0] in ("sudo", "/usr/bin/sudo"):
                helper.append(argv)
                return "ok\n"
            if argv and argv[0] == "podman" and "inspect" in argv:
                name = str(argv[-1])
                return "5252\n" if "_db_" in name else "4242\n"
            if argv and argv[0] == "podman" and "exec" in argv and "addr" in argv:
                dev = str(argv[-1])
                return "2: %s    inet 192.168.1.40/24 brd 192.168.1.255 scope global %s\n" % (dev, dev)
            if argv and argv[0] == "podman" and "ps" in argv:
                return '[{"Names":["hostlanon_server_1"],"State":"running","Labels":{"com.docker.compose.project":"omarchy-hostlanon"}},{"Names":["frontlan_frontend_1"],"State":"running","Labels":{"com.docker.compose.project":"omarchy-frontlan"}}]'
            if argv and argv[0] in ("podman", "docker") and "compose" in argv:
                return ""
            if argv and argv[0] == "ip":
                if "-o" in argv and "route" in argv:
                    return "default via 192.168.1.1 dev enp5s0\n"
                if "-j" in argv:
                    return '[{"ifname": "enp5s0", "link_type": "ether"}]'
                if "-d" in argv:
                    return "enp5s0: <BROADCAST,MULTICAST,UP> mtu 1500\n"
                return ""
            if argv and argv[0] == "ls" and str(argv[-1]).endswith("/wireless"):
                raise RuntimeError("ls: cannot access wireless")
            if argv and argv[0] == "iw":
                raise RuntimeError("iw: not a wireless interface")
            return ""

        with tempfile.TemporaryDirectory() as tmp:
            root = os.path.join(tmp, "root")
            with mock.patch.object(agent.os.path, "expanduser", return_value=root), mock.patch.object(agent.shutil, "which", side_effect=lambda name: "/bin/podman" if name == "podman" else None), mock.patch.object(agent, "run", side_effect=fake_run), mock.patch.object(agent.socket, "gethostname", return_value="quito"):
                agent.app_install({"apps": [{"appId": "hostlan", "compose": host_compose}]})
                off = (Path(root) / "hostlan" / "compose.yml").read_text()
                self.assertIn("network_mode: host", off)
                self.assertRegex(off, r"(?m)^\s*hostname:\s*\S+")
                self.assertNotIn("hostname: quito", off)
                self.assertFalse(any("lan-macvlan-add" in row for row in helper))

                helper.clear()
                agent.app_install({"apps": [{"appId": "hostlanon", "compose": host_compose, "lanIdentity": True, "port": 8080}]})
                on = (Path(root) / "hostlanon" / "compose.yml").read_text()
                self.assertNotIn("network_mode: host", on)
                self.assertNotIn("driver: macvlan", on)
                self.assertIn("127.0.0.1:", on)
                self.assertTrue(any("lan-macvlan-add" in row and "mc-hostlanon" in row for row in helper))
                self.assertTrue(any("lan-macvlan-attach" in row and "mc-hostlanon" in row and "4242" in row for row in helper))

                helper.clear()
                agent.app_control({"appId": "hostlanon", "verb": "stop"})
                self.assertTrue(any("lan-macvlan-del" in row and "mc-hostlanon" in row for row in helper))
                helper.clear()
                agent.app_control({"appId": "hostlanon", "verb": "start"})
                self.assertTrue(any("lan-macvlan-attach" in row and "mc-hostlanon" in row and "4242" in row for row in helper))
                helper.clear()
                agent.app_control({"appId": "hostlanon", "verb": "restart"})
                self.assertTrue(any("lan-macvlan-attach" in row and "mc-hostlanon" in row and "4242" in row for row in helper))

                helper.clear()
                agent.app_install({"apps": [{"appId": "twolan", "compose": two_compose, "lanIdentity": True, "web": {"service": "web", "port": 8080}}]})
                two = (Path(root) / "twolan" / "compose.yml").read_text()
                self.assertNotIn("driver: macvlan", two)
                self.assertTrue(any("lan-macvlan-attach" in row and "mc-twolan" in row and "4242" in row for row in helper))
                self.assertFalse(any("lan-macvlan-attach" in row and "5252" in row for row in helper))
                self.assertTrue(any("lan-macvlan-add" in row and "mc-twolan" in row for row in helper))

                helper.clear()
                state = agent.app_control({"appId": "hostlanon", "verb": "state"})
                self.assertEqual(state.get("state"), "running")
                self.assertEqual(state.get("lanAddress"), "192.168.1.40")

                helper.clear()
                agent.app_remove({"appId": "hostlanon"})
                self.assertTrue(any("lan-macvlan-del" in row and "mc-hostlanon" in row for row in helper))

                helper.clear()
                baked = (
                    "services:\n  server:\n    image: x\n    hostname: hostlanon\n    networks:\n      - lan\n"
                    "networks:\n  lan:\n    name: mc-hostlanon\n    driver: macvlan\n    driver_opts:\n      parent: mc-hostlanon\n      mode: bridge\n"
                )
                agent.app_install({"apps": [{"appId": "hostlanfix", "compose": baked, "lanIdentity": True}]})
                fixed = (Path(root) / "hostlanfix" / "compose.yml").read_text()
                self.assertNotIn("driver: macvlan", fixed)
                self.assertNotRegex(fixed, r"(?m)^\s*-\s*lan\s*$")
                self.assertTrue(any("lan-macvlan-attach" in row and "mc-hostlanfix" in row and "4242" in row for row in helper))

                helper.clear()
                indent_compose = "services:\n    server:\n        image: x\n        network_mode: host\n"
                agent.app_install({"apps": [{"appId": "indentoff", "compose": indent_compose}]})
                indent_off = (Path(root) / "indentoff" / "compose.yml").read_text()
                self.assertIn("network_mode: host", indent_off)
                self.assertRegex(indent_off, r"(?m)^\s*hostname:\s*\S+")
                self.assertNotIn("hostname: quito", indent_off)

                helper.clear()
                agent.app_install({"apps": [{"appId": "indenton", "compose": indent_compose, "lanIdentity": True, "port": 8080}]})
                indent_on = (Path(root) / "indenton" / "compose.yml").read_text()
                self.assertNotIn("network_mode: host", indent_on)
                self.assertNotIn("driver: macvlan", indent_on)
                self.assertTrue(any("lan-macvlan-attach" in row and "mc-indenton" in row and "4242" in row for row in helper))

                helper.clear()
                front_compose = "services:\n  db:\n    image: y\n    networks:\n      - private\n  frontend:\n    image: x\n    networks:\n      - private\nnetworks:\n  private:\n    driver: bridge\n"
                agent.app_install({"apps": [{"appId": "frontlan", "compose": front_compose, "lanIdentity": True, "web": {"service": "frontend", "port": 8080}}]})
                front = (Path(root) / "frontlan" / "compose.yml").read_text()
                self.assertIn("private", front)
                self.assertRegex(front, r"(?m)^  frontend:\n(?:    .*\n)*    hostname:")
                self.assertTrue(any("lan-macvlan-attach" in row and "mc-frontlan" in row and "4242" in row for row in helper))
                self.assertFalse(any("lan-macvlan-attach" in row and "5252" in row for row in helper))
                self.assertEqual(json.loads((Path(root) / "frontlan" / "lan.json").read_text()).get("web"), "frontend")
                helper.clear()
                agent.app_control({"appId": "frontlan", "verb": "stop"})
                helper.clear()
                agent.app_control({"appId": "frontlan", "verb": "start"})
                self.assertTrue(any("lan-macvlan-attach" in row and "4242" in row for row in helper))
                self.assertFalse(any("lan-macvlan-attach" in row and "5252" in row for row in helper))
                self.assertEqual(json.loads((Path(root) / "frontlan" / "lan.json").read_text()).get("web"), "frontend")
                helper.clear()
                agent.app_control({"appId": "frontlan", "verb": "restart"})
                self.assertTrue(any("lan-macvlan-attach" in row and "4242" in row for row in helper))
                self.assertFalse(any("lan-macvlan-attach" in row and "5252" in row for row in helper))
                self.assertEqual(json.loads((Path(root) / "frontlan" / "lan.json").read_text()).get("web"), "frontend")

    def test_app_install_uses_the_chosen_lan_name(self):
        compose = "services:\n  web:\n    image: x\n"
        helper = []

        def fake_run(cmd, **kw):
            argv = list(cmd) if isinstance(cmd, (list, tuple)) else [cmd]
            if argv and argv[0] in ("sudo", "/usr/bin/sudo"):
                helper.append(argv)
                return "ok\n"
            if argv and argv[0] == "podman" and "inspect" in argv:
                return "4242\n"
            if argv and argv[0] in ("podman", "docker") and "compose" in argv:
                if "ps" in argv:
                    return '[{"State":"running"}]'
                return ""
            if argv and argv[0] == "podman" and "ps" in argv:
                return '[{"Names":["namedlan_web_1"],"State":"running","Labels":{"com.docker.compose.project":"omarchy-namedlan"}}]'
            if argv and argv[0] == "ip":
                if "-o" in argv and "route" in argv:
                    return "default via 192.168.1.1 dev enp5s0\n"
                if "-j" in argv:
                    return '[{"ifname": "enp5s0", "link_type": "ether"}]'
                if "-d" in argv:
                    return "enp5s0: <BROADCAST,MULTICAST,UP> mtu 1500\n"
                return ""
            if argv and argv[0] == "ls" and str(argv[-1]).endswith("/wireless"):
                raise RuntimeError("ls: cannot access wireless")
            if argv and argv[0] == "iw":
                raise RuntimeError("iw: not a wireless interface")
            return ""

        with tempfile.TemporaryDirectory() as tmp:
            root = os.path.join(tmp, "root")
            with mock.patch.object(agent.os.path, "expanduser", return_value=root), mock.patch.object(agent.shutil, "which", side_effect=lambda name: "/bin/podman" if name == "podman" else None), mock.patch.object(agent, "run", side_effect=fake_run), mock.patch.object(agent.socket, "gethostname", return_value="quito"):
                agent.app_install({"apps": [{"appId": "namedlan", "compose": compose, "lanIdentity": True, "lanName": "HA.local", "port": 8080}]})
                on = (Path(root) / "namedlan" / "compose.yml").read_text()
                self.assertRegex(on, r"(?m)^\s*hostname:\s*ha\s*$")
                self.assertEqual(json.loads((Path(root) / "namedlan" / "lan.json").read_text()).get("lanName"), "ha")
                agent.app_install({"apps": [{"appId": "namedoff", "compose": compose, "lanName": "ha"}]})
                self.assertFalse((Path(root) / "namedoff" / "lan.json").exists())
                with self.assertRaisesRegex(RuntimeError, "already used"):
                    agent.app_install({"apps": [{"appId": "namedtwo", "compose": compose, "lanIdentity": True, "lanName": "ha", "port": 8080}]})
                self.assertFalse((Path(root) / "namedtwo").exists())
                with self.assertRaisesRegex(RuntimeError, "cannot use this server"):
                    agent.app_install({"apps": [{"appId": "namedhost", "compose": compose, "lanIdentity": True, "lanName": "quito", "port": 8080}]})
                self.assertFalse((Path(root) / "namedhost").exists())
                agent.app_install({"apps": [{"appId": "quito", "compose": compose, "lanIdentity": True, "lanName": "desk", "port": 8080}]})
                self.assertEqual(json.loads((Path(root) / "quito" / "lan.json").read_text()).get("lanName"), "desk")
            with mock.patch.object(agent.os.path, "expanduser", return_value=root), mock.patch.object(agent.shutil, "which", side_effect=lambda name: "/bin/podman" if name == "podman" else None), mock.patch.object(agent, "run", side_effect=fake_run), mock.patch.object(agent.socket, "gethostname", return_value="emptyhost"):
                agent.app_install({"apps": [{"appId": "emptyhost", "compose": compose, "lanIdentity": True, "port": 8080}]})
                self.assertEqual(json.loads((Path(root) / "emptyhost" / "lan.json").read_text()).get("lanName"), "emptyhost-app")

    def test_joined_uniqueness_uses_the_lan_service_hostname_when_lan_name_is_missing(self):
        compose = "services:\n  web:\n    image: x\n"

        def fake_run(cmd, **kw):
            argv = list(cmd) if isinstance(cmd, (list, tuple)) else [cmd]
            if argv and argv[0] in ("sudo", "/usr/bin/sudo"):
                return "ok\n"
            if argv and argv[0] == "podman" and "inspect" in argv:
                return "4242\n"
            if argv and argv[0] in ("podman", "docker") and "compose" in argv:
                if "ps" in argv:
                    return '[{"State":"running"}]'
                return ""
            if argv and argv[0] == "podman" and "ps" in argv:
                return '[{"Names":["web_1"],"State":"running","Labels":{"com.docker.compose.project":"omarchy-web"}}]'
            if argv and argv[0] == "ip":
                if "-o" in argv and "route" in argv:
                    return "default via 192.168.1.1 dev enp5s0\n"
                if "-j" in argv:
                    return '[{"ifname": "enp5s0", "link_type": "ether"}]'
                if "-d" in argv:
                    return "enp5s0: <BROADCAST,MULTICAST,UP> mtu 1500\n"
                return ""
            if argv and argv[0] == "ls" and str(argv[-1]).endswith("/wireless"):
                raise RuntimeError("ls: cannot access wireless")
            if argv and argv[0] == "iw":
                raise RuntimeError("iw: not a wireless interface")
            return ""

        with tempfile.TemporaryDirectory() as tmp:
            root = os.path.join(tmp, "root")
            os.makedirs(os.path.join(root, "oldlan"))
            Path(root, "oldlan", "lan.json").write_text(json.dumps({"lanIdentity": True, "lanMacvlan": "mc-oldlan", "web": "frontend"}))
            Path(root, "oldlan", "compose.yml").write_text("services:\n  db:\n    image: y\n    hostname: sidecar\n  frontend:\n    image: x\n    hostname: frontlan\n")
            with mock.patch.object(agent.os.path, "expanduser", return_value=root), mock.patch.object(agent.shutil, "which", side_effect=lambda name: "/bin/podman" if name == "podman" else None), mock.patch.object(agent, "run", side_effect=fake_run), mock.patch.object(agent.socket, "gethostname", return_value="quito"):
                with self.assertRaisesRegex(RuntimeError, "already used"):
                    agent.app_install({"apps": [{"appId": "takenfront", "compose": compose, "lanIdentity": True, "lanName": "frontlan", "port": 8080}]})
                agent.app_install({"apps": [{"appId": "takeside", "compose": compose, "lanIdentity": True, "lanName": "sidecar", "port": 8080}]})
                self.assertEqual(json.loads((Path(root) / "takeside" / "lan.json").read_text()).get("lanName"), "sidecar")

    def test_two_joined_lan_installs_cannot_claim_the_same_name_at_once(self):
        compose = "services:\n  web:\n    image: x\n"
        entered = {"n": 0}
        gate = threading.Event()
        count_lock = threading.Lock()
        real_listdir = os.listdir

        def fake_run(cmd, **kw):
            argv = list(cmd) if isinstance(cmd, (list, tuple)) else [cmd]
            if argv and argv[0] in ("sudo", "/usr/bin/sudo"):
                return "ok\n"
            if argv and argv[0] == "podman" and "inspect" in argv:
                return "4242\n"
            if argv and argv[0] in ("podman", "docker") and "compose" in argv:
                if "ps" in argv:
                    return '[{"State":"running"}]'
                return ""
            if argv and argv[0] == "podman" and "ps" in argv:
                return '[{"Names":["web_1"],"State":"running","Labels":{"com.docker.compose.project":"omarchy-web"}}]'
            if argv and argv[0] == "ip":
                if "-o" in argv and "route" in argv:
                    return "default via 192.168.1.1 dev enp5s0\n"
                if "-j" in argv:
                    return '[{"ifname": "enp5s0", "link_type": "ether"}]'
                if "-d" in argv:
                    return "enp5s0: <BROADCAST,MULTICAST,UP> mtu 1500\n"
                return ""
            if argv and argv[0] == "ls" and str(argv[-1]).endswith("/wireless"):
                raise RuntimeError("ls: cannot access wireless")
            if argv and argv[0] == "iw":
                raise RuntimeError("iw: not a wireless interface")
            return ""

        def slow_listdir(path):
            with count_lock:
                entered["n"] += 1
                if entered["n"] >= 2:
                    gate.set()
            gate.wait(timeout=0.3)
            return real_listdir(path)

        with tempfile.TemporaryDirectory() as tmp:
            root = os.path.join(tmp, "root")
            os.makedirs(root)
            results = []

            def install(app_id):
                try:
                    agent.app_install({"apps": [{"appId": app_id, "compose": compose, "lanIdentity": True, "lanName": "ha", "port": 8080}]})
                    results.append(("ok", app_id))
                except Exception as err:
                    results.append(("err", str(err)))

            with mock.patch.object(agent.os.path, "expanduser", return_value=root), mock.patch.object(agent.shutil, "which", side_effect=lambda name: "/bin/podman" if name == "podman" else None), mock.patch.object(agent, "run", side_effect=fake_run), mock.patch.object(agent.socket, "gethostname", return_value="quito"), mock.patch.object(agent.os, "listdir", side_effect=slow_listdir):
                threads = [threading.Thread(target=install, args=(app_id,)) for app_id in ("raceone", "racetwo")]
                for thread in threads:
                    thread.start()
                for thread in threads:
                    thread.join(timeout=5)
            self.assertEqual(sorted(kind for kind, _ in results), ["err", "ok"])
            self.assertTrue(any("already used" in detail for kind, detail in results if kind == "err"))
            kept = [name for name in ("raceone", "racetwo") if (Path(root) / name / "lan.json").exists()]
            self.assertEqual(len(kept), 1)
            self.assertEqual(json.loads((Path(root) / kept[0] / "lan.json").read_text()).get("lanName"), "ha")

    def test_a_failed_joined_lan_install_does_not_keep_the_chosen_name(self):
        compose = "services:\n  web:\n    image: x\n"

        def fake_run(cmd, **kw):
            argv = list(cmd) if isinstance(cmd, (list, tuple)) else [cmd]
            if argv and argv[0] in ("sudo", "/usr/bin/sudo"):
                return "ok\n"
            if argv and argv[0] == "podman" and "inspect" in argv:
                return "4242\n"
            if argv and argv[0] in ("podman", "docker") and "compose" in argv:
                if "up" in argv:
                    raise RuntimeError("compose up failed")
                if "ps" in argv:
                    return '[{"State":"running"}]'
                return ""
            if argv and argv[0] == "podman" and "ps" in argv:
                return '[{"Names":["web_1"],"State":"running","Labels":{"com.docker.compose.project":"omarchy-web"}}]'
            if argv and argv[0] == "ip":
                if "-o" in argv and "route" in argv:
                    return "default via 192.168.1.1 dev enp5s0\n"
                if "-j" in argv:
                    return '[{"ifname": "enp5s0", "link_type": "ether"}]'
                if "-d" in argv:
                    return "enp5s0: <BROADCAST,MULTICAST,UP> mtu 1500\n"
                return ""
            if argv and argv[0] == "ls" and str(argv[-1]).endswith("/wireless"):
                raise RuntimeError("ls: cannot access wireless")
            if argv and argv[0] == "iw":
                raise RuntimeError("iw: not a wireless interface")
            return ""

        with tempfile.TemporaryDirectory() as tmp:
            root = os.path.join(tmp, "root")
            with mock.patch.object(agent.os.path, "expanduser", return_value=root), mock.patch.object(agent.shutil, "which", side_effect=lambda name: "/bin/podman" if name == "podman" else None), mock.patch.object(agent, "run", side_effect=fake_run), mock.patch.object(agent.socket, "gethostname", return_value="quito"):
                with self.assertRaisesRegex(RuntimeError, "compose up failed"):
                    agent.app_install({"apps": [{"appId": "namedfail", "compose": compose, "lanIdentity": True, "lanName": "ha", "port": 8080}]})
                self.assertFalse((Path(root) / "namedfail").exists())
            def ok_run(cmd, **kw):
                argv = list(cmd) if isinstance(cmd, (list, tuple)) else [cmd]
                if argv and argv[0] in ("podman", "docker") and "compose" in argv and "up" in argv:
                    return ""
                return fake_run(cmd, **kw)
            with mock.patch.object(agent.os.path, "expanduser", return_value=root), mock.patch.object(agent.shutil, "which", side_effect=lambda name: "/bin/podman" if name == "podman" else None), mock.patch.object(agent, "run", side_effect=ok_run), mock.patch.object(agent.socket, "gethostname", return_value="quito"):
                agent.app_install({"apps": [{"appId": "namednext", "compose": compose, "lanIdentity": True, "lanName": "ha", "port": 8080}]})
                self.assertEqual(json.loads((Path(root) / "namednext" / "lan.json").read_text()).get("lanName"), "ha")

    def test_a_refused_joined_lan_install_does_not_drop_an_existing_lan(self):
        compose = "services:\n  web:\n    image: x\n"
        helper = []

        def fake_run(cmd, **kw):
            argv = list(cmd) if isinstance(cmd, (list, tuple)) else [cmd]
            if argv and argv[0] in ("sudo", "/usr/bin/sudo"):
                helper.append(argv)
                return "ok\n"
            if argv and argv[0] == "podman" and "inspect" in argv:
                return "4242\n"
            if argv and argv[0] in ("podman", "docker") and "compose" in argv:
                if "ps" in argv:
                    return '[{"State":"running"}]'
                return ""
            if argv and argv[0] == "podman" and "ps" in argv:
                return '[{"Names":["web_1"],"State":"running","Labels":{"com.docker.compose.project":"omarchy-web"}}]'
            if argv and argv[0] == "ip":
                if "-o" in argv and "route" in argv:
                    return "default via 192.168.1.1 dev enp5s0\n"
                if "-j" in argv:
                    return '[{"ifname": "enp5s0", "link_type": "ether"}]'
                if "-d" in argv:
                    return "enp5s0: <BROADCAST,MULTICAST,UP> mtu 1500\n"
                return ""
            if argv and argv[0] == "ls" and str(argv[-1]).endswith("/wireless"):
                raise RuntimeError("ls: cannot access wireless")
            if argv and argv[0] == "iw":
                raise RuntimeError("iw: not a wireless interface")
            return ""

        with tempfile.TemporaryDirectory() as tmp:
            root = os.path.join(tmp, "root")
            with mock.patch.object(agent.os.path, "expanduser", return_value=root), mock.patch.object(agent.shutil, "which", side_effect=lambda name: "/bin/podman" if name == "podman" else None), mock.patch.object(agent, "run", side_effect=fake_run), mock.patch.object(agent.socket, "gethostname", return_value="quito"):
                agent.app_install({"apps": [{"appId": "keepme", "compose": compose, "lanIdentity": True, "lanName": "keep", "port": 8080}]})
                agent.app_install({"apps": [{"appId": "holder", "compose": compose, "lanIdentity": True, "lanName": "ha", "port": 8080}]})
                helper.clear()
                with self.assertRaisesRegex(RuntimeError, "already used"):
                    agent.app_install({"apps": [{"appId": "keepme", "compose": compose, "lanIdentity": True, "lanName": "ha", "port": 8080}]})
                self.assertFalse(any("lan-macvlan-del" in row and "mc-keepme" in row for row in helper))
                self.assertEqual(json.loads((Path(root) / "keepme" / "lan.json").read_text()).get("lanName"), "keep")
                self.assertTrue((Path(root) / "keepme" / "compose.yml").exists())

    def test_a_failed_joined_lan_install_does_not_keep_a_leftover_name(self):
        compose = "services:\n  web:\n    image: x\n"

        def fake_run(cmd, **kw):
            argv = list(cmd) if isinstance(cmd, (list, tuple)) else [cmd]
            if argv and argv[0] in ("sudo", "/usr/bin/sudo"):
                return "ok\n"
            if argv and argv[0] == "podman" and "inspect" in argv:
                return "4242\n"
            if argv and argv[0] in ("podman", "docker") and "compose" in argv:
                if "up" in argv:
                    raise RuntimeError("compose up failed")
                if "ps" in argv:
                    return '[{"State":"running"}]'
                return ""
            if argv and argv[0] == "podman" and "ps" in argv:
                return '[{"Names":["web_1"],"State":"running","Labels":{"com.docker.compose.project":"omarchy-web"}}]'
            if argv and argv[0] == "ip":
                if "-o" in argv and "route" in argv:
                    return "default via 192.168.1.1 dev enp5s0\n"
                if "-j" in argv:
                    return '[{"ifname": "enp5s0", "link_type": "ether"}]'
                if "-d" in argv:
                    return "enp5s0: <BROADCAST,MULTICAST,UP> mtu 1500\n"
                return ""
            if argv and argv[0] == "ls" and str(argv[-1]).endswith("/wireless"):
                raise RuntimeError("ls: cannot access wireless")
            if argv and argv[0] == "iw":
                raise RuntimeError("iw: not a wireless interface")
            return ""

        with tempfile.TemporaryDirectory() as tmp:
            root = os.path.join(tmp, "root")
            leftover = os.path.join(root, "namedleft")
            os.makedirs(leftover)
            with mock.patch.object(agent.os.path, "expanduser", return_value=root), mock.patch.object(agent.shutil, "which", side_effect=lambda name: "/bin/podman" if name == "podman" else None), mock.patch.object(agent, "run", side_effect=fake_run), mock.patch.object(agent.socket, "gethostname", return_value="quito"):
                with self.assertRaisesRegex(RuntimeError, "compose up failed"):
                    agent.app_install({"apps": [{"appId": "namedleft", "compose": compose, "lanIdentity": True, "lanName": "ha", "port": 8080}]})
                meta_path = Path(leftover) / "lan.json"
                if meta_path.exists():
                    self.assertNotEqual(json.loads(meta_path.read_text()).get("lanName"), "ha")
            def ok_run(cmd, **kw):
                argv = list(cmd) if isinstance(cmd, (list, tuple)) else [cmd]
                if argv and argv[0] in ("podman", "docker") and "compose" in argv and "up" in argv:
                    return ""
                return fake_run(cmd, **kw)
            with mock.patch.object(agent.os.path, "expanduser", return_value=root), mock.patch.object(agent.shutil, "which", side_effect=lambda name: "/bin/podman" if name == "podman" else None), mock.patch.object(agent, "run", side_effect=ok_run), mock.patch.object(agent.socket, "gethostname", return_value="quito"):
                agent.app_install({"apps": [{"appId": "namedafter", "compose": compose, "lanIdentity": True, "lanName": "ha", "port": 8080}]})
                self.assertEqual(json.loads((Path(root) / "namedafter" / "lan.json").read_text()).get("lanName"), "ha")

    def test_a_failed_joined_lan_reinstall_keeps_the_existing_lan_name(self):
        compose = "services:\n  web:\n    image: x\n"
        helper = []
        fail_up = {"on": False}

        def fake_run(cmd, **kw):
            argv = list(cmd) if isinstance(cmd, (list, tuple)) else [cmd]
            if argv and argv[0] in ("sudo", "/usr/bin/sudo"):
                helper.append(argv)
                return "ok\n"
            if argv and argv[0] == "podman" and "inspect" in argv:
                return "4242\n"
            if argv and argv[0] in ("podman", "docker") and "compose" in argv:
                if "up" in argv and fail_up["on"]:
                    raise RuntimeError("compose up failed")
                if "ps" in argv:
                    return '[{"State":"running"}]'
                return ""
            if argv and argv[0] == "podman" and "ps" in argv:
                return '[{"Names":["web_1"],"State":"running","Labels":{"com.docker.compose.project":"omarchy-web"}}]'
            if argv and argv[0] == "ip":
                if "-o" in argv and "route" in argv:
                    return "default via 192.168.1.1 dev enp5s0\n"
                if "-j" in argv:
                    return '[{"ifname": "enp5s0", "link_type": "ether"}]'
                if "-d" in argv:
                    return "enp5s0: <BROADCAST,MULTICAST,UP> mtu 1500\n"
                return ""
            if argv and argv[0] == "ls" and str(argv[-1]).endswith("/wireless"):
                raise RuntimeError("ls: cannot access wireless")
            if argv and argv[0] == "iw":
                raise RuntimeError("iw: not a wireless interface")
            return ""

        with tempfile.TemporaryDirectory() as tmp:
            root = os.path.join(tmp, "root")
            with mock.patch.object(agent.os.path, "expanduser", return_value=root), mock.patch.object(agent.shutil, "which", side_effect=lambda name: "/bin/podman" if name == "podman" else None), mock.patch.object(agent, "run", side_effect=fake_run), mock.patch.object(agent.socket, "gethostname", return_value="quito"):
                agent.app_install({"apps": [{"appId": "keepre", "compose": compose, "lanIdentity": True, "lanName": "keep", "port": 8080}]})
                helper.clear()
                fail_up["on"] = True
                with self.assertRaisesRegex(RuntimeError, "compose up failed"):
                    agent.app_install({"apps": [{"appId": "keepre", "compose": compose, "lanIdentity": True, "lanName": "desk", "port": 8080}]})
                self.assertFalse(any("lan-macvlan-del" in row and "mc-keepre" in row for row in helper))
                self.assertEqual(json.loads((Path(root) / "keepre" / "lan.json").read_text()).get("lanName"), "keep")
                self.assertRegex((Path(root) / "keepre" / "compose.yml").read_text(), r"(?m)^\s*hostname:\s*keep\s*$")
            fail_up["on"] = False
            with mock.patch.object(agent.os.path, "expanduser", return_value=root), mock.patch.object(agent.shutil, "which", side_effect=lambda name: "/bin/podman" if name == "podman" else None), mock.patch.object(agent, "run", side_effect=fake_run), mock.patch.object(agent.socket, "gethostname", return_value="quito"):
                agent.app_install({"apps": [{"appId": "takenext", "compose": compose, "lanIdentity": True, "lanName": "desk", "port": 8080}]})
                self.assertEqual(json.loads((Path(root) / "takenext" / "lan.json").read_text()).get("lanName"), "desk")

    def test_a_failed_joined_lan_reinstall_restores_env_when_lan_setup_fails(self):
        compose = "services:\n  web:\n    image: x\n"
        wired = {"on": True}

        def fake_run(cmd, **kw):
            argv = list(cmd) if isinstance(cmd, (list, tuple)) else [cmd]
            if argv and argv[0] in ("sudo", "/usr/bin/sudo"):
                return "ok\n"
            if argv and argv[0] == "podman" and "inspect" in argv:
                return "4242\n"
            if argv and argv[0] in ("podman", "docker") and "compose" in argv:
                if "ps" in argv:
                    return '[{"State":"running"}]'
                return ""
            if argv and argv[0] == "podman" and "ps" in argv:
                return '[{"Names":["web_1"],"State":"running","Labels":{"com.docker.compose.project":"omarchy-web"}}]'
            if argv and argv[0] == "ip":
                if not wired["on"]:
                    return ""
                if "-o" in argv and "route" in argv:
                    return "default via 192.168.1.1 dev enp5s0\n"
                if "-j" in argv:
                    return '[{"ifname": "enp5s0", "link_type": "ether"}]'
                if "-d" in argv:
                    return "enp5s0: <BROADCAST,MULTICAST,UP> mtu 1500\n"
                return ""
            if argv and argv[0] == "ls" and str(argv[-1]).endswith("/wireless"):
                raise RuntimeError("ls: cannot access wireless")
            if argv and argv[0] == "iw":
                raise RuntimeError("iw: not a wireless interface")
            return ""

        with tempfile.TemporaryDirectory() as tmp:
            root = os.path.join(tmp, "root")
            with mock.patch.object(agent.os.path, "expanduser", return_value=root), mock.patch.object(agent.shutil, "which", side_effect=lambda name: "/bin/podman" if name == "podman" else None), mock.patch.object(agent, "run", side_effect=fake_run), mock.patch.object(agent.socket, "gethostname", return_value="quito"):
                agent.app_install({"apps": [{"appId": "keepenv", "compose": compose, "lanIdentity": True, "lanName": "keep", "port": 8080}]})
                Path(root, "keepenv", ".env").write_text("KEEP=1\n")
                wired["on"] = False
                with self.assertRaisesRegex(RuntimeError, "wired"):
                    agent.app_install({"apps": [{"appId": "keepenv", "compose": compose, "lanIdentity": True, "lanName": "keep", "port": 8080, "libraries": {"FOO": "inside"}}]})
                self.assertEqual(Path(root, "keepenv", ".env").read_text(), "KEEP=1\n")
                self.assertEqual(json.loads((Path(root) / "keepenv" / "lan.json").read_text()).get("lanName"), "keep")

    def test_a_failed_joined_lan_reinstall_leaves_the_live_app_running(self):
        compose = "services:\n  web:\n    image: x\n"
        wired = {"on": True}
        events = []

        def fake_run(cmd, **kw):
            argv = list(cmd) if isinstance(cmd, (list, tuple)) else [cmd]
            if argv and argv[0] in ("sudo", "/usr/bin/sudo"):
                return "ok\n"
            if argv and argv[0] == "podman" and "inspect" in argv:
                return "4242\n"
            if argv and argv[0] in ("podman", "docker") and "compose" in argv:
                if "down" in argv:
                    events.append("down")
                if "up" in argv:
                    events.append("up")
                if "ps" in argv:
                    return '[{"State":"running"}]'
                return ""
            if argv and argv[0] == "podman" and "ps" in argv:
                return '[{"Names":["web_1"],"State":"running","Labels":{"com.docker.compose.project":"omarchy-web"}}]'
            if argv and argv[0] == "ip":
                if not wired["on"]:
                    return ""
                if "-o" in argv and "route" in argv:
                    return "default via 192.168.1.1 dev enp5s0\n"
                if "-j" in argv:
                    return '[{"ifname": "enp5s0", "link_type": "ether"}]'
                if "-d" in argv:
                    return "enp5s0: <BROADCAST,MULTICAST,UP> mtu 1500\n"
                return ""
            if argv and argv[0] == "ls" and str(argv[-1]).endswith("/wireless"):
                raise RuntimeError("ls: cannot access wireless")
            if argv and argv[0] == "iw":
                raise RuntimeError("iw: not a wireless interface")
            return ""

        with tempfile.TemporaryDirectory() as tmp:
            root = os.path.join(tmp, "root")
            with mock.patch.object(agent.os.path, "expanduser", return_value=root), mock.patch.object(agent.shutil, "which", side_effect=lambda name: "/bin/podman" if name == "podman" else None), mock.patch.object(agent, "run", side_effect=fake_run), mock.patch.object(agent.socket, "gethostname", return_value="quito"):
                agent.app_install({"apps": [{"appId": "keeprun", "compose": compose, "lanIdentity": True, "lanName": "keep", "port": 8080}]})
                events.clear()
                wired["on"] = False
                with self.assertRaisesRegex(RuntimeError, "wired"):
                    agent.app_install({"apps": [{"appId": "keeprun", "compose": compose, "lanIdentity": True, "lanName": "desk", "port": 8080}]})
                self.assertEqual(events, [])
                self.assertEqual(json.loads((Path(root) / "keeprun" / "lan.json").read_text()).get("lanName"), "keep")

    def test_a_failed_joined_lan_reinstall_restores_compose_omarchy_yml(self):
        compose = "services:\n  web:\n    image: x\n"
        fail_up = {"on": False}

        def fake_run(cmd, **kw):
            argv = list(cmd) if isinstance(cmd, (list, tuple)) else [cmd]
            if argv and argv[0] in ("sudo", "/usr/bin/sudo"):
                return "ok\n"
            if argv and argv[0] == "podman" and "inspect" in argv:
                return "4242\n"
            if argv and argv[0] in ("podman", "docker") and "compose" in argv:
                if "up" in argv and fail_up["on"]:
                    raise RuntimeError("compose up failed")
                if "ps" in argv:
                    return '[{"State":"running"}]'
                return ""
            if argv and argv[0] == "podman" and "ps" in argv:
                return '[{"Names":["web_1"],"State":"running","Labels":{"com.docker.compose.project":"omarchy-web"}}]'
            if argv and argv[0] == "ip":
                if "-o" in argv and "route" in argv:
                    return "default via 192.168.1.1 dev enp5s0\n"
                if "-j" in argv:
                    return '[{"ifname": "enp5s0", "link_type": "ether"}]'
                if "-d" in argv:
                    return "enp5s0: <BROADCAST,MULTICAST,UP> mtu 1500\n"
                return ""
            if argv and argv[0] == "ls" and str(argv[-1]).endswith("/wireless"):
                raise RuntimeError("ls: cannot access wireless")
            if argv and argv[0] == "iw":
                raise RuntimeError("iw: not a wireless interface")
            return ""

        with tempfile.TemporaryDirectory() as tmp:
            root = os.path.join(tmp, "root")
            with mock.patch.object(agent.os.path, "expanduser", return_value=root), mock.patch.object(agent.shutil, "which", side_effect=lambda name: "/bin/podman" if name == "podman" else None), mock.patch.object(agent, "run", side_effect=fake_run), mock.patch.object(agent.socket, "gethostname", return_value="quito"):
                agent.app_install({"apps": [{"appId": "keepold", "compose": compose, "lanIdentity": True, "lanName": "keep", "port": 8080}]})
                old = Path(root, "keepold", "compose.yml")
                old.rename(Path(root, "keepold", "compose.omarchy.yml"))
                fail_up["on"] = True
                with self.assertRaisesRegex(RuntimeError, "compose up failed"):
                    agent.app_install({"apps": [{"appId": "keepold", "compose": compose, "lanIdentity": True, "lanName": "desk", "port": 8080}]})
                self.assertRegex((Path(root) / "keepold" / "compose.omarchy.yml").read_text(), r"(?m)^\s*hostname:\s*keep\s*$")
                kept = Path(root) / "keepold" / "compose.yml"
                if kept.exists():
                    self.assertRegex(kept.read_text(), r"(?m)^\s*hostname:\s*keep\s*$")
                self.assertEqual(json.loads((Path(root) / "keepold" / "lan.json").read_text()).get("lanName"), "keep")

    def test_a_failed_joined_lan_reinstall_does_not_let_another_app_take_the_old_name(self):
        compose = "services:\n  web:\n    image: x\n"
        entered = threading.Event()
        release = threading.Event()
        renaming = {"on": False}

        def fake_run(cmd, **kw):
            argv = list(cmd) if isinstance(cmd, (list, tuple)) else [cmd]
            if argv and argv[0] in ("sudo", "/usr/bin/sudo"):
                return "ok\n"
            if argv and argv[0] == "podman" and "inspect" in argv:
                return "4242\n"
            if argv and argv[0] in ("podman", "docker") and "compose" in argv:
                if "up" in argv and renaming["on"]:
                    entered.set()
                    release.wait(timeout=1)
                    raise RuntimeError("compose up failed")
                if "ps" in argv:
                    return '[{"State":"running"}]'
                return ""
            if argv and argv[0] == "podman" and "ps" in argv:
                return '[{"Names":["web_1"],"State":"running","Labels":{"com.docker.compose.project":"omarchy-web"}}]'
            if argv and argv[0] == "ip":
                if "-o" in argv and "route" in argv:
                    return "default via 192.168.1.1 dev enp5s0\n"
                if "-j" in argv:
                    return '[{"ifname": "enp5s0", "link_type": "ether"}]'
                if "-d" in argv:
                    return "enp5s0: <BROADCAST,MULTICAST,UP> mtu 1500\n"
                return ""
            if argv and argv[0] == "ls" and str(argv[-1]).endswith("/wireless"):
                raise RuntimeError("ls: cannot access wireless")
            if argv and argv[0] == "iw":
                raise RuntimeError("iw: not a wireless interface")
            return ""

        with tempfile.TemporaryDirectory() as tmp:
            root = os.path.join(tmp, "root")
            results = []
            with mock.patch.object(agent.os.path, "expanduser", return_value=root), mock.patch.object(agent.shutil, "which", side_effect=lambda name: "/bin/podman" if name == "podman" else None), mock.patch.object(agent, "run", side_effect=fake_run), mock.patch.object(agent.socket, "gethostname", return_value="quito"):
                agent.app_install({"apps": [{"appId": "keepre", "compose": compose, "lanIdentity": True, "lanName": "keep", "port": 8080}]})
                renaming["on"] = True

                def rename():
                    try:
                        agent.app_install({"apps": [{"appId": "keepre", "compose": compose, "lanIdentity": True, "lanName": "desk", "port": 8080}]})
                        results.append(("rename", "ok"))
                    except Exception as err:
                        results.append(("rename", str(err)))

                def steal():
                    entered.wait(timeout=1)
                    try:
                        agent.app_install({"apps": [{"appId": "takenkeep", "compose": compose, "lanIdentity": True, "lanName": "keep", "port": 8080}]})
                        results.append(("steal", "ok"))
                    except Exception as err:
                        results.append(("steal", str(err)))

                threads = [threading.Thread(target=rename), threading.Thread(target=steal)]
                for thread in threads:
                    thread.start()
                entered.wait(timeout=1)
                release.set()
                for thread in threads:
                    thread.join(timeout=5)
            names = []
            for app_id in ("keepre", "takenkeep"):
                meta = Path(root) / app_id / "lan.json"
                if meta.exists():
                    names.append(json.loads(meta.read_text()).get("lanName"))
            self.assertEqual(names.count("keep"), 1)
            self.assertTrue(any(kind == "steal" and detail != "ok" for kind, detail in results))

    def test_a_failed_joined_lan_attach_restores_the_previous_compose(self):
        compose = "services:\n  web:\n    image: x\n"
        fail_attach = {"on": False}
        ups = {"n": 0}

        def fake_run(cmd, **kw):
            argv = list(cmd) if isinstance(cmd, (list, tuple)) else [cmd]
            if argv and argv[0] in ("sudo", "/usr/bin/sudo"):
                if fail_attach["on"] and any("lan-macvlan-attach" in str(part) for part in argv):
                    raise RuntimeError("attach failed")
                return "ok\n"
            if argv and argv[0] == "podman" and "inspect" in argv:
                return "4242\n"
            if argv and argv[0] in ("podman", "docker") and "compose" in argv:
                if "up" in argv:
                    ups["n"] += 1
                if "ps" in argv:
                    return '[{"State":"running"}]'
                return ""
            if argv and argv[0] == "podman" and "ps" in argv:
                return '[{"Names":["web_1"],"State":"running","Labels":{"com.docker.compose.project":"omarchy-web"}}]'
            if argv and argv[0] == "ip":
                if "-o" in argv and "route" in argv:
                    return "default via 192.168.1.1 dev enp5s0\n"
                if "-j" in argv:
                    return '[{"ifname": "enp5s0", "link_type": "ether"}]'
                if "-d" in argv:
                    return "enp5s0: <BROADCAST,MULTICAST,UP> mtu 1500\n"
                return ""
            if argv and argv[0] == "ls" and str(argv[-1]).endswith("/wireless"):
                raise RuntimeError("ls: cannot access wireless")
            if argv and argv[0] == "iw":
                raise RuntimeError("iw: not a wireless interface")
            return ""

        with tempfile.TemporaryDirectory() as tmp:
            root = os.path.join(tmp, "root")
            with mock.patch.object(agent.os.path, "expanduser", return_value=root), mock.patch.object(agent.shutil, "which", side_effect=lambda name: "/bin/podman" if name == "podman" else None), mock.patch.object(agent, "run", side_effect=fake_run), mock.patch.object(agent.socket, "gethostname", return_value="quito"):
                agent.app_install({"apps": [{"appId": "keepatt", "compose": compose, "lanIdentity": True, "lanName": "keep", "port": 8080}]})
                fail_attach["on"] = True
                ups["n"] = 0
                with self.assertRaisesRegex(RuntimeError, "attach failed"):
                    agent.app_install({"apps": [{"appId": "keepatt", "compose": compose, "lanIdentity": True, "lanName": "desk", "port": 8080}]})
                self.assertEqual(json.loads((Path(root) / "keepatt" / "lan.json").read_text()).get("lanName"), "keep")
                self.assertRegex((Path(root) / "keepatt" / "compose.yml").read_text(), r"(?m)^\s*hostname:\s*keep\s*$")
                self.assertGreaterEqual(ups["n"], 2)

    def test_a_failed_joined_lan_install_does_not_keep_a_leftover_lan_json_name(self):
        compose = "services:\n  web:\n    image: x\n"

        def fake_run(cmd, **kw):
            argv = list(cmd) if isinstance(cmd, (list, tuple)) else [cmd]
            if argv and argv[0] in ("sudo", "/usr/bin/sudo"):
                return "ok\n"
            if argv and argv[0] == "podman" and "inspect" in argv:
                return "4242\n"
            if argv and argv[0] in ("podman", "docker") and "compose" in argv:
                if "up" in argv:
                    raise RuntimeError("compose up failed")
                if "ps" in argv:
                    return '[{"State":"running"}]'
                return ""
            if argv and argv[0] == "podman" and "ps" in argv:
                return '[{"Names":["web_1"],"State":"running","Labels":{"com.docker.compose.project":"omarchy-web"}}]'
            if argv and argv[0] == "ip":
                if "-o" in argv and "route" in argv:
                    return "default via 192.168.1.1 dev enp5s0\n"
                if "-j" in argv:
                    return '[{"ifname": "enp5s0", "link_type": "ether"}]'
                if "-d" in argv:
                    return "enp5s0: <BROADCAST,MULTICAST,UP> mtu 1500\n"
                return ""
            if argv and argv[0] == "ls" and str(argv[-1]).endswith("/wireless"):
                raise RuntimeError("ls: cannot access wireless")
            if argv and argv[0] == "iw":
                raise RuntimeError("iw: not a wireless interface")
            return ""

        with tempfile.TemporaryDirectory() as tmp:
            root = os.path.join(tmp, "root")
            leftover = os.path.join(root, "namedmeta")
            os.makedirs(leftover)
            Path(leftover, "lan.json").write_text(json.dumps({"lanIdentity": True, "lanMacvlan": "mc-namedmeta", "lanName": "ha"}))
            with mock.patch.object(agent.os.path, "expanduser", return_value=root), mock.patch.object(agent.shutil, "which", side_effect=lambda name: "/bin/podman" if name == "podman" else None), mock.patch.object(agent, "run", side_effect=fake_run), mock.patch.object(agent.socket, "gethostname", return_value="quito"):
                with self.assertRaisesRegex(RuntimeError, "compose up failed"):
                    agent.app_install({"apps": [{"appId": "namedmeta", "compose": compose, "lanIdentity": True, "lanName": "desk", "port": 8080}]})
            def ok_run(cmd, **kw):
                argv = list(cmd) if isinstance(cmd, (list, tuple)) else [cmd]
                if argv and argv[0] in ("podman", "docker") and "compose" in argv and "up" in argv:
                    return ""
                return fake_run(cmd, **kw)
            with mock.patch.object(agent.os.path, "expanduser", return_value=root), mock.patch.object(agent.shutil, "which", side_effect=lambda name: "/bin/podman" if name == "podman" else None), mock.patch.object(agent, "run", side_effect=ok_run), mock.patch.object(agent.socket, "gethostname", return_value="quito"):
                agent.app_install({"apps": [{"appId": "namedaftermeta", "compose": compose, "lanIdentity": True, "lanName": "ha", "port": 8080}]})
                self.assertEqual(json.loads((Path(root) / "namedaftermeta" / "lan.json").read_text()).get("lanName"), "ha")

    def test_a_failed_joined_lan_reinstall_does_not_restore_a_stale_snapshot(self):
        compose = "services:\n  web:\n    image: x\n"
        b_waiting = threading.Event()
        a_done = threading.Event()
        real_lock = agent._APP_LAN_LOCK

        class GateLock:
            def acquire(self, *args, **kwargs):
                if threading.current_thread().name == "failre":
                    b_waiting.set()
                    a_done.wait(timeout=2)
                return real_lock.acquire(*args, **kwargs)

            def release(self):
                return real_lock.release()

        def fake_run(cmd, **kw):
            argv = list(cmd) if isinstance(cmd, (list, tuple)) else [cmd]
            if argv and argv[0] in ("sudo", "/usr/bin/sudo"):
                return "ok\n"
            if argv and argv[0] == "podman" and "inspect" in argv:
                return "4242\n"
            if argv and argv[0] in ("podman", "docker") and "compose" in argv:
                if "up" in argv and threading.current_thread().name == "failre":
                    raise RuntimeError("compose up failed")
                if "ps" in argv:
                    return '[{"State":"running"}]'
                return ""
            if argv and argv[0] == "podman" and "ps" in argv:
                return '[{"Names":["web_1"],"State":"running","Labels":{"com.docker.compose.project":"omarchy-web"}}]'
            if argv and argv[0] == "ip":
                if "-o" in argv and "route" in argv:
                    return "default via 192.168.1.1 dev enp5s0\n"
                if "-j" in argv:
                    return '[{"ifname": "enp5s0", "link_type": "ether"}]'
                if "-d" in argv:
                    return "enp5s0: <BROADCAST,MULTICAST,UP> mtu 1500\n"
                return ""
            if argv and argv[0] == "ls" and str(argv[-1]).endswith("/wireless"):
                raise RuntimeError("ls: cannot access wireless")
            if argv and argv[0] == "iw":
                raise RuntimeError("iw: not a wireless interface")
            return ""

        with tempfile.TemporaryDirectory() as tmp:
            root = os.path.join(tmp, "root")
            results = []
            with mock.patch.object(agent.os.path, "expanduser", return_value=root), mock.patch.object(agent.shutil, "which", side_effect=lambda name: "/bin/podman" if name == "podman" else None), mock.patch.object(agent, "run", side_effect=fake_run), mock.patch.object(agent.socket, "gethostname", return_value="quito"), mock.patch.object(agent, "_APP_LAN_LOCK", GateLock()):
                agent.app_install({"apps": [{"appId": "keepstale", "compose": compose, "lanIdentity": True, "lanName": "keep", "port": 8080}]})

                def fail_reinstall():
                    try:
                        agent.app_install({"apps": [{"appId": "keepstale", "compose": compose, "lanIdentity": True, "lanName": "other", "port": 8080}]})
                        results.append("ok")
                    except Exception as err:
                        results.append(str(err))

                worker = threading.Thread(target=fail_reinstall, name="failre")
                worker.start()
                self.assertTrue(b_waiting.wait(timeout=2))
                agent.app_install({"apps": [{"appId": "keepstale", "compose": compose, "lanIdentity": True, "lanName": "desk", "port": 8080}]})
                a_done.set()
                worker.join(timeout=5)
            self.assertTrue(any("compose up failed" in item for item in results))
            self.assertEqual(json.loads((Path(root) / "keepstale" / "lan.json").read_text()).get("lanName"), "desk")
            self.assertRegex((Path(root) / "keepstale" / "compose.yml").read_text(), r"(?m)^\s*hostname:\s*desk\s*$")

    def test_a_failed_joined_lan_reinstall_takes_down_the_new_containers(self):
        compose = "services:\n  web:\n    image: x\n  side:\n    image: y\n"
        events = []
        fail_attach = {"on": False}

        def fake_run(cmd, **kw):
            argv = list(cmd) if isinstance(cmd, (list, tuple)) else [cmd]
            if argv and argv[0] in ("sudo", "/usr/bin/sudo"):
                if fail_attach["on"] and any("lan-macvlan-attach" in str(part) for part in argv):
                    raise RuntimeError("attach failed")
                return "ok\n"
            if argv and argv[0] == "podman" and "inspect" in argv:
                return "4242\n"
            if argv and argv[0] in ("podman", "docker") and "compose" in argv:
                if "down" in argv:
                    events.append("down")
                if "up" in argv:
                    events.append("up")
                if "ps" in argv:
                    return '[{"State":"running"}]'
                return ""
            if argv and argv[0] == "podman" and "ps" in argv:
                return '[{"Names":["web_1"],"State":"running","Labels":{"com.docker.compose.project":"omarchy-web"}}]'
            if argv and argv[0] == "ip":
                if "-o" in argv and "route" in argv:
                    return "default via 192.168.1.1 dev enp5s0\n"
                if "-j" in argv:
                    return '[{"ifname": "enp5s0", "link_type": "ether"}]'
                if "-d" in argv:
                    return "enp5s0: <BROADCAST,MULTICAST,UP> mtu 1500\n"
                return ""
            if argv and argv[0] == "ls" and str(argv[-1]).endswith("/wireless"):
                raise RuntimeError("ls: cannot access wireless")
            if argv and argv[0] == "iw":
                raise RuntimeError("iw: not a wireless interface")
            return ""

        with tempfile.TemporaryDirectory() as tmp:
            root = os.path.join(tmp, "root")
            with mock.patch.object(agent.os.path, "expanduser", return_value=root), mock.patch.object(agent.shutil, "which", side_effect=lambda name: "/bin/podman" if name == "podman" else None), mock.patch.object(agent, "run", side_effect=fake_run), mock.patch.object(agent.socket, "gethostname", return_value="quito"):
                agent.app_install({"apps": [{"appId": "keepdown", "compose": "services:\n  web:\n    image: x\n", "lanIdentity": True, "lanName": "keep", "port": 8080}]})
                fail_attach["on"] = True
                events.clear()
                with self.assertRaisesRegex(RuntimeError, "attach failed"):
                    agent.app_install({"apps": [{"appId": "keepdown", "compose": compose, "lanIdentity": True, "lanName": "desk", "port": 8080}]})
                self.assertIn("up", events)
                last_up = max(i for i, name in enumerate(events) if name == "up")
                self.assertTrue(any(name == "down" for name in events[events.index("up") + 1:last_up]))
                self.assertEqual(json.loads((Path(root) / "keepdown" / "lan.json").read_text()).get("lanName"), "keep")

    def test_a_failed_joined_lan_reinstall_reattaches_the_previous_web_service(self):
        old = "services:\n  web:\n    image: x\n  frontend:\n    image: z\n"
        new = "services:\n  web:\n    image: x\n  frontend:\n    image: z\n"
        helper = []
        ups = {"n": 0}

        def fake_run(cmd, **kw):
            argv = list(cmd) if isinstance(cmd, (list, tuple)) else [cmd]
            if argv and argv[0] in ("sudo", "/usr/bin/sudo"):
                helper.append(argv)
                return "ok\n"
            if argv and argv[0] == "podman" and "inspect" in argv:
                name = str(argv[-1])
                return "5252\n" if "frontend" in name else "4242\n"
            if argv and argv[0] in ("podman", "docker") and "compose" in argv:
                if "up" in argv:
                    ups["n"] += 1
                    if ups["n"] == 2:
                        raise RuntimeError("compose up failed")
                if "ps" in argv:
                    return '[{"State":"running"}]'
                return ""
            if argv and argv[0] == "podman" and "ps" in argv:
                return '[{"Names":["web_1"],"State":"running","Labels":{"com.docker.compose.project":"omarchy-web"}}]'
            if argv and argv[0] == "ip":
                if "-o" in argv and "route" in argv:
                    return "default via 192.168.1.1 dev enp5s0\n"
                if "-j" in argv:
                    return '[{"ifname": "enp5s0", "link_type": "ether"}]'
                if "-d" in argv:
                    return "enp5s0: <BROADCAST,MULTICAST,UP> mtu 1500\n"
                return ""
            if argv and argv[0] == "ls" and str(argv[-1]).endswith("/wireless"):
                raise RuntimeError("ls: cannot access wireless")
            if argv and argv[0] == "iw":
                raise RuntimeError("iw: not a wireless interface")
            return ""

        with tempfile.TemporaryDirectory() as tmp:
            root = os.path.join(tmp, "root")
            with mock.patch.object(agent.os.path, "expanduser", return_value=root), mock.patch.object(agent.shutil, "which", side_effect=lambda name: "/bin/podman" if name == "podman" else None), mock.patch.object(agent, "run", side_effect=fake_run), mock.patch.object(agent.socket, "gethostname", return_value="quito"):
                agent.app_install({"apps": [{"appId": "keepweb", "compose": old, "lanIdentity": True, "lanName": "keep", "port": 8080, "web": {"service": "frontend", "port": 8080}}]})
                self.assertEqual(json.loads((Path(root) / "keepweb" / "lan.json").read_text()).get("web"), "frontend")
                helper.clear()
                with self.assertRaisesRegex(RuntimeError, "compose up failed"):
                    agent.app_install({"apps": [{"appId": "keepweb", "compose": new, "lanIdentity": True, "lanName": "desk", "port": 8080, "web": {"service": "web", "port": 8080}}]})
                attached = [row for row in helper if any("lan-macvlan-attach" in str(part) for part in row)]
                self.assertTrue(attached)
                self.assertTrue(any("5252" in row for row in attached))
                self.assertFalse(any("4242" in row for row in attached))

    def test_app_import_finish_restores_lan_identity_and_attaches(self):
        helper = []

        def fake_run(cmd, **kw):
            argv = list(cmd) if isinstance(cmd, (list, tuple)) else [cmd]
            if argv and argv[0] in ("sudo", "/usr/bin/sudo"):
                helper.append(argv)
                return "ok\n"
            if argv and argv[0] == "podman" and "inspect" in argv:
                return "4242\n"
            if argv and argv[0] in ("podman", "docker") and "compose" in argv:
                if "ps" in argv:
                    return '[{"State":"running"}]'
                return ""
            if argv and argv[0] == "podman" and "ps" in argv:
                return '[{"Names":["omarchy-hostlanon_web_1"],"State":"running","Labels":{"com.docker.compose.project":"omarchy-hostlanon"}}]'
            if argv and argv[0] == "ip":
                if "-o" in argv and "route" in argv:
                    return "default via 192.168.1.1 dev enp5s0\n"
                if "-j" in argv:
                    return '[{"ifname": "enp5s0", "link_type": "ether"}]'
                if "-d" in argv:
                    return "enp5s0: <BROADCAST,MULTICAST,UP> mtu 1500\n"
                return ""
            if argv and argv[0] == "ls" and str(argv[-1]).endswith("/wireless"):
                raise RuntimeError("ls: cannot access wireless")
            if argv and argv[0] == "iw":
                raise RuntimeError("iw: not a wireless interface")
            return ""

        with tempfile.TemporaryDirectory() as tmp:
            root = os.path.join(tmp, "root")
            moves = os.path.join(tmp, "moves")
            os.makedirs(moves)
            stage = os.path.join(tmp, "stage")
            os.makedirs(os.path.join(stage, "hostlanon"))
            os.makedirs(os.path.join(stage, "volumes"))
            Path(stage, "hostlanon", "compose.yml").write_text("services:\n  web:\n    image: x\n    hostname: hostlanon\n")
            Path(stage, "record.json").write_text(json.dumps({"name": "Hostlanon", "lanIdentity": True, "lanMacvlan": "mc-hostlanon", "lanName": "ha"}))
            Path(stage, "env.json").write_text("{}")
            archive = os.path.join(moves, "hostlanon--1700000000000.tar.gz")
            with tarfile.open(archive, "w:gz") as tar:
                tar.add(os.path.join(stage, "hostlanon"), arcname="hostlanon")
                tar.add(os.path.join(stage, "record.json"), arcname="record.json")
                tar.add(os.path.join(stage, "env.json"), arcname="env.json")
                tar.add(os.path.join(stage, "volumes"), arcname="volumes")
            with mock.patch.object(agent.os.path, "expanduser", return_value=root), mock.patch.object(agent, "_moves_dir", return_value=moves), mock.patch.object(agent.shutil, "which", side_effect=lambda name: "/bin/podman" if name == "podman" else None), mock.patch.object(agent, "run", side_effect=fake_run), mock.patch.object(agent.socket, "gethostname", return_value="quito"):
                agent.app_import_finish({"appId": "hostlanon", "file": "hostlanon--1700000000000.tar.gz"})
            meta = json.loads((Path(root) / "hostlanon" / "lan.json").read_text())
            self.assertEqual(meta.get("lanIdentity"), True)
            self.assertEqual(meta.get("lanName"), "ha")
            self.assertTrue(any("lan-macvlan-add" in row and "mc-hostlanon" in row for row in helper))
            self.assertTrue(any("lan-macvlan-attach" in row and "mc-hostlanon" in row and "4242" in row for row in helper))

    def test_app_import_finish_refuses_a_lan_name_already_used_here(self):
        helper = []

        def fake_run(cmd, **kw):
            argv = list(cmd) if isinstance(cmd, (list, tuple)) else [cmd]
            if argv and argv[0] in ("sudo", "/usr/bin/sudo"):
                helper.append(argv)
                return "ok\n"
            if argv and argv[0] == "podman" and "inspect" in argv:
                return "4242\n"
            if argv and argv[0] in ("podman", "docker") and "compose" in argv:
                if "ps" in argv:
                    return '[{"State":"running"}]'
                return ""
            if argv and argv[0] == "podman" and "ps" in argv:
                return '[{"Names":["omarchy-hostlanon_web_1"],"State":"running","Labels":{"com.docker.compose.project":"omarchy-hostlanon"}}]'
            if argv and argv[0] == "ip":
                if "-o" in argv and "route" in argv:
                    return "default via 192.168.1.1 dev enp5s0\n"
                if "-j" in argv:
                    return '[{"ifname": "enp5s0", "link_type": "ether"}]'
                if "-d" in argv:
                    return "enp5s0: <BROADCAST,MULTICAST,UP> mtu 1500\n"
                return ""
            if argv and argv[0] == "ls" and str(argv[-1]).endswith("/wireless"):
                raise RuntimeError("ls: cannot access wireless")
            if argv and argv[0] == "iw":
                raise RuntimeError("iw: not a wireless interface")
            return ""

        with tempfile.TemporaryDirectory() as tmp:
            root = os.path.join(tmp, "root")
            moves = os.path.join(tmp, "moves")
            os.makedirs(moves)
            os.makedirs(os.path.join(root, "takenlan"))
            Path(root, "takenlan", "lan.json").write_text(json.dumps({"lanIdentity": True, "lanMacvlan": "mc-takenlan", "lanName": "ha"}))
            stage = os.path.join(tmp, "stage")
            os.makedirs(os.path.join(stage, "hostlanon"))
            os.makedirs(os.path.join(stage, "volumes"))
            Path(stage, "hostlanon", "compose.yml").write_text("services:\n  web:\n    image: x\n    hostname: ha\n")
            Path(stage, "record.json").write_text(json.dumps({"name": "Hostlanon", "lanIdentity": True, "lanMacvlan": "mc-hostlanon", "lanName": "ha"}))
            Path(stage, "env.json").write_text("{}")
            archive = os.path.join(moves, "hostlanon--1700000000000.tar.gz")
            with tarfile.open(archive, "w:gz") as tar:
                tar.add(os.path.join(stage, "hostlanon"), arcname="hostlanon")
                tar.add(os.path.join(stage, "record.json"), arcname="record.json")
                tar.add(os.path.join(stage, "env.json"), arcname="env.json")
                tar.add(os.path.join(stage, "volumes"), arcname="volumes")
            with mock.patch.object(agent.os.path, "expanduser", return_value=root), mock.patch.object(agent, "_moves_dir", return_value=moves), mock.patch.object(agent.shutil, "which", side_effect=lambda name: "/bin/podman" if name == "podman" else None), mock.patch.object(agent, "run", side_effect=fake_run), mock.patch.object(agent.socket, "gethostname", return_value="quito"):
                with self.assertRaisesRegex(RuntimeError, "already used"):
                    agent.app_import_finish({"appId": "hostlanon", "file": "hostlanon--1700000000000.tar.gz"})

    def test_connector_boot_reattaches_a_running_lan_app_and_rewrites_host_network(self):
        helper = []

        def fake_run(cmd, **kw):
            argv = list(cmd) if isinstance(cmd, (list, tuple)) else [cmd]
            if argv and argv[0] in ("sudo", "/usr/bin/sudo"):
                helper.append(argv)
                return "ok\n"
            if argv and argv[0] == "podman" and "inspect" in argv:
                return "4242\n"
            if argv and argv[0] in ("podman", "docker") and "compose" in argv:
                if "ps" in argv:
                    return '[{"State":"running"}]'
                return ""
            if argv and argv[0] == "podman" and "ps" in argv:
                return '[{"Names":["hostlanon_web_1"],"State":"running","Labels":{"com.docker.compose.project":"omarchy-hostlanon"}},{"Names":["oldhost_server_1"],"State":"running","Labels":{"com.docker.compose.project":"omarchy-oldhost"}}]'
            if argv and argv[0] == "ip":
                if "-o" in argv and "route" in argv:
                    return "default via 192.168.1.1 dev enp5s0\n"
                if "-j" in argv:
                    return '[{"ifname": "enp5s0", "link_type": "ether"}]'
                if "-d" in argv:
                    return "enp5s0: <BROADCAST,MULTICAST,UP> mtu 1500\n"
                return ""
            if argv and argv[0] == "ls" and str(argv[-1]).endswith("/wireless"):
                raise RuntimeError("ls: cannot access wireless")
            if argv and argv[0] == "iw":
                raise RuntimeError("iw: not a wireless interface")
            return ""

        with tempfile.TemporaryDirectory() as tmp:
            root = os.path.join(tmp, "root")
            os.makedirs(os.path.join(root, "hostlanon"))
            os.makedirs(os.path.join(root, "oldhost"))
            Path(root, "hostlanon", "compose.yml").write_text("services:\n  web:\n    image: x\n    hostname: hostlanon\n")
            Path(root, "hostlanon", "lan.json").write_text(json.dumps({"lanIdentity": True, "lanMacvlan": "mc-hostlanon"}))
            Path(root, "oldhost", "compose.yml").write_text("services:\n  server:\n    image: x\n    network_mode: host\n")
            with mock.patch.object(agent.os.path, "expanduser", return_value=root), mock.patch.object(agent.shutil, "which", side_effect=lambda name: "/bin/podman" if name == "podman" else None), mock.patch.object(agent, "run", side_effect=fake_run), mock.patch.object(agent.socket, "gethostname", return_value="quito"):
                agent.restore_apps_after_boot()
            self.assertTrue(any("lan-macvlan-attach" in row and "mc-hostlanon" in row and "4242" in row for row in helper))
            rewritten = Path(root, "oldhost", "compose.yml").read_text()
            self.assertIn("network_mode: host", rewritten)
            self.assertRegex(rewritten, r"(?m)^\s*hostname:\s*\S+")
            self.assertNotIn("hostname: quito", rewritten)

    def test_connector_boot_attaches_a_lan_app_after_podman_starts_it(self):
        helper = []
        running = {"on": False}

        def fake_run(cmd, **kw):
            argv = list(cmd) if isinstance(cmd, (list, tuple)) else [cmd]
            if argv and argv[0] in ("sudo", "/usr/bin/sudo"):
                helper.append(argv)
                return "ok\n"
            if argv and argv[0] == "podman" and "inspect" in argv:
                return "4242\n" if running["on"] else "0\n"
            if argv and argv[0] in ("podman", "docker") and "compose" in argv:
                if "ps" in argv:
                    return '[{"State":"running"}]' if running["on"] else '[{"State":"exited"}]'
                return ""
            if argv and argv[0] == "podman" and "ps" in argv:
                state = "running" if running["on"] else "exited"
                return '[{"Names":["hostlanon_web_1"],"State":"%s","Labels":{"com.docker.compose.project":"omarchy-hostlanon"}}]' % state
            if argv and argv[0] == "ip":
                if "-o" in argv and "route" in argv:
                    return "default via 192.168.1.1 dev enp5s0\n"
                if "-j" in argv:
                    return '[{"ifname": "enp5s0", "link_type": "ether"}]'
                if "-d" in argv:
                    return "enp5s0: <BROADCAST,MULTICAST,UP> mtu 1500\n"
                return ""
            if argv and argv[0] == "ls" and str(argv[-1]).endswith("/wireless"):
                raise RuntimeError("ls: cannot access wireless")
            if argv and argv[0] == "iw":
                raise RuntimeError("iw: not a wireless interface")
            return ""

        with tempfile.TemporaryDirectory() as tmp:
            root = os.path.join(tmp, "root")
            os.makedirs(os.path.join(root, "hostlanon"))
            Path(root, "hostlanon", "compose.yml").write_text("services:\n  web:\n    image: x\n    hostname: hostlanon\n")
            Path(root, "hostlanon", "lan.json").write_text(json.dumps({"lanIdentity": True, "lanMacvlan": "mc-hostlanon"}))
            with mock.patch.object(agent.os.path, "expanduser", return_value=root), mock.patch.object(agent.shutil, "which", side_effect=lambda name: "/bin/podman" if name == "podman" else None), mock.patch.object(agent, "run", side_effect=fake_run), mock.patch.object(agent.socket, "gethostname", return_value="quito"):
                agent.restore_apps_after_boot()
                self.assertFalse(any("lan-macvlan-attach" in row for row in helper))
                running["on"] = True
                deadline = time.time() + 3
                while time.time() < deadline and not any("lan-macvlan-attach" in row and "mc-hostlanon" in row and "4242" in row for row in helper):
                    time.sleep(0.05)
            self.assertTrue(any("lan-macvlan-attach" in row and "mc-hostlanon" in row and "4242" in row for row in helper))

    def test_app_export_begin_drops_the_macvlan_even_if_stop_fails(self):
        helper = []

        def fake_run(cmd, **kw):
            argv = list(cmd) if isinstance(cmd, (list, tuple)) else [cmd]
            if argv and argv[0] in ("sudo", "/usr/bin/sudo"):
                helper.append(argv)
                return "ok\n"
            if argv and argv[0] in ("podman", "docker") and "compose" in argv:
                if "stop" in argv:
                    raise RuntimeError("compose stop failed")
                return ""
            if argv and argv[0] == "podman" and "ps" in argv:
                return '[{"Names":["hostlanon_web_1"],"State":"running","Labels":{"com.docker.compose.project":"omarchy-hostlanon"}}]'
            return ""

        with tempfile.TemporaryDirectory() as tmp:
            root = os.path.join(tmp, "root")
            moves = os.path.join(tmp, "moves")
            os.makedirs(os.path.join(root, "hostlanon"))
            os.makedirs(moves)
            Path(root, "hostlanon", "compose.yml").write_text("services:\n  web:\n    image: x\n    hostname: hostlanon\n")
            Path(root, "hostlanon", "lan.json").write_text(json.dumps({"lanIdentity": True, "lanMacvlan": "mc-hostlanon"}))
            with mock.patch.object(agent.os.path, "expanduser", side_effect=lambda path: root if str(path).endswith("/apps") else moves), mock.patch.object(agent, "_moves_dir", return_value=moves), mock.patch.object(agent.shutil, "which", side_effect=lambda name: "/bin/podman" if name == "podman" else None), mock.patch.object(agent, "run", side_effect=fake_run):
                agent.app_export_begin({"appId": "hostlanon"})
            self.assertTrue(any("lan-macvlan-del" in row and "mc-hostlanon" in row for row in helper), helper)

    def test_library_path_refuses_a_link_into_a_refused_place(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = os.path.join(tmp, "home")
            os.makedirs(os.path.join(home, ".keys"))
            os.makedirs(os.path.join(tmp, "mnt", "movies"))
            os.symlink("/etc", os.path.join(tmp, "mnt", "bad"))
            os.symlink(os.path.join(home, ".keys"), os.path.join(home, "out"))
            with self.assertRaisesRegex(RuntimeError, "leads outside"):
                agent.library_paths({"VIDEOS_DIR": os.path.join(tmp, "mnt", "bad")}, home)
            with self.assertRaisesRegex(RuntimeError, "leads outside"):
                agent.library_paths({"VIDEOS_DIR": os.path.join(home, "out")}, home)
            with self.assertRaisesRegex(RuntimeError, "leads outside"):
                agent.library_paths({"VIDEOS_DIR": os.path.join(tmp, "mnt", "bad", "cron.d")}, home)
            agent.library_paths({"VIDEOS_DIR": os.path.join(tmp, "mnt", "movies")}, home)

    def test_storage_check_reports_size_space_and_a_refused_link(self):
        with tempfile.TemporaryDirectory() as tmp:
            movies = os.path.join(tmp, "movies")
            os.makedirs(movies)
            with open(os.path.join(movies, "clip.bin"), "wb") as fh:
                fh.write(b"x" * 40)
            os.symlink("/etc", os.path.join(tmp, "bad"))
            home = os.path.join(tmp, "home")
            os.makedirs(home)
            report = agent.app_storage_check({
                "places": [
                    {"id": "movies", "path": movies},
                    {"id": "bad", "path": os.path.join(tmp, "bad")},
                    {"id": "child", "path": os.path.join(tmp, "bad", "cron.d")},
                    {"id": "missing", "path": os.path.join(movies, "nope")},
                ],
                "sizes": [{"id": "movies", "path": movies}, {"id": "missing", "path": os.path.join(movies, "nope")}],
                "devices": [{"id": "stick", "device": "usb-new"}, {"id": "other", "device": "usb-old"}],
            }, home=home, sysfs=os.path.join(tmp, "nosys"), by_id=os.path.join(tmp, "noid"))
            movie = next(row for row in report["places"] if row["id"] == "movies")
            self.assertTrue(movie["exists"])
            self.assertTrue(movie["directory"])
            self.assertFalse(movie["refused"])
            self.assertEqual(movie["resolved"], os.path.realpath(movies))
            self.assertEqual(report["home"], os.path.abspath(home).rstrip("/"))
            self.assertGreater(movie["freeBytes"], 40)
            self.assertTrue(movie["writable"])
            movie_size = next(row for row in report["sizes"] if row["id"] == "movies")
            self.assertTrue(movie_size["readable"])
            self.assertFalse(next(row for row in report["sizes"] if row["id"] == "missing")["readable"])
            bad = next(row for row in report["places"] if row["id"] == "bad")
            self.assertTrue(bad["refused"])
            child = next(row for row in report["places"] if row["id"] == "child")
            self.assertTrue(child["refused"])
            missing = next(row for row in report["places"] if row["id"] == "missing")
            self.assertFalse(missing["exists"])
            self.assertFalse(missing["refused"])
            self.assertEqual(next(row for row in report["sizes"] if row["id"] == "movies")["bytes"], 40)
            self.assertIsNone(next(row for row in report["sizes"] if row["id"] == "missing")["bytes"])
            self.assertFalse(report["devices"][0]["present"])
            with mock.patch.object(agent, "app_usb_list", return_value=[{"id": "usb-new"}]):
                present = agent.app_storage_check({"devices": [{"id": "stick", "device": "usb-new"}, {"id": "other", "device": "usb-old"}]}, home=home)
            self.assertTrue(present["devices"][0]["present"])
            self.assertFalse(present["devices"][1]["present"])
            self.assertNotIn("vendorId", present["devices"][0])
            with mock.patch.object(agent, "app_usb_list", return_value=[{"id": "usb-new", "vendorId": "0781", "productId": "5581", "serial": "DISK1"}]):
                named = agent.app_storage_check({"devices": [{"id": "stick", "device": "usb-new"}]}, home=home)
            self.assertEqual(named["devices"][0]["vendorId"], "0781")
            self.assertEqual(named["devices"][0]["productId"], "5581")
            self.assertEqual(named["devices"][0]["serial"], "DISK1")

    def test_storage_check_reports_a_folder_this_user_cannot_write_or_read(self):
        if os.geteuid() == 0:
            self.skipTest("root can read and write a locked folder")
        with tempfile.TemporaryDirectory() as tmp:
            locked = os.path.join(tmp, "locked")
            os.makedirs(locked)
            os.chmod(locked, 0o555)
            hidden = os.path.join(tmp, "movies")
            os.makedirs(hidden)
            secret = os.path.join(hidden, "secret.bin")
            with open(secret, "wb") as fh:
                fh.write(b"x" * 4)
            os.chmod(secret, 0o000)
            home = os.path.join(tmp, "home")
            os.makedirs(home)
            try:
                report = agent.app_storage_check({
                    "places": [{"id": "locked", "path": locked}],
                    "sizes": [{"id": "movies", "path": hidden}],
                }, home=home)
            finally:
                os.chmod(locked, 0o755)
                os.chmod(secret, 0o644)
            place = report["places"][0]
            self.assertTrue(place["exists"])
            self.assertFalse(place["writable"])
            size = report["sizes"][0]
            self.assertFalse(size["readable"])

    def test_import_drops_the_old_library_path_before_the_app_starts(self):
        with tempfile.TemporaryDirectory() as tmp:
            dest = os.path.join(tmp, "notes")
            os.makedirs(dest)
            env = os.path.join(dest, ".env")
            compose = os.path.join(dest, "compose.omarchy.yml")
            with open(env, "w", encoding="utf-8") as fh:
                fh.write("VIDEOS_DIR=/mnt/media/movies\nAPP_PASSWORD=secret\n")
            with open(compose, "w", encoding="utf-8") as fh:
                fh.write("services:\n  web:\n    volumes:\n      - ${VIDEOS_DIR}:/videos\n      - ${APP_DATA_DIR}/config:/config\n")
            agent.apply_move_storage(dest, {"choice": "start", "lent": [{"id": "folder:/mnt/media/movies", "kind": "folder", "path": "/mnt/media/movies"}], "attachments": []})
            text = Path(env).read_text(encoding="utf-8")
            self.assertNotIn("/mnt/media/movies", text)
            self.assertIn("APP_PASSWORD=secret", text)
            compose_text = Path(compose).read_text(encoding="utf-8")
            self.assertNotIn("VIDEOS_DIR", compose_text)
            self.assertIn("APP_DATA_DIR", compose_text)
            with open(env, "w", encoding="utf-8") as fh:
                fh.write("VIDEOS_DIR=/mnt/media/movies\n")
            with open(compose, "w", encoding="utf-8") as fh:
                fh.write("services:\n  web:\n    volumes:\n      - ${VIDEOS_DIR}:/videos\n")
            agent.apply_move_storage(dest, {"choice": "relocate", "lent": [{"id": "folder:/mnt/media/movies", "kind": "folder", "path": "/mnt/media/movies"}], "attachments": [{"id": "folder:/mnt/media/movies", "path": "/mnt/new/movies"}]})
            rewritten = Path(env).read_text(encoding="utf-8")
            self.assertIn("VIDEOS_DIR=/mnt/new/movies", rewritten)
            self.assertNotIn("/mnt/media/movies", rewritten)
            self.assertIn("VIDEOS_DIR", Path(compose).read_text(encoding="utf-8"))

    def test_start_strips_the_volume_when_the_env_file_never_named_it(self):
        with tempfile.TemporaryDirectory() as tmp:
            dest = os.path.join(tmp, "notes")
            os.makedirs(dest)
            env = os.path.join(dest, ".env")
            compose = os.path.join(dest, "compose.omarchy.yml")
            with open(env, "w", encoding="utf-8") as fh:
                fh.write("APP_PASSWORD=secret\n")
            with open(compose, "w", encoding="utf-8") as fh:
                fh.write("services:\n  web:\n    volumes:\n      - ${VIDEOS_DIR}:/videos\n      - ${APP_DATA_DIR}/config:/config\n")
            agent.apply_move_storage(dest, {
                "choice": "start",
                "lent": [{"id": "folder:/mnt/media/movies", "kind": "folder", "path": "/mnt/media/movies"}],
                "attachments": [],
                "variables": ["VIDEOS_DIR"],
            })
            text = Path(compose).read_text(encoding="utf-8")
            self.assertNotIn("VIDEOS_DIR", text)
            self.assertIn("APP_DATA_DIR", text)
            self.assertIn("APP_PASSWORD=secret", Path(env).read_text(encoding="utf-8"))

    def test_start_strips_a_child_of_the_saved_folder(self):
        with tempfile.TemporaryDirectory() as tmp:
            dest = os.path.join(tmp, "notes")
            os.makedirs(dest)
            env = os.path.join(dest, ".env")
            compose = os.path.join(dest, "compose.omarchy.yml")
            with open(env, "w", encoding="utf-8") as fh:
                fh.write("VIDEOS_DIR=/home/chris/Videos\nHOME=/home/chris\nAPP_PASSWORD=secret\n")
            with open(compose, "w", encoding="utf-8") as fh:
                fh.write("services:\n  web:\n    volumes:\n      - ${VIDEOS_DIR}/movies:/videos\n      - ${HOME}/.config:/config\n      - ${APP_DATA_DIR}/config:/data\n")
            agent.apply_move_storage(dest, {
                "choice": "start",
                "lent": [{"id": "folder:/home/chris/Videos/movies", "kind": "folder", "path": "/home/chris/Videos/movies"}],
                "attachments": [],
            })
            text = Path(compose).read_text(encoding="utf-8")
            env_text = Path(env).read_text(encoding="utf-8")
            self.assertNotIn("VIDEOS_DIR", text)
            self.assertIn("HOME", text)
            self.assertIn("APP_DATA_DIR", text)
            self.assertNotIn("/home/chris/Videos", env_text)
            self.assertIn("HOME=/home/chris", env_text)
            self.assertIn("APP_PASSWORD=secret", env_text)

    def test_move_sources_reports_the_library_path_and_not_the_password(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = os.path.join(tmp, "apps")
            dest = os.path.join(root, "notes")
            os.makedirs(dest)
            with open(os.path.join(dest, "compose.omarchy.yml"), "w", encoding="utf-8") as fh:
                fh.write("services:\n  web:\n    volumes:\n      - ${VIDEOS_DIR}/movies:/videos\n")
            with open(os.path.join(dest, ".env"), "w", encoding="utf-8") as fh:
                fh.write("VIDEOS_DIR=/mnt/media\nAPP_PASSWORD=secret\n")
            with mock.patch.object(agent, "_apps_root", return_value=root):
                body = agent.app_move_sources({"appId": "notes"}, home=os.path.join(tmp, "home"))
            self.assertEqual(body["env"].get("VIDEOS_DIR"), "/mnt/media")
            self.assertNotIn("APP_PASSWORD", body["env"])
            self.assertIn("${VIDEOS_DIR}/movies", body["compose"])
            self.assertTrue(body["appDir"].endswith("notes"))

    def test_folder_archive_copies_the_files_and_leaves_the_source(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = os.path.join(tmp, "home")
            movies = os.path.join(tmp, "movies")
            dest = os.path.join(tmp, "new-movies")
            moves = os.path.join(tmp, "moves")
            os.makedirs(home)
            os.makedirs(movies)
            os.makedirs(dest)
            os.makedirs(moves)
            with open(os.path.join(movies, "clip.bin"), "w", encoding="utf-8") as fh:
                fh.write("clip")
            with mock.patch.object(agent, "_moves_dir", return_value=moves):
                with self.assertRaisesRegex(RuntimeError, "leads outside"):
                    agent.app_folder_pack({"path": "/etc"}, home=home)
                with self.assertRaisesRegex(RuntimeError, "leads outside"):
                    agent.app_folder_begin({"path": "/etc"}, home=home)
                packed = agent.app_folder_pack({"path": movies}, home=home)
                self.assertEqual(Path(movies, "clip.bin").read_text(encoding="utf-8"), "clip")
                self.assertGreater(packed["size"], 0)
                unpacked = agent.app_folder_unpack({"file": packed["file"], "path": dest}, home=home)
                self.assertEqual(unpacked["files"], ["clip.bin"])
                self.assertEqual(Path(dest, "clip.bin").read_text(encoding="utf-8"), "clip")
                self.assertEqual(Path(movies, "clip.bin").read_text(encoding="utf-8"), "clip")
                self.assertFalse(os.path.exists(os.path.join(moves, packed["file"])))
                bad = "folder--1700000000000.tar.gz"
                with tarfile.open(os.path.join(moves, bad), "w:gz") as tar:
                    info = tarfile.TarInfo("../escape.bin")
                    payload = b"nope"
                    info.size = len(payload)
                    tar.addfile(info, io.BytesIO(payload))
                with self.assertRaisesRegex(RuntimeError, "isn’t safe"):
                    agent.app_folder_unpack({"file": bad, "path": dest}, home=home)
                self.assertFalse(os.path.exists(os.path.join(tmp, "escape.bin")))

    def test_folder_unpack_clears_names_when_extract_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = os.path.join(tmp, "home")
            movies = os.path.join(tmp, "movies")
            dest = os.path.join(tmp, "new-movies")
            moves = os.path.join(tmp, "moves")
            os.makedirs(home)
            os.makedirs(movies)
            os.makedirs(dest)
            os.makedirs(moves)
            with open(os.path.join(movies, "clip.bin"), "w", encoding="utf-8") as fh:
                fh.write("clip")
            with open(os.path.join(dest, "keep.txt"), "w", encoding="utf-8") as fh:
                fh.write("keep")
            with mock.patch.object(agent, "_moves_dir", return_value=moves):
                packed = agent.app_folder_pack({"path": movies}, home=home)

                def boom(tar, path, **kwargs):
                    os.makedirs(path, exist_ok=True)
                    with open(os.path.join(path, "clip.bin"), "w", encoding="utf-8") as fh:
                        fh.write("partial")
                    raise OSError("extract failed")

                with mock.patch.object(tarfile.TarFile, "extractall", boom):
                    with self.assertRaises(OSError):
                        agent.app_folder_unpack({"file": packed["file"], "path": dest}, home=home)
                self.assertFalse(os.path.exists(os.path.join(dest, "clip.bin")))
                self.assertEqual(Path(dest, "keep.txt").read_text(encoding="utf-8"), "keep")
                with open(os.path.join(dest, "clip.bin"), "w", encoding="utf-8") as fh:
                    fh.write("mine")
                bad = "folder--1700000000001.tar.gz"
                with tarfile.open(os.path.join(moves, bad), "w:gz") as tar:
                    info = tarfile.TarInfo("../escape.bin")
                    payload = b"nope"
                    info.size = len(payload)
                    tar.addfile(info, io.BytesIO(payload))
                with self.assertRaisesRegex(RuntimeError, "isn’t safe"):
                    agent.app_folder_unpack({"file": bad, "path": dest}, home=home)
                self.assertEqual(Path(dest, "clip.bin").read_text(encoding="utf-8"), "mine")

    def test_folder_clear_removes_only_the_copied_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = os.path.join(tmp, "home")
            dest = os.path.join(tmp, "new-movies")
            os.makedirs(home)
            os.makedirs(os.path.join(dest, "nested"))
            with open(os.path.join(dest, "clip.bin"), "w", encoding="utf-8") as fh:
                fh.write("clip")
            with open(os.path.join(dest, "keep.txt"), "w", encoding="utf-8") as fh:
                fh.write("keep")
            with open(os.path.join(dest, "nested", "clip.bin"), "w", encoding="utf-8") as fh:
                fh.write("clip")
            agent.app_folder_clear({"path": dest, "files": ["./clip.bin", "nested/clip.bin", "nested", ".", "../escape.bin", "/etc/passwd"]}, home=home)
            self.assertFalse(os.path.exists(os.path.join(dest, "clip.bin")))
            self.assertFalse(os.path.exists(os.path.join(dest, "nested", "clip.bin")))
            self.assertFalse(os.path.isdir(os.path.join(dest, "nested")))
            self.assertEqual(Path(dest, "keep.txt").read_text(encoding="utf-8"), "keep")
            self.assertTrue(os.path.isdir(dest))

class TelemetryPowerAndSessionsTests(unittest.TestCase):
    def test_windows_gpu_sample_does_not_open_a_console(self):
        class Result:
            stdout = "0, NVIDIA GeForce RTX 4090, GPU-123, 1, 100, 4096, 40, 20\n"

        calls = []

        def fake_run(argv, **kw):
            calls.append((argv, kw))
            return Result()

        previous = agent._last_nvidia
        agent._last_nvidia = None
        try:
            with mock.patch.object(agent.subprocess, "run", fake_run), mock.patch.object(agent, "IS_WINDOWS", True):
                rows = agent.gpus(list_dir=lambda _path: [], read_file=lambda _path: "")
        finally:
            agent._last_nvidia = previous
        self.assertEqual(rows[0]["name"], "NVIDIA GeForce RTX 4090")
        self.assertEqual(calls[0][0][0], "nvidia-smi")
        self.assertEqual(calls[0][1].get("creationflags"), agent._WIN_NO_WINDOW)

    def test_nvidia_gpus_parses_vram_temp_and_power(self):
        sample = "0, NVIDIA GeForce RTX 4090, GPU-123, 55, 8192, 24576, 67, 210.5\n"
        rows = agent._nvidia_gpus(lambda _cmd, _args: sample)
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["used"], 55)
        self.assertEqual(rows[0]["vramUsed"], 8192 * 1024 * 1024)
        self.assertEqual(rows[0]["vramTotal"], 24576 * 1024 * 1024)
        self.assertEqual(rows[0]["temp"], 67.0)
        self.assertEqual(rows[0]["power"], 210.5)

    def test_net_io_calculates_rates_and_skips_virtual(self):
        agent._net_last = None
        proc1 = (
            "Inter-|   Receive\n"
            " face |bytes packets errs drop fifo frame compressed multicast|bytes packets\n"
            "    lo: 1000 10 0 0 0 0 0 0 1000 10\n"
            "docker0: 5000 10 0 0 0 0 0 0 5000 10\n"
            "  eth0: 10000 10 0 0 0 0 0 0 20000 10\n"
        )
        proc2 = (
            "Inter-|   Receive\n"
            " face |bytes packets errs drop fifo frame compressed multicast|bytes packets\n"
            "    lo: 9000 10 0 0 0 0 0 0 9000 10\n"
            "docker0: 99999 10 0 0 0 0 0 0 99999 10\n"
            "  eth0: 12000 10 0 0 0 0 0 0 26000 10\n"
        )
        first = agent.net_io(read_file=lambda _p: proc1, now=lambda: 100.0)
        self.assertEqual(first, {"rx": 0, "tx": 0})
        second = agent.net_io(read_file=lambda _p: proc2, now=lambda: 102.0)
        self.assertEqual(second, {"rx": 1000, "tx": 3000})

    def test_lan_macs_filters_virtual_and_zero(self):
        files = {
            "/sys/class/net/lo/address": "00:00:00:00:00:00\n",
            "/sys/class/net/docker0/address": "02:42:ac:11:00:01\n",
            "/sys/class/net/enp3s0/address": "AA:BB:CC:DD:EE:FF\n",
            "/sys/class/net/wlan0/address": "11:22:33:44:55:66\n",
        }
        macs = agent.lan_macs(list_dir=lambda _r: ["lo", "docker0", "enp3s0", "wlan0"], read_file=lambda p: files.get(p, ""))
        self.assertEqual(macs, ["aa:bb:cc:dd:ee:ff", "11:22:33:44:55:66"])

    def test_trim_scrollback_preserves_utf8_boundaries(self):
        buf = bytearray(b"a" * 5 + "€".encode("utf-8") + b"b" * 5)
        agent._trim_scrollback(buf, limit=7)
        decoded = buf.decode("utf-8")
        self.assertTrue(decoded.endswith("bbbbb"))

    def test_shell_session_resumes_and_replays_scrollback(self):
        class FakeWS:
            def __init__(self):
                self.bin = bytearray()

            def send_binary(self, payload):
                self.bin += payload[4:]

        conn = agent.Connection.__new__(agent.Connection)
        conn.allowed = {"terminal": True}
        conn.ws = FakeWS()
        sent = []
        conn.send = sent.append
        saved = agent._tmux_ready
        agent._tmux_ready = False
        self.addCleanup(setattr, agent, "_tmux_ready", saved)
        try:
            ch1 = agent.open_shell_session(conn, 1, 80, 24, name="test-resume", fresh=True)
            self.assertTrue(any(m.get("op") == "attached" and m.get("resumed") is False for m in sent))
            ch1.write(b"echo SWARM_PERSIST_OK\n")
            deadline = __import__("time").time() + 5
            while __import__("time").time() < deadline and b"SWARM_PERSIST_OK" not in conn.ws.bin:
                __import__("time").sleep(0.05)
            self.assertIn(b"SWARM_PERSIST_OK", conn.ws.bin)
            ch1.close()
            conn.ws = FakeWS()
            sent.clear()
            ch2 = agent.open_shell_session(conn, 2, 80, 24, name="test-resume", fresh=False)
            self.assertTrue(any(m.get("op") == "attached" and m.get("resumed") is True for m in sent))
            self.assertIn(b"SWARM_PERSIST_OK", conn.ws.bin)
            ch2.close()
        finally:
            agent.kill_shell_session("test-resume")

    @unittest.skipUnless(shutil.which("tmux"), "tmux isn't installed")
    def test_shell_outlives_the_connector_with_tmux(self):
        import tempfile
        import time

        class FakeWS:
            def __init__(self):
                self.bin = bytearray()

            def send_binary(self, payload):
                self.bin += payload[4:]

        def wait_for(needle):
            deadline = time.time() + 8
            while time.time() < deadline and needle not in conn.ws.bin:
                time.sleep(0.05)
            self.assertIn(needle, conn.ws.bin)

        tmp = tempfile.mkdtemp()
        socket_name = f"omarchy-test-{os.getpid()}"
        patches = [mock.patch.object(agent, "TMUX_SOCKET", socket_name), mock.patch.object(agent, "CONFIG_DIR", tmp), mock.patch.object(agent, "_tmux_ready", None)]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)
        self.addCleanup(lambda: subprocess.run(["tmux", "-L", socket_name, "kill-server"], stderr=subprocess.DEVNULL))
        conn = agent.Connection.__new__(agent.Connection)
        conn.allowed = {"terminal": True}
        conn.ws = FakeWS()
        sent = []
        conn.send = sent.append
        ch = agent.open_shell_session(conn, 1, 80, 24, name="tmux-keep", fresh=True)
        self.assertTrue(agent._shell_sessions["tmux-keep"].tmux)
        time.sleep(0.5)
        ch.write(b"export KEPT=still-$((20+3)); echo set-$KEPT\r")
        wait_for(b"set-still-23")
        with open(os.path.join(tmp, "tmux.conf"), encoding="utf-8") as f:
            self.assertIn("status off", f.read())
        old = agent._shell_sessions.pop("tmux-keep")
        old.kill("restart", end_shell=False)
        time.sleep(0.5)
        self.assertTrue(agent.tmux_has("tmux-keep"))
        conn.ws = FakeWS()
        sent.clear()
        ch = agent.open_shell_session(conn, 2, 80, 24, name="tmux-keep")
        self.assertTrue(any(m.get("op") == "attached" and m.get("resumed") is True for m in sent))
        time.sleep(0.5)
        ch.write(b"echo got-$KEPT\r")
        wait_for(b"got-still-23")
        agent.kill_shell_session("tmux-keep")
        time.sleep(0.3)
        self.assertFalse(agent.tmux_has("tmux-keep"))

    def test_shell_tab_names_keep_main_and_drop_other_sessions(self):
        self.assertEqual(agent.shell_tab_names(["2", "weird.name", "main"], ["10", "not a tab"]), ["main", "2", "10"])

    def test_terminal_close_tab_rejects_a_bad_name(self):
        with self.assertRaises(RuntimeError) as caught:
            agent.terminal_close_tab("../x")
        self.assertIn("isn’t a terminal tab", str(caught.exception))

    def test_terminal_close_tab_ends_that_shell(self):
        with mock.patch.object(agent, "kill_shell_session") as kill, mock.patch.object(agent, "tmux_kill") as tmux, mock.patch.object(agent, "terminal_tabs", return_value=["main"]):
            self.assertEqual(agent.terminal_close_tab("2"), ["main"])
        kill.assert_called_once_with("2")
        tmux.assert_called_once_with("2")

    def test_terminal_tabs_call_needs_the_terminal_ability(self):
        sent = []
        conn = mock.Mock()
        conn.allowed = {}
        conn.send = sent.append
        agent.Connection.call(conn, {"id": 1, "name": "terminal-tabs", "args": {}})
        self.assertFalse(sent[0]["ok"])
        self.assertIn("doesn’t allow the terminal", sent[0]["error"])

    def test_terminal_tabs_call_lists_shells(self):
        sent = []
        conn = mock.Mock()
        conn.allowed = {"terminal": True}
        conn.send = sent.append
        with mock.patch.object(agent, "terminal_tabs", return_value=["main", "2"]):
            agent.Connection.call(conn, {"id": 7, "name": "terminal-tabs", "args": {}})
        self.assertEqual(sent[0], {"op": "result", "id": 7, "ok": True, "data": {"tabs": ["main", "2"]}})

    def test_power_actions_registered(self):
        self.assertIn("shutdown", agent.ACTIONS)
        self.assertIn("suspend", agent.ACTIONS)

    def test_reboot_uses_reboot_when_systemctl_is_missing(self):
        ran = []
        with mock.patch.object(agent, "IS_WINDOWS", False), mock.patch.object(agent, "IS_MAC", False), mock.patch("shutil.which", lambda name: None if name == "systemctl" else "/bin/" + name), mock.patch.object(agent, "run", lambda cmd, **kw: ran.append(cmd) or ""):
            self.assertTrue(agent.reboot({}))
        self.assertEqual(ran, [["reboot"]])

    def test_shutdown_uses_poweroff_when_systemctl_is_missing(self):
        ran = []
        with mock.patch.object(agent, "IS_WINDOWS", False), mock.patch.object(agent, "IS_MAC", False), mock.patch("shutil.which", lambda name: None if name == "systemctl" else "/bin/" + name), mock.patch.object(agent, "run", lambda cmd, **kw: ran.append(cmd) or ""):
            self.assertTrue(agent.shutdown({}))
        self.assertEqual(ran, [["poweroff"]])

    def test_forget_stops_openrc_when_systemctl_is_missing(self):
        ran = []
        def which(name):
            return "/sbin/rc-service" if name == "rc-service" else None
        with mock.patch.object(agent, "IS_WINDOWS", False), mock.patch.object(agent, "IS_MAC", False), mock.patch("shutil.which", which), mock.patch("subprocess.run", lambda cmd, **kw: ran.append(cmd) or mock.Mock()), mock.patch.object(agent, "_backup_password_dir"), mock.patch("os.unlink"), mock.patch("os._exit") as exited:
            agent.forget()
        self.assertTrue(any(cmd[:3] == ["rc-service", "omarchy-connector", "stop"] for cmd in ran))
        exited.assert_called_with(0)

class ServicesAndFilesTests(unittest.TestCase):
    def test_parse_systemd_and_containers(self):
        units = agent._parse_systemd_units("omarchy-connector.service loaded active running Omarchy connector\n", "user")
        self.assertEqual(len(units), 1)
        self.assertEqual(units[0]["name"], "omarchy-connector.service")
        self.assertEqual(units[0]["sub"], "running")

        pod = agent._parse_containers_json('[{"Id":"1234567890abcdef","Names":["/ollama"],"Image":"ollama/ollama","State":"running","Status":"Up 2h"}]', "podman")
        self.assertEqual(pod[0]["name"], "ollama")
        doc = agent._parse_containers_json('{"ID":"abcdef1234","Names":"redis","Image":"redis:7","State":"exited","Status":"Exited (0)"}\n', "docker")
        self.assertEqual(doc[0]["name"], "redis")
        self.assertEqual(doc[0]["state"], "exited")

    def test_services_control_blocks_system_units_and_bad_names(self):
        with self.assertRaisesRegex(RuntimeError, "read-only"):
            agent.services_control({"kind": "system", "name": "sshd.service", "action": "restart"})
        with self.assertRaisesRegex(RuntimeError, "Invalid service name"):
            agent.services_control({"kind": "user", "name": "bad;rm -rf /", "action": "restart"})
        with self.assertRaisesRegex(RuntimeError, "Choose start"):
            agent.services_control({"kind": "user", "name": "demo.service", "action": "mask"})

    def test_files_jail_keeps_credentials_private(self):
        with tempfile.TemporaryDirectory() as home:
            os.makedirs(os.path.join(home, ".ssh"))
            with open(os.path.join(home, ".ssh", "id_ed25519"), "w") as f:
                f.write("key")
            os.makedirs(os.path.join(home, ".local", "share", "keyrings"))
            os.makedirs(os.path.join(home, "Documents"))
            names = [i["name"] for i in agent.files_list({"path": "/Home"}, home=home)["items"]]
            self.assertIn("Documents", names)
            self.assertNotIn(".ssh", names)
            for p in ("/Home/.ssh/id_ed25519", "/Home/.ssh"):
                with self.assertRaises(RuntimeError):
                    agent.files_read({"path": p}, home=home)
            with self.assertRaises(RuntimeError):
                agent.files_write({"path": "/Home/.ssh/authorized_keys", "data": "eA=="}, home=home)
            with self.assertRaises(RuntimeError):
                agent.files_list({"path": "/Home/.local/share/keyrings"}, home=home)

    def test_renaming_or_trashing_a_link_acts_on_the_link_not_what_it_points_to(self):
        with tempfile.TemporaryDirectory() as home:
            os.makedirs(os.path.join(home, "docs"))
            real = os.path.join(home, "docs", "report.txt")
            with open(real, "w") as f:
                f.write("report")
            os.symlink(real, os.path.join(home, "shortcut"))
            res = agent.files_rename({"path": "/Home/shortcut", "newName": "renamed"}, home=home)
            self.assertEqual(res["path"], "/Home/renamed")
            self.assertTrue(os.path.islink(os.path.join(home, "renamed")))
            self.assertFalse(os.path.lexists(os.path.join(home, "shortcut")))
            self.assertTrue(os.path.isfile(real), "the file the link points to must stay where it was")
            agent.files_trash({"path": "/Home/renamed"}, home=home)
            self.assertFalse(os.path.lexists(os.path.join(home, "renamed")))
            self.assertTrue(os.path.islink(os.path.join(home, ".local", "share", "Trash", "files", "renamed")))
            self.assertTrue(os.path.isfile(real))

    def test_files_jail_blocks_traversal_symlink_escape_and_connector_config(self):
        with tempfile.TemporaryDirectory() as outer:
            home = os.path.join(outer, "home")
            outside = os.path.join(outer, "secret.txt")
            os.makedirs(home)
            with open(outside, "w") as f:
                f.write("top secret")
            os.symlink(outside, os.path.join(home, "escape.txt"))
            os.symlink(outer, os.path.join(home, "escape_dir"))

            agent.files_mkdir({"path": "/Home/docs"}, home=home)
            b64 = __import__("base64").b64encode(b"hello world").decode("ascii")
            agent.files_write({"path": "/Home/docs/a.txt", "data": b64}, home=home)
            listed = agent.files_list({"path": "/Home/docs"}, home=home)
            self.assertEqual([i["name"] for i in listed["items"]], ["a.txt"])
            read_res = agent.files_read({"path": "/Home/docs/a.txt"}, home=home)
            self.assertEqual(__import__("base64").b64decode(read_res["data"]), b"hello world")
            agent.files_rename({"path": "/Home/docs/a.txt", "newName": "b.txt"}, home=home)
            agent.files_trash({"path": "/Home/docs/b.txt"}, home=home)
            self.assertTrue(os.path.exists(os.path.join(home, ".local", "share", "Trash", "files", "b.txt")))

            with self.assertRaises(RuntimeError):
                agent.files_read({"path": "/Home/../secret.txt"}, home=home)
            with self.assertRaises(RuntimeError):
                agent.files_read({"path": "/Home/escape.txt"}, home=home)
            with self.assertRaises(RuntimeError):
                agent.files_write({"path": "/Home/escape_dir/pwn.txt", "data": b64}, home=home)
            with self.assertRaises(RuntimeError):
                agent.files_list({"path": "/etc"}, home=home)

            top = agent.files_list({"path": "/Home"}, home=home)
            names = [i["name"] for i in top["items"]]
            self.assertNotIn("escape.txt", names)
            self.assertNotIn("escape_dir", names)

            cfg_dir = os.path.join(home, ".config", "omarchy-connector")
            os.makedirs(cfg_dir)
            with open(os.path.join(cfg_dir, "config.json"), "w") as f:
                f.write('{"key":"secret"}')
            with mock.patch.object(agent, "CONFIG_DIR", cfg_dir):
                with self.assertRaises(RuntimeError):
                    agent.files_read({"path": "/Home/.config/omarchy-connector/config.json"}, home=home)

class PostureTests(unittest.TestCase):
    def test_listening_ports_filters_loopback_and_non_listen(self):
        proc_tcp = (
            "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n"
            "   0: 00000000:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000 0 1\n"
            "   1: 0100007F:07E5 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000 0 2\n"
            "   2: 00000000:0050 00000000:0000 01 00000000:00000000 00:00000000 00000000  1000 0 3\n"
        )
        ports = agent._listening_ports(read_file=lambda p: proc_tcp if p.endswith("/tcp") else "")
        self.assertEqual(ports, [{"port": 8080, "proto": "tcp", "addr": "0.0.0.0"}])

    def test_reboot_required_detects_debian_stamp_and_arch_kernel_mismatch(self):
        needed, _ = agent._reboot_required(exists=lambda p: p == "/var/run/reboot-required", list_dir=lambda _: [], kernel="6.8.0")
        self.assertTrue(needed)
        needed2, reason2 = agent._reboot_required(exists=lambda p: p == "/usr/lib/modules", list_dir=lambda _: ["7.3.0-omarchy"], kernel="7.2.15-omarchy")
        self.assertTrue(needed2)
        self.assertIn("7.2.15-omarchy", reason2)
        needed3, _ = agent._reboot_required(exists=lambda p: p == "/usr/lib/modules", list_dir=lambda _: ["7.2.15-omarchy"], kernel="7.2.15-omarchy")
        self.assertFalse(needed3)

if __name__ == "__main__":
    unittest.main()

class WindowsConnectorTests(unittest.TestCase):
    def test_windows_keeps_terminal_files_power_and_desktop(self):
        got = agent.supported_abilities({k: True for k in agent.ABILITY_NAMES}, windows=True)
        self.assertEqual({k for k, v in got.items() if v}, {"terminal", "files", "manage", "desktop"})
        mac = agent.supported_abilities({k: True for k in agent.ABILITY_NAMES}, windows=False, mac=True)
        self.assertEqual({k for k, v in mac.items() if v}, {"terminal", "files", "manage", "desktop"})
        self.assertTrue(agent.supported_abilities({"desktop": True}, windows=False)["desktop"])

    def test_loads_and_reads_as_windows(self):
        home = tempfile.mkdtemp()
        os.makedirs(os.path.join(home, "Docs"))
        with open(os.path.join(home, "Docs", "a.txt"), "w") as f:
            f.write("hi\n")
        script = f"""
import sys, os, json
import http.server, http.client, shutil, subprocess, ssl, socket, select, signal, urllib.request, ctypes, getpass, platform
for m in ("fcntl", "pty", "pwd", "termios"):
    sys.modules[m] = None
real, sys.platform = sys.platform, "win32"
os.environ["LOCALAPPDATA"] = {home!r} + "/AppData/Local"
sys.path.insert(0, {str(Path(__file__).resolve().parent)!r})
import agent
sys.platform = real
assert agent.IS_WINDOWS and agent.pty is None
assert agent.CONFIG_DIR.endswith("AppData/Local/omarchy-connector")
i = agent.info()
assert i["osId"] == "windows" and i["desktop"]["ok"] is False
agent.metrics(agent.package_manager())
assert agent.clip_files_list({{"path": "Docs"}}, home={home!r})["entries"][0]["name"] == "a.txt"
assert agent.files_stat({{"path": "Docs/a.txt"}}, home={home!r})["size"] == 3
for bad in ("../", "Docs/../../x"):
    try:
        agent.clip_files_list({{"path": bad}}, home={home!r})
        raise SystemExit("escaped " + bad)
    except RuntimeError:
        pass
prep = agent.prepare_write("Docs/b.txt", 3, home={home!r})
os.write(prep["fd"], b"new")
agent.commit_write(prep)
assert open(os.path.join({home!r}, "Docs", "b.txt"), "rb").read() == b"new"
try:
    agent.prepare_write("Docs/a.txt", 3, home={home!r})
    raise SystemExit("an existing file was about to be replaced")
except RuntimeError:
    pass
print("ok")
"""
        r = subprocess.run([sys.executable, "-I", "-c", script], capture_output=True, text=True, timeout=60)
        self.assertEqual(r.stdout.strip(), "ok", r.stderr)
