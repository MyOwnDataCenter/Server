import base64
import importlib.util
import json
import os
import socket
import sys
import tempfile
import unittest
from io import StringIO
from unittest.mock import patch

_dir = os.path.dirname(__file__)
_spec = importlib.util.spec_from_file_location("lxc_helper", os.path.join(_dir, "lxc-helper.py"))
lxc_helper = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(lxc_helper)


class LxcGuestExec(unittest.TestCase):
    def test_guest_exec_runs_an_allowlisted_path_inside_the_container(self):
        calls = []

        def fake_run(cmd, args, input=None, timeout=120):
            calls.append((cmd, args, input, timeout))
            return ""

        with patch.object(lxc_helper, "incus_path", return_value="/usr/bin/incus"):
            out = json.loads(
                lxc_helper.guest_exec(
                    run=fake_run,
                    body={"name": "web", "path": "bash", "args": ["-lc", "id joseph"], "input": "pem"},
                )
            )
        self.assertTrue(out["ok"])
        self.assertEqual(calls[0][1][:5], ["exec", "web", "--", "bash", "-lc"])
        self.assertIn("sh", lxc_helper.GUEST_EXEC_PATHS)
        self.assertIn("systemctl", lxc_helper.GUEST_EXEC_PATHS)
        self.assertIn("/bin/sh", lxc_helper.GUEST_EXEC_PATHS)
        self.assertEqual(calls[0][2], "pem")
        self.assertGreaterEqual(calls[0][3], 600)
        with self.assertRaises(lxc_helper.HelperError):
            lxc_helper.guest_exec(run=fake_run, body={"name": "web", "path": "/bin/rm", "args": ["-rf", "/"]})
        with self.assertRaises(lxc_helper.HelperError):
            lxc_helper.guest_exec(run=fake_run, body={"name": "../etc", "path": "bash", "args": ["-lc", "id"]})
        self.assertEqual(len(calls), 1)


class LxcHelperNixos(unittest.TestCase):
    def test_write_config_creates_share(self):
        calls = []

        def fake_run(cmd, args, input=None, timeout=120):
            calls.append((cmd, args))
            return ""

        with tempfile.TemporaryDirectory() as tmp:
            env = {"XDG_DATA_HOME": tmp}
            with patch.dict(os.environ, env, clear=False):
                out = json.loads(
                    lxc_helper.write_nixos_config(
                        run=fake_run,
                        body={"name": "web", "configuration": "{ }\n", "cacheConf": "extra-substituters = http://x\n"},
                    )
                )
                self.assertTrue(out["ok"])
                root = os.path.join(tmp, "omarchy-connector", "nixos-configs", "web")
                self.assertEqual(out["path"], root)
                self.assertTrue(os.path.isdir(root))
                with open(os.path.join(root, "configuration.nix"), encoding="utf-8") as fh:
                    self.assertEqual(fh.read(), "{ }\n")
                with open(os.path.join(root, "nix-cache.conf"), encoding="utf-8") as fh:
                    self.assertIn("extra-substituters", fh.read())

    def test_read_config_missing(self):
        with tempfile.TemporaryDirectory() as tmp:
            with patch.dict(os.environ, {"XDG_DATA_HOME": tmp}, clear=False):
                out = json.loads(lxc_helper.read_nixos_config("app"))
                self.assertEqual(out, {"config": "", "present": False, "cacheConf": ""})

    def test_write_config_rejects_null_and_oversized(self):
        with tempfile.TemporaryDirectory() as tmp:
            with patch.dict(os.environ, {"XDG_DATA_HOME": tmp}, clear=False):
                with self.assertRaises(lxc_helper.HelperError) as null:
                    lxc_helper.write_nixos_config(body={"name": "web", "configuration": "x\0y"})
                self.assertIn("null", str(null.exception).lower())
                with self.assertRaises(lxc_helper.HelperError) as big:
                    lxc_helper.write_nixos_config(body={"name": "web", "configuration": "x" * (512 * 1024 + 1)})
                self.assertIn("too large", str(big.exception))

    def test_delete_removes_the_nixos_share_and_leaves_the_others(self):
        def fake_run(cmd, args, input=None, timeout=120):
            return ""

        with tempfile.TemporaryDirectory() as tmp:
            with patch.dict(os.environ, {"XDG_DATA_HOME": tmp}, clear=False):
                home = os.path.join(tmp, "omarchy-connector", "nixos-configs")
                os.makedirs(os.path.join(home, "web"))
                os.makedirs(os.path.join(home, "debian-1"))
                outside = os.path.join(tmp, "outside")
                os.makedirs(outside)
                with open(os.path.join(outside, "keep"), "w", encoding="utf-8") as fh:
                    fh.write("stay\n")
                os.symlink(outside, os.path.join(home, "linked"))
                with patch.object(lxc_helper, "incus_path", return_value="/usr/bin/incus"):
                    out = json.loads(lxc_helper.delete_container(run=fake_run, name="web"))
                self.assertTrue(out["ok"])
                self.assertFalse(os.path.exists(os.path.join(home, "web")))
                self.assertTrue(os.path.isdir(os.path.join(home, "debian-1")))
                self.assertTrue(os.path.islink(os.path.join(home, "linked")))
                with open(os.path.join(outside, "keep"), encoding="utf-8") as fh:
                    self.assertEqual(fh.read(), "stay\n")

    def test_ensure_nixos_image_refuses_other_urls(self):
        with self.assertRaises(lxc_helper.HelperError) as err:
            lxc_helper.ensure_nixos_image(body={"url": "https://evil.example/bundle.tar.xz"})
        self.assertIn("isn’t allowed", str(err.exception))

    def test_launch_nixos_share_adds_disk(self):
        calls = []

        def fake_run(cmd, args, input=None, timeout=120):
            calls.append(args)
            return ""

        with tempfile.TemporaryDirectory() as tmp:
            with patch.dict(os.environ, {"XDG_DATA_HOME": tmp}, clear=False):
                with patch.object(lxc_helper, "incus_path", return_value="/usr/bin/incus"):
                    lxc_helper.launch_containers(
                        run=fake_run,
                        body={
                            "name": "nix1",
                            "source": "images:nixos/24.11",
                            "configs": ["security.nesting=true"],
                            "diskGiB": 8,
                            "nixosShare": True,
                        },
                    )
        self.assertTrue(any(a[0] == "launch" for a in calls))
        mount = next(a for a in calls if a[0] == "config" and "modc-nixos-config" in a)
        self.assertIn("readonly=true", mount)
        self.assertTrue(any(x.startswith("source=") for x in mount))

    def test_launch_allows_only_library_aliases_templates_and_create_config_keys(self):
        calls = []

        def fake_run(cmd, args, input=None, timeout=120):
            calls.append(args)
            return ""

        self.assertEqual(
            lxc_helper.LAUNCH_CONFIG_KEYS,
            frozenset(
                {
                    "limits.cpu",
                    "limits.cpu.allowance",
                    "limits.memory",
                    "limits.memory.swap",
                    "boot.autostart",
                    "security.nesting",
                    "user.modc.nixos",
                }
            ),
        )
        with patch.object(lxc_helper, "incus_path", return_value="/usr/bin/incus"):
            out = json.loads(
                lxc_helper.launch_containers(
                    run=fake_run,
                    body={
                        "name": "web",
                        "source": "images:debian/12",
                        "configs": [
                            "limits.cpu=2",
                            "limits.cpu.allowance=50%",
                            "limits.memory=1024MiB",
                            "limits.memory.swap=true",
                            "boot.autostart=true",
                        ],
                        "diskGiB": 8,
                    },
                )
            )
            self.assertEqual(out["name"], "web")
            self.assertEqual(
                calls[0],
                [
                    "launch",
                    "images:debian/12",
                    "web",
                    "--config",
                    "limits.cpu=2",
                    "--config",
                    "limits.cpu.allowance=50%",
                    "--config",
                    "limits.memory=1024MiB",
                    "--config",
                    "limits.memory.swap=true",
                    "--config",
                    "boot.autostart=true",
                    "--device",
                    "root,size=8GiB",
                ],
            )
            lxc_helper.launch_containers(
                run=fake_run,
                body={
                    "name": "nix1",
                    "source": "modc/nixos",
                    "configs": ["security.nesting=true", "user.modc.nixos=true"],
                    "diskGiB": 8,
                },
            )
            lxc_helper.launch_containers(
                run=fake_run,
                body={"name": "saved", "source": "modc/web-1", "configs": [], "diskGiB": 4},
            )
            rejected = [
                {"name": "web", "source": "images:debian/12/default", "configs": []},
                {"name": "web", "source": "template:modc/web", "configs": []},
                {"name": "web", "source": "/tmp/rootfs", "configs": []},
                {"name": "web", "source": "https://evil.example/img", "configs": []},
                {"name": "web", "source": "e3b0c44298fc1c14", "configs": []},
                {"name": "web", "source": "images:Debian/12", "configs": []},
                {"name": "web", "source": "local:modc/web", "configs": []},
                {"name": "web", "source": "modc/Web", "configs": []},
                {"name": "web", "source": "", "configs": []},
                {"name": "../etc", "source": "images:debian/12", "configs": []},
                {"name": "web", "source": "images:debian/12", "configs": ["security.privileged=true"]},
                {"name": "web", "source": "images:debian/12", "configs": ["raw.lxc=lxc.cap.drop="]},
                {"name": "web", "source": "images:debian/12", "configs": ["user.modc.notes=hi"]},
                {"name": "web", "source": "images:debian/12", "configs": ["boot.autostart.priority=1"]},
                {"name": "web", "source": "images:debian/12", "configs": ["limits.processes=10"]},
                {"name": "web", "source": "images:debian/12", "configs": ["limits.cpu.priority=5"]},
                {"name": "web", "source": "images:debian/12", "configs": ["limits.cpu="]},
                {"name": "web", "source": "images:debian/12", "configs": ["security.nesting=true\nraw.lxc=x"]},
            ]
            for body in rejected:
                with self.assertRaises(lxc_helper.HelperError):
                    lxc_helper.launch_containers(run=fake_run, body=body)
        self.assertEqual(sum(1 for row in calls if row and row[0] == "launch"), 3)


class LxcFirstSetup(unittest.TestCase):
    def test_password_and_key_go_in_on_stdin_not_argv(self):
        calls = []

        def fake_run(cmd, args, input=None, timeout=120, binary=False):
            calls.append((args, input))
            return ""

        key = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGq chris@laptop"
        with patch.object(lxc_helper, "incus_path", return_value="/usr/bin/incus"):
            out = json.loads(
                lxc_helper.first_setup(
                    run=fake_run,
                    body={"name": "web", "password": "correct horse", "sshKey": key},
                )
            )
        self.assertTrue(out["ok"])
        self.assertEqual(calls[0][0], ["exec", "web", "--", "chpasswd"])
        self.assertEqual(calls[0][1], "root:correct horse\n")
        self.assertNotIn("correct horse", " ".join(calls[0][0]))
        self.assertEqual(
            calls[1][0],
            ["exec", "web", "--", "sh", "-c", "umask 077 && mkdir -p /root/.ssh && cat >> /root/.ssh/authorized_keys"],
        )
        self.assertEqual(calls[1][1], key + "\n")
        self.assertNotIn(key, " ".join(calls[1][0]))
        with self.assertRaises(lxc_helper.HelperError):
            lxc_helper.first_setup(run=fake_run, body={"name": "web", "password": "short"})
        with self.assertRaises(lxc_helper.HelperError):
            lxc_helper.first_setup(run=fake_run, body={"name": "web", "password": "correct:horse"})
        with self.assertRaises(lxc_helper.HelperError):
            lxc_helper.first_setup(run=fake_run, body={"name": "web", "sshKey": "not a key"})
        with self.assertRaises(lxc_helper.HelperError):
            lxc_helper.first_setup(run=fake_run, body={"name": "web", "password": "correct horse", "command": "rm -rf /"})
        self.assertEqual(len(calls), 2)

    def test_first_setup_retries_then_reports_the_password(self):
        def fake_run(cmd, args, input=None, timeout=120, binary=False):
            raise lxc_helper.HelperError("container not ready")

        with patch.object(lxc_helper, "incus_path", return_value="/usr/bin/incus"):
            with patch.object(lxc_helper.time, "sleep", return_value=None):
                with self.assertRaises(lxc_helper.HelperError) as err:
                    lxc_helper.first_setup(run=fake_run, body={"name": "web", "password": "correct horse"})
        self.assertIn("root password", str(err.exception))
        self.assertNotIn("correct horse", str(err.exception))

    def test_main_dispatches_first_setup(self):
        seen = {}

        def fake(run=None, body=None):
            seen["body"] = body
            return '{"ok": true}'

        with patch.object(lxc_helper, "first_setup", fake):
            with patch.object(lxc_helper.sys, "argv", ["lxc-helper.py", "first-setup"]):
                with patch.object(lxc_helper.sys, "stdin", StringIO('{"name": "web", "password": "correct horse"}')):
                    code = lxc_helper.main()
        self.assertEqual(code, 0)
        self.assertEqual(seen["body"]["name"], "web")
        self.assertEqual(seen["body"]["password"], "correct horse")
        with patch.object(lxc_helper.sys, "argv", ["lxc-helper.py", "sh"]):
            self.assertEqual(lxc_helper.main(), 2)


class LxcConfigPortsSnapshots(unittest.TestCase):
    def test_config_allowlist_disk_and_rejected_keys(self):
        calls = []

        def fake_run(cmd, args, input=None, timeout=120, binary=False):
            calls.append(args)
            if args[:2] == ["list", "web"]:
                return json.dumps([{"name": "web", "expanded_devices": {"root": {"size": "8GiB"}}}])
            if args[:4] == ["config", "device", "set", "web"]:
                raise lxc_helper.HelperError("not set yet")
            return ""

        with patch.object(lxc_helper, "incus_path", return_value="/usr/bin/incus"):
            with patch.object(lxc_helper, "host_cpus", return_value=4):
                with patch.object(lxc_helper, "host_memory_mib", return_value=2048):
                    lxc_helper.apply_config(
                        run=fake_run,
                        body={
                            "name": "web",
                            "set": {
                                "limits.cpu": "2",
                                "limits.memory": "512MiB",
                                "user.modc.notes": "hi",
                            },
                            "unset": ["limits.cpu.allowance"],
                            "diskGiB": 16,
                        },
                    )
                    with self.assertRaises(lxc_helper.HelperError) as bad:
                        lxc_helper.apply_config(run=fake_run, body={"name": "web", "set": {"security.privileged": "true"}})
                    self.assertIn("isn’t allowed", str(bad.exception))
                    with self.assertRaises(lxc_helper.HelperError) as shrink:
                        lxc_helper.apply_config(run=fake_run, body={"name": "web", "diskGiB": 4})
                    self.assertIn("grow but not shrink", str(shrink.exception))
                    with self.assertRaises(lxc_helper.HelperError):
                        lxc_helper.apply_config(run=fake_run, body={"name": "web", "set": {"limits.cpu": "8"}})
        joined = [" ".join(a) for a in calls]
        self.assertIn("config set web limits.cpu=2 limits.memory=512MiB user.modc.notes=hi", joined)
        self.assertIn("config unset web limits.cpu.allowance", joined)
        self.assertIn("config device override web root size=16GiB", joined)
        self.assertNotIn("security.privileged", " ".join(joined))

    def test_ports_match_the_local_proxy_device(self):
        calls = []

        def fake_run(cmd, args, input=None, timeout=120, binary=False):
            calls.append(args)
            if args[:2] == ["list", "--format"]:
                return json.dumps(
                    [
                        {
                            "name": "other",
                            "devices": {"port-tcp-9000": {"type": "proxy", "listen": "tcp:0.0.0.0:9000", "connect": "tcp:127.0.0.1:80"}},
                        }
                    ]
                )
            if args[:2] == ["project", "get"] and args[3] in ("restricted.backups", "restricted.snapshots", "restricted.devices.proxy"):
                return "allow\n"
            return ""

        with patch.object(lxc_helper, "incus_path", return_value="/usr/bin/incus"):
            with self.assertRaises(lxc_helper.HelperError) as low:
                lxc_helper.add_port(run=fake_run, body={"name": "web", "protocol": "tcp", "hostPort": 80, "containerPort": 80})
            self.assertIn("1024", str(low.exception))
            with self.assertRaises(lxc_helper.HelperError) as taken:
                lxc_helper.add_port(run=fake_run, body={"name": "web", "protocol": "tcp", "hostPort": 9000, "containerPort": 80})
            self.assertIn("other already uses port 9000", str(taken.exception))
            lxc_helper.add_port(run=fake_run, body={"name": "web", "protocol": "tcp", "hostPort": 8080, "containerPort": 80})
            lxc_helper.remove_port(run=fake_run, body={"name": "web", "protocol": "udp", "hostPort": 8080})
        self.assertIn(
            ["config", "device", "add", "web", "port-tcp-8080", "proxy", "listen=tcp:0.0.0.0:8080", "connect=tcp:127.0.0.1:80"],
            calls,
        )
        self.assertIn(["config", "device", "remove", "web", "port-udp-8080"], calls)

    def test_snapshot_name_rule(self):
        calls = []

        def fake_run(cmd, args, input=None, timeout=120, binary=False):
            calls.append(args)
            if args[:2] == ["project", "get"] and args[3] in ("restricted.backups", "restricted.snapshots", "restricted.devices.proxy"):
                return "allow\n"
            return ""

        with patch.object(lxc_helper, "incus_path", return_value="/usr/bin/incus"):
            with self.assertRaises(lxc_helper.HelperError):
                lxc_helper.snapshot_action(run=fake_run, body={"name": "web", "snapshot": "bad name", "action": "create"})
            with self.assertRaises(lxc_helper.HelperError):
                lxc_helper.snapshot_action(run=fake_run, body={"name": "web", "snapshot": "ok", "action": "shell"})
            lxc_helper.snapshot_action(run=fake_run, body={"name": "web", "snapshot": "before-update", "action": "create"})
        self.assertEqual([c for c in calls if c[:1] == ["snapshot"]], [["snapshot", "create", "web", "before-update"]])

    def test_snapshot_and_add_port_allow_project_features_first(self):
        order = []

        def fake_allow(run=None):
            order.append("allow")
            return json.dumps({"ok": True})

        def fake_run(cmd, args, input=None, timeout=120, binary=False):
            if args[:1] == ["snapshot"]:
                order.append("snapshot " + args[1])
            if args[:3] == ["config", "device", "add"]:
                order.append("add-port")
            if args[:2] == ["list", "--format"]:
                return "[]"
            return ""

        with patch.object(lxc_helper, "incus_path", return_value="/usr/bin/incus"):
            with patch.object(lxc_helper, "allow_backups", side_effect=fake_allow):
                lxc_helper.snapshot_action(run=fake_run, body={"name": "web", "snapshot": "before", "action": "create"})
                lxc_helper.snapshot_action(run=fake_run, body={"name": "web", "snapshot": "before", "action": "restore"})
                lxc_helper.add_port(run=fake_run, body={"name": "web", "protocol": "tcp", "hostPort": 8080, "containerPort": 80})
        self.assertIn("allow", order)
        self.assertLess(order.index("allow"), order.index("snapshot create"))
        self.assertLess(order.index("allow"), order.index("add-port"))

    def test_list_keeps_snapshots(self):
        raw = json.dumps(
            [{"name": "web", "type": "container", "snapshots": [{"name": "s1", "created_at": "2026-01-01T00:00:00Z"}], "type": "container"}]
        )

        def fake_run(cmd, args, input=None, timeout=120, binary=False):
            return raw

        out = json.loads(lxc_helper.list_containers(run=fake_run))
        self.assertEqual(out[0]["snapshots"][0]["name"], "s1")


class LxcFilesBackupsTemplates(unittest.TestCase):
    def test_files_reject_escape_and_keep_bytes_out_of_argv(self):
        calls = []

        def fake_run(cmd, args, input=None, timeout=120, binary=False):
            calls.append((args, input, binary))
            if args[0] == "file" and args[1] == "pull":
                dest = args[-1]
                if dest != "-":
                    with open(dest, "wb") as fh:
                        fh.write(b"payload-bytes")
                return b"payload-bytes"
            if args[0] == "query":
                return '["hello.txt"]'
            return ""

        with tempfile.TemporaryDirectory() as tmp:
            with patch.dict(os.environ, {"XDG_DATA_HOME": tmp}, clear=False):
                with patch.object(lxc_helper, "incus_path", return_value="/usr/bin/incus"):
                    with patch.object(lxc_helper, "incus_file_type", return_value=("file", 5)):
                        with self.assertRaises(lxc_helper.HelperError):
                            lxc_helper.list_dir(run=fake_run, body={"name": "web", "path": "/root/../etc"})
                        with self.assertRaises(lxc_helper.HelperError):
                            lxc_helper.file_stage(run=fake_run, body={"name": "web", "path": "/root/\0secret"})
                        listed = json.loads(lxc_helper.list_dir(run=fake_run, body={"name": "web", "path": "/root"}))
                        self.assertEqual(listed["entries"][0]["name"], "hello.txt")
                        self.assertEqual(listed["entries"][0]["type"], "file")
                        query = next(args for args, _, _ in calls if args[0] == "query" and any("%2Froot" in str(part) for part in args))
                        self.assertNotIn("--project", query)
                        self.assertEqual(query[0], "query")
                        self.assertIn("project=user-%s" % os.getuid(), query[1])
                        self.assertNotIn("project=default", query[1])
                        self.assertIn("%2Froot", query[1])
                        self.assertFalse(any(args[0] == "query" and "--project" in args for args, _, _ in calls))
                        self.assertFalse(any(args[0] == "exec" for args, _, _ in calls))
                        staged = json.loads(lxc_helper.file_stage(run=fake_run, body={"name": "web", "path": "/root/hello.txt"}))
                        self.assertEqual(staged["dir"], False)
                        self.assertEqual(staged["size"], len(b"payload-bytes"))
                        self.assertRegex(staged["token"], r"^[0-9a-f]{16}$")
                        chunk = json.loads(lxc_helper.file_chunk(body={"token": staged["token"], "offset": 0, "length": staged["size"]}))
                        self.assertEqual(chunk["data"], "cGF5bG9hZC1ieXRlcw==")
                        self.assertTrue(chunk["eof"])
                        lxc_helper.file_drop(body={"token": staged["token"]})
                        self.assertFalse(os.path.exists(os.path.join(tmp, "omarchy-connector", "file-stage", staged["token"])))
                        joined = b" ".join(a.encode() if isinstance(a, str) else a for a in calls[-1][0])
                        self.assertNotIn(b"payload-bytes", joined)
                        lxc_helper.push_file(run=fake_run, body={"name": "web", "path": "/root/up.txt", "data": "eHl6"})
            push = calls[-1]
            self.assertEqual(push[0][:4], ["file", "push", "-", "web/root/up.txt"])
            self.assertIn("--uid", push[0])
            self.assertIn("0", push[0])
            self.assertIn("--mode", push[0])
            self.assertIn("0644", push[0])
            self.assertEqual(push[1], b"xyz")
            self.assertNotIn(b"xyz", b" ".join(a.encode() for a in push[0]))
            with patch.object(lxc_helper, "FILE_LIMIT", 2):
                with self.assertRaises(lxc_helper.HelperError) as big:
                    lxc_helper.push_file(run=fake_run, body={"name": "web", "path": "/root/up.txt", "data": "eHl6"})
                self.assertIn("100 MB", str(big.exception))

    def test_allow_backups_uses_the_connector_root_helper(self):
        self.assertTrue(hasattr(lxc_helper, "allow_backups"))
        calls = []

        allowed = {"ok": False}

        def fake_run(cmd, args, input=None, timeout=120, binary=False):
            calls.append((cmd, list(args)))
            if args[:2] == ["project", "get"]:
                return "allow\n" if allowed["ok"] else ""
            if cmd != "sudo":
                raise lxc_helper.HelperError("not installed")
            allowed["ok"] = True
            return ""

        out = json.loads(lxc_helper.allow_backups(run=fake_run))
        self.assertEqual(out["ok"], True)
        sudo_calls = [call for call in calls if call[0] == "sudo"]
        self.assertEqual(sudo_calls[0][1][:2], ["-n", "/usr/local/libexec/omarchy-connector/helper.py"])
        self.assertEqual(sudo_calls[0][1][-1], "incus-allow-backups")

    def test_allow_backups_uses_systemd_run_when_no_new_privs_is_set(self):
        calls = []

        allowed = {"ok": False}

        def fake_run(cmd, args, input=None, timeout=120, binary=False):
            calls.append((cmd, list(args)))
            if args[:2] == ["project", "get"]:
                return "allow\n" if allowed["ok"] else ""
            if cmd != "sudo" and "sudo" not in args:
                raise lxc_helper.HelperError("not installed")
            allowed["ok"] = True
            return ""

        with patch.object(lxc_helper, "_no_new_privs", return_value=True):
            out = json.loads(lxc_helper.allow_backups(run=fake_run))
        self.assertEqual(out["ok"], True)
        wrapped = [call for call in calls if os.path.basename(str(call[0])) == "systemd-run"]
        self.assertTrue(wrapped)
        argv = [wrapped[0][0], *wrapped[0][1]]
        self.assertIn("--pipe", argv)
        self.assertNotIn("--pty", argv)
        self.assertEqual(argv[argv.index("--") + 1:][:2], ["sudo", "-n"])
        self.assertIn("incus-allow-backups", argv)
        self.assertFalse(any(call[0] == "sudo" for call in calls))

    def test_allow_backups_is_done_when_the_project_already_allows_them(self):
        calls = []

        def fake_run(cmd, args, input=None, timeout=120, binary=False):
            calls.append((cmd, list(args)))
            if args[:3] == ["project", "get", "default"] and args[3] in (
                "restricted.backups",
                "restricted.snapshots",
                "restricted.devices.proxy",
            ):
                return "allow\n"
            raise lxc_helper.HelperError("not asked")

        out = json.loads(lxc_helper.allow_backups(run=fake_run))
        self.assertEqual(out["ok"], True)
        asked = [args[3] for _cmd, args in calls if args[:3] == ["project", "get", "default"]]
        self.assertEqual(asked, ["restricted.backups", "restricted.snapshots", "restricted.devices.proxy"])
        self.assertFalse(any(cmd == "sudo" for cmd, _args in calls))

    def test_allow_backups_asks_sudo_when_only_backups_are_allowed(self):
        calls = []

        allowed = {"ok": False}

        def fake_run(cmd, args, input=None, timeout=120, binary=False):
            calls.append((cmd, list(args)))
            if args[:2] == ["project", "get"] and args[3] == "restricted.backups":
                return "allow\n"
            if args[:2] == ["project", "get"]:
                return "allow\n" if allowed["ok"] else "\n"
            if cmd == "sudo" or "sudo" in args:
                allowed["ok"] = True
                return ""
            raise lxc_helper.HelperError("not asked")

        out = json.loads(lxc_helper.allow_backups(run=fake_run))
        self.assertEqual(out["ok"], True)
        self.assertTrue(any(cmd == "sudo" or "sudo" in args for cmd, args in calls))

    def test_allow_backups_fails_when_the_helper_returns_and_snapshots_are_still_not_allowed(self):
        def fake_run(cmd, args, input=None, timeout=120, binary=False):
            if args[:2] == ["project", "get"] and args[3] == "restricted.backups":
                return "allow\n"
            if args[:2] == ["project", "get"]:
                return "\n"
            if cmd == "sudo" or "sudo" in args:
                return ""
            raise lxc_helper.HelperError("not asked")

        with self.assertRaises(lxc_helper.HelperError) as err:
            lxc_helper.allow_backups(run=fake_run)
        self.assertIn("has to allow container moves", str(err.exception))

    def test_allow_backups_asks_the_server_to_set_it_up_when_sudo_needs_a_password(self):
        def fake_run(cmd, args, input=None, timeout=120, binary=False):
            if cmd == "incus":
                raise lxc_helper.HelperError("incus is not installed")
            raise lxc_helper.HelperError("sudo: a password is required")

        with self.assertRaises(lxc_helper.HelperError) as err:
            lxc_helper.allow_backups(run=fake_run)
        self.assertIn("has to allow container moves", str(err.exception))
        self.assertNotIn("machines-add-lxc", str(err.exception))

    def test_export_says_to_rerun_setup_when_the_project_blocks_backups(self):
        def fake_run(cmd, args, input=None, timeout=120, binary=False):
            raise lxc_helper.HelperError('Error: Fetch instance backup file: Project "user-1000" doesn\'t allow for backup creation')

        with tempfile.TemporaryDirectory() as tmp:
            with patch.dict(os.environ, {"XDG_DATA_HOME": tmp}, clear=False):
                with self.assertRaises(lxc_helper.HelperError) as err:
                    lxc_helper.create_backup(run=fake_run, body={"name": "web", "file": "web--20261126T180000Z.tar.gz"})
        self.assertIn("has to allow container moves", str(err.exception))

    def test_backups_live_under_the_connector_data_dir(self):
        calls = []

        def fake_run(cmd, args, input=None, timeout=120, binary=False):
            calls.append(args)
            if args[0] == "export":
                with open(args[2], "wb") as fh:
                    fh.write(b"tar")
            return ""

        with tempfile.TemporaryDirectory() as tmp:
            with patch.dict(os.environ, {"XDG_DATA_HOME": tmp}, clear=False):
                with patch.object(lxc_helper, "incus_path", return_value="/usr/bin/incus"):
                    made = json.loads(lxc_helper.create_backup(run=fake_run, body={"name": "web", "file": "web--20261126T180000Z.tar.gz"}))
                    self.assertEqual(made["file"], "web--20261126T180000Z.tar.gz")
                    dest = os.path.join(tmp, "omarchy-connector", "container-backups", made["file"])
                    self.assertTrue(os.path.isfile(dest))
                    self.assertEqual(calls[0][:2], ["export", "web"])
                    self.assertEqual(calls[0][2], dest)
                    self.assertIn("--instance-only", calls[0])
                    rows = json.loads(lxc_helper.list_backups(body={"name": "web"}))
                    self.assertEqual(rows[0]["createdAt"], "2026-11-26T18:00:00Z")
                    self.assertEqual(rows[0]["size"], 3)
                    self.assertEqual(rows[0]["mtimeMs"], os.stat(dest).st_mtime_ns // 1_000_000)
                    lxc_helper.restore_backup(run=fake_run, body={"file": made["file"], "as": "web-old"})
                    self.assertTrue(any(call[:3] == ["import", dest, "web-old"] for call in calls))
                    with self.assertRaises(lxc_helper.HelperError):
                        lxc_helper.delete_backup(body={"file": "../../etc/passwd"})
                    lxc_helper.delete_backup(body={"file": made["file"]})
                    self.assertFalse(os.path.isfile(dest))

    def test_rename_backup_moves_the_file_and_refuses_a_path_outside(self):
        with tempfile.TemporaryDirectory() as tmp:
            with patch.dict(os.environ, {"XDG_DATA_HOME": tmp}, clear=False):
                folder = os.path.join(tmp, "omarchy-connector", "container-backups")
                os.makedirs(folder)
                src = os.path.join(folder, "web--20261220T120000Z.tar.gz")
                with open(src, "wb") as fh:
                    fh.write(b"tar")
                out = json.loads(lxc_helper.rename_backup(body={"file": "web--20261220T120000Z.tar.gz", "as": "shop--20261220T120000Z.tar.gz"}))
                self.assertEqual(out["file"], "shop--20261220T120000Z.tar.gz")
                self.assertFalse(os.path.isfile(src))
                self.assertTrue(os.path.isfile(os.path.join(folder, "shop--20261220T120000Z.tar.gz")))
                with self.assertRaises(lxc_helper.HelperError):
                    lxc_helper.rename_backup(body={"file": "../../etc/passwd", "as": "shop--20261220T120000Z.tar.gz"})
                with self.assertRaises(lxc_helper.HelperError):
                    lxc_helper.rename_backup(body={"file": "shop--20261220T120000Z.tar.gz", "as": "../../tmp/escape.tar.gz"})

    def test_rename_backup_refuses_to_overwrite_an_existing_copy(self):
        with tempfile.TemporaryDirectory() as tmp:
            with patch.dict(os.environ, {"XDG_DATA_HOME": tmp}, clear=False):
                folder = os.path.join(tmp, "omarchy-connector", "container-backups")
                os.makedirs(folder)
                src = os.path.join(folder, "web--20261220T120000Z.tar.gz")
                dest = os.path.join(folder, "shop--20261220T120000Z.tar.gz")
                with open(src, "wb") as fh:
                    fh.write(b"old")
                with open(dest, "wb") as fh:
                    fh.write(b"keep")
                with self.assertRaises(lxc_helper.HelperError):
                    lxc_helper.rename_backup(body={"file": "web--20261220T120000Z.tar.gz", "as": "shop--20261220T120000Z.tar.gz"})
                self.assertTrue(os.path.isfile(src))
                with open(dest, "rb") as fh:
                    self.assertEqual(fh.read(), b"keep")

    def test_copy_and_templates_use_local_incus_only(self):
        calls = []

        def fake_run(cmd, args, input=None, timeout=120, binary=False):
            calls.append(list(args))
            if args[:3] == ["image", "list", "--format"]:
                return json.dumps(
                    [
                        {
                            "type": "container",
                            "aliases": [{"name": "modc/base"}],
                            "properties": {"os": "Debian", "release": "12", "user.modc.from": "web"},
                            "size": 4,
                            "created_at": "2026-01-01T00:00:00Z",
                        }
                    ]
                )
            if args[:2] == ["project", "get"] and args[3] in ("restricted.backups", "restricted.snapshots", "restricted.devices.proxy"):
                return "allow\n"
            return ""

        with patch.object(lxc_helper, "incus_path", return_value="/usr/bin/incus"):
            lxc_helper.copy_instance(run=fake_run, body={"name": "web", "as": "web-2"})
            self.assertEqual(calls[0], ["copy", "web", "web-2", "--instance-only"])
            rows = json.loads(lxc_helper.list_templates(run=fake_run, body={}))
            self.assertEqual(rows[0]["alias"], "modc/base")
            self.assertEqual(rows[0]["name"], "base")
            lxc_helper.publish_template(run=fake_run, body={"name": "web", "template": "saved"})
            publish = next(a for a in calls if a[0] == "publish")
            self.assertTrue(publish[1].startswith("web/modc-template-"))
            self.assertEqual(publish[2:4], ["--alias", "modc/saved"])
            self.assertIn("user.modc.from=web", publish)
            self.assertTrue(any(a[:3] == ["snapshot", "delete", "web"] for a in calls))
            lxc_helper.delete_template(run=fake_run, body={"template": "saved"})
            self.assertEqual(calls[-1], ["image", "delete", "modc/saved"])
            with self.assertRaises(lxc_helper.HelperError):
                lxc_helper.copy_instance(run=fake_run, body={"name": "web", "as": "web-2", "command": "rm -rf /"})

    def test_publish_template_allows_snapshots_first(self):
        order = []

        def fake_allow(run=None):
            order.append("allow")
            return json.dumps({"ok": True})

        def fake_run(cmd, args, input=None, timeout=120, binary=False):
            if args[:2] == ["snapshot", "create"]:
                order.append("snapshot create")
            if args[:1] == ["publish"]:
                order.append("publish")
            return ""

        with patch.object(lxc_helper, "incus_path", return_value="/usr/bin/incus"):
            with patch.object(lxc_helper, "allow_backups", side_effect=fake_allow):
                lxc_helper.publish_template(run=fake_run, body={"name": "web", "template": "saved"})
        self.assertIn("allow", order)
        self.assertLess(order.index("allow"), order.index("snapshot create"))


class LxcBackupScrub(unittest.TestCase):
    def test_import_drops_forbidden_volatile_keys_and_the_source_disk(self):
        yaml = """config:
  volatile.base_image: abc
  volatile.cloud-init.instance-id: 3695
  volatile.eth0.hwaddr: 10:66:6a:54:15:69
  volatile.idmap.current: '[{"Isuid":true}]'
  volatile.last_state.power: STOPPED
devices:
  modc-nixos-config:
    path: /modc/nixos-config
    source: /home/joseph/.local/share/omarchy-server/omarchyd/nixos-configs/nixos-1
    type: disk
  root:
    path: /
    pool: default
    type: disk
"""
        scrubbed, had_share = lxc_helper.scrub_backup_yaml(yaml)
        self.assertTrue(had_share)
        self.assertIn("volatile.base_image: abc", scrubbed)
        self.assertIn("volatile.eth0.hwaddr: 10:66:6a:54:15:69", scrubbed)
        self.assertIn("volatile.last_state.power: STOPPED", scrubbed)
        self.assertNotIn("cloud-init", scrubbed)
        self.assertNotIn("idmap", scrubbed)
        self.assertNotIn("modc-nixos-config", scrubbed)
        self.assertNotIn("/home/joseph", scrubbed)
        self.assertIn("root:", scrubbed)
        self.assertIn("pool: default", scrubbed)
        rewritten, still = lxc_helper.scrub_backup_yaml(yaml, "/home/jules/.local/share/omarchy-connector/nixos-configs/nixos-1")
        self.assertTrue(still)
        self.assertNotIn("idmap", rewritten)
        self.assertNotIn("/home/joseph", rewritten)
        self.assertIn('source: "/home/jules/.local/share/omarchy-connector/nixos-configs/nixos-1"', rewritten)
        self.assertIn("modc-nixos-config:", rewritten)

    def test_restore_scrubs_before_import_and_remounts_nixos_config(self):
        import io
        import tarfile

        calls = []
        working = {}

        def fake_run(cmd, args, input=None, timeout=120, binary=False):
            calls.append(list(args))
            folder = working.get("folder")
            if folder and args[:2] == ["image", "import"]:
                for name in os.listdir(folder):
                    if name.startswith(".restore-") and name.endswith(".tar.gz"):
                        with tarfile.open(os.path.join(folder, name), "r:gz") as tar:
                            working["text"] = tar.extractfile("backup/index.yaml").read().decode()
                            working["host"] = tar.extractfile("backup/container/rootfs/etc/hostname").read()
            return ""

        payload = b"""container:
  architecture: x86_64
  config:
    limits.memory: 1024MiB
    security.nesting: "true"
    user.modc.nixos: "true"
    volatile.idmap.current: '[]'
    volatile.base_image: abc
    volatile.cloud-init.instance-id: abc
  devices:
    modc-nixos-config:
      source: /home/old/nixos-1
      path: /modc/nixos-config
      type: disk
    root:
      path: /
      size: 8GiB
      type: disk
"""
        buf = io.BytesIO()
        with tarfile.open(fileobj=buf, mode="w:gz") as tar:
            info = tarfile.TarInfo("backup/index.yaml")
            info.size = len(payload)
            tar.addfile(info, io.BytesIO(payload))
            info = tarfile.TarInfo("backup/container/backup.yaml")
            info.size = len(payload)
            tar.addfile(info, io.BytesIO(payload))
            info = tarfile.TarInfo("backup/container/rootfs/etc/hostname")
            raw = b"nixos-1\n"
            info.size = len(raw)
            tar.addfile(info, io.BytesIO(raw))
        file = "web--20260101T000000Z.tar.gz"
        with tempfile.TemporaryDirectory() as home:
            with patch.dict(os.environ, {"XDG_DATA_HOME": home}):
                folder = os.path.join(home, "omarchy-connector", "container-backups")
                os.makedirs(folder)
                working["folder"] = folder
                dest = os.path.join(folder, file)
                with open(dest, "wb") as fh:
                    fh.write(buf.getvalue())
                with patch.object(lxc_helper, "incus_path", return_value="/usr/bin/incus"):
                    lxc_helper.restore_backup(run=fake_run, body={"file": file, "as": "web", "nixosShare": True})
                with open(dest, "rb") as fh:
                    self.assertEqual(fh.read(), buf.getvalue())
                text = working.get("text") or ""
                self.assertNotIn("idmap", text)
                self.assertIn("volatile.base_image: abc", text)
                self.assertNotIn("modc-nixos-config", text)
                self.assertEqual(working.get("host"), b"nixos-1\n")
                self.assertFalse(any(name.startswith(".restore-") for name in os.listdir(folder)))
                self.assertEqual(calls[0][:2], ["image", "import"])
                self.assertTrue(calls[0][2].startswith(folder))
                self.assertTrue(calls[0][2].endswith(".tar.gz"))
                alias = calls[0][4]
                self.assertTrue(alias.startswith("modc-move-"))
                init = calls[1]
                self.assertEqual(init[:3], ["init", alias, "web"])
                self.assertIn("--config", init)
                self.assertIn("limits.memory=1024MiB", init)
                self.assertIn("security.nesting=true", init)
                self.assertIn("user.modc.nixos=true", init)
                self.assertNotIn("volatile.cloud-init.instance-id=abc", init)
                self.assertIn("root,size=8GiB", init)
                self.assertEqual(calls[2][:3], ["image", "delete", alias])
                self.assertFalse(any(name.startswith(".modc-image-") for name in os.listdir(folder)))
                mount = next(a for a in calls if "modc-nixos-config" in a)
                self.assertEqual(mount[:6], ["config", "device", "add", "web", "modc-nixos-config", "disk"])
                self.assertTrue(mount[6].startswith("source=" + os.path.join(home, "omarchy-connector", "nixos-configs", "web")))

    def test_plan_builds_an_image_the_restricted_project_can_init(self):
        import io
        import tarfile

        payload = b"""container:
  architecture: arm64
  config:
    limits.cpu: "1"
    volatile.cloud-init.instance-id: abc
    image.description: NixOS Vicuna
  devices:
    root:
      size: 8GiB
      type: disk
expanded_config:
  volatile.idmap.current: '[]'
pool:
  config:
    source: /var/lib/incus/storage-pools/default
"""
        buf = io.BytesIO()
        with tarfile.open(fileobj=buf, mode="w:gz") as tar:
            info = tarfile.TarInfo("backup/container/backup.yaml")
            info.size = len(payload)
            tar.addfile(info, io.BytesIO(payload))
            info = tarfile.TarInfo("backup/container/rootfs/etc/hostname")
            raw = b"nixos-1\n"
            info.size = len(raw)
            tar.addfile(info, io.BytesIO(raw))
            info = tarfile.TarInfo("backup/container/rootfs/etc/../secret")
            info.size = 1
            tar.addfile(info, io.BytesIO(b"x"))
        with tempfile.TemporaryDirectory() as folder:
            dest = os.path.join(folder, "web--20260101T000000Z.tar.gz")
            with open(dest, "wb") as fh:
                fh.write(buf.getvalue())
            plan = lxc_helper.plan_instance_import(dest)
            try:
                self.assertTrue(plan["alias"].startswith("modc-move-"))
                self.assertEqual(plan["disk"], "8GiB")
                self.assertIn("limits.cpu=1", plan["configs"])
                self.assertIn("image.description=NixOS Vicuna", plan["configs"])
                self.assertFalse(any(item.startswith("volatile.") for item in plan["configs"]))
                self.assertNotIn("source=/var/lib/incus/storage-pools/default", plan["configs"])
                with tarfile.open(plan["image"], "r:gz") as tar:
                    meta = tar.extractfile("metadata.yaml").read().decode()
                    self.assertIn("architecture: aarch64", meta)
                    self.assertNotIn("volatile", meta)
                    self.assertEqual(tar.extractfile("rootfs/etc/hostname").read(), b"nixos-1\n")
                    names = tar.getnames()
                    self.assertIn("rootfs/etc/hostname", names)
                    self.assertTrue(all(".." not in name.split("/") for name in names))
            finally:
                if os.path.isfile(plan["image"]):
                    os.remove(plan["image"])


class LxcBackupTransfer(unittest.TestCase):
    def test_backup_chunk_round_trip(self):
        file = "web--20260101T000000Z.tar.gz"
        with tempfile.TemporaryDirectory() as home:
            with patch.dict(os.environ, {"XDG_DATA_HOME": home}):
                folder = os.path.join(home, "omarchy-connector", "container-backups")
                os.makedirs(folder)
                with open(os.path.join(folder, file), "wb") as fh:
                    fh.write(b"abcdef")
                listed = json.loads(lxc_helper.backup_stat(body={"file": file}))
                self.assertEqual(listed["size"], 6)
                self.assertEqual(listed["mtimeMs"], os.stat(os.path.join(folder, file)).st_mtime_ns // 1_000_000)
                chunk = json.loads(lxc_helper.backup_chunk(body={"file": file, "offset": 0, "length": 4}))
                self.assertEqual(base64.b64decode(chunk["data"]), b"abcd")
        with tempfile.TemporaryDirectory() as home:
            with patch.dict(os.environ, {"XDG_DATA_HOME": home}):
                lxc_helper.backup_put(body={"file": file, "offset": 0, "data": base64.b64encode(b"abcd").decode("ascii")})
                with open(os.path.join(home, "omarchy-connector", "container-backups", file), "rb") as fh:
                    self.assertEqual(fh.read(), b"abcd")


class LxcMigrateProbe(unittest.TestCase):
    def test_migrate_probe_allows_a_paused_copy(self):
        report = json.loads(lxc_helper.migrate_probe())
        self.assertIs(report["ok"], True)


class LxcDiskAdd(unittest.TestCase):
    def test_add_disk_mounts_the_confirmed_folder(self):
        calls = []

        def fake_run(cmd, args, input=None, timeout=120):
            calls.append(list(args))
            return ""

        with patch.object(lxc_helper, "incus_path", return_value="/usr/bin/incus"):
            out = json.loads(lxc_helper.add_disk(run=fake_run, body={"name": "web", "device": "media", "source": "/mnt/new/movies", "path": "/media"}))
        self.assertEqual(out, {"ok": True})
        self.assertEqual(calls, [["config", "device", "add", "web", "media", "disk", "source=/mnt/new/movies", "path=/media"]])

    def test_add_disk_refuses_a_system_path(self):
        def fake_run(cmd, args, input=None, timeout=120):
            raise AssertionError(args)

        with patch.object(lxc_helper, "incus_path", return_value="/usr/bin/incus"):
            with self.assertRaises(lxc_helper.HelperError):
                lxc_helper.add_disk(run=fake_run, body={"name": "web", "device": "media", "source": "/etc/passwd", "path": "/media"})

    def test_failed_hash_write_removes_the_archive_and_sidecar(self):
        def fake_run(cmd, args, input=None, timeout=120, binary=False):
            if args[0] == "export":
                with open(args[2], "wb") as fh:
                    fh.write(b"tar")
            return ""

        with tempfile.TemporaryDirectory() as tmp:
            with patch.dict(os.environ, {"XDG_DATA_HOME": tmp}, clear=False):
                with patch.object(lxc_helper, "incus_path", return_value="/usr/bin/incus"):
                    with patch.object(lxc_helper, "write_backup_hash", side_effect=OSError("disk full")):
                        with self.assertRaises(OSError):
                            lxc_helper.create_backup(run=fake_run, body={"name": "web", "file": "web--20261126T180000Z.tar.gz"})
                    dest = os.path.join(tmp, "omarchy-connector", "container-backups", "web--20261126T180000Z.tar.gz")
                    self.assertFalse(os.path.isfile(dest))
                    self.assertFalse(os.path.isfile(dest + ".sha256"))


class LxcLanIdentity(unittest.TestCase):
    def _lan_run(self, calls, wireless=False, records=None, fail_nic=False):
        records = records if records is not None else {}

        def fake_run(cmd, args, input=None, timeout=120, binary=False):
            calls.append((cmd, list(args)))
            if cmd in ("sudo", "/usr/bin/sudo"):
                return "ok\n"
            if cmd == "ls" and args and str(args[-1]).endswith("/wireless"):
                if wireless:
                    return "phy80211\n"
                raise lxc_helper.HelperError("No such file")
            if cmd == "ip":
                iface = "wlan0" if wireless else "enp5s0"
                if args[:3] == ["-o", "route", "show"] or (args and args[0] == "-o"):
                    return "default via 192.168.1.1 dev %s\n" % iface
                if args and args[0] == "-j":
                    dev = args[args.index("dev") + 1] if "dev" in args else iface
                    return json.dumps([{"ifname": dev, "link_type": "ether", "ifindex": 2}])
                if args and args[0] == "-d":
                    return "%s: <BROADCAST,MULTICAST,UP> mtu 1500%s\n" % (iface, " wifi" if wireless else "")
                if args[:2] == ["link", "show"]:
                    dev = args[args.index("dev") + 1] if "dev" in args else args[-1]
                    if str(dev).startswith("mc-"):
                        raise lxc_helper.HelperError('Device "%s" does not exist.' % dev)
                    return "2: %s: <BROADCAST,MULTICAST,UP>\n" % dev
                return ""
            if cmd == "iw":
                if wireless:
                    return "Interface wlan0\n\ttype managed\n"
                raise lxc_helper.HelperError("not wireless")
            if args and args[0] == "list":
                rows = list(records.values()) if records else []
                if len(args) > 1 and args[1] not in ("--format",) and args[1] in records:
                    rows = [records[args[1]]]
                return json.dumps(rows)
            if args and args[0] == "launch":
                name = args[2]
                records[name] = {"name": name, "type": "container", "status": "Running", "config": {"image.os": "Debian"}, "devices": {}}
                return ""
            if args and args[0] == "copy":
                src = records.get(args[1], {"name": args[1], "type": "container", "config": {}, "devices": {}})
                records[args[2]] = dict(src, name=args[2], config=dict(src.get("config") or {}), devices=dict(src.get("devices") or {}))
                return ""
            if args and args[0] == "config" and args[1] == "set":
                row = records.setdefault(args[2], {"name": args[2], "type": "container", "config": {}, "devices": {}})
                for kv in args[3:]:
                    key, _, value = kv.partition("=")
                    row.setdefault("config", {})[key] = value
                return ""
            if args and args[0] == "config" and args[1] == "device":
                if fail_nic:
                    raise lxc_helper.HelperError("Failed to attach managed network")
                row = records.setdefault(args[3], {"name": args[3], "type": "container", "config": {}, "devices": {}})
                pairs = args[6:] if args[2] == "add" else args[5:]
                row.setdefault("devices", {})[args[4]] = dict(part.split("=", 1) for part in pairs if "=" in str(part))
                return ""
            if args and args[0] == "delete":
                records.pop(args[1], None)
                return ""
            return ""

        return fake_run

    def test_launch_without_lan_identity_keeps_the_private_bridge(self):
        calls = []
        records = {}
        with patch.object(lxc_helper, "incus_path", return_value="/usr/bin/incus"):
            out = json.loads(lxc_helper.launch_containers(run=self._lan_run(calls, records=records), body={"name": "web", "source": "images:debian/12", "configs": [], "diskGiB": 8}))
        self.assertEqual(out["name"], "web")
        launch = next(row[1] for row in calls if row[1] and row[1][0] == "launch")
        self.assertFalse(any("nictype=physical" in str(part) or "macvlan" in str(part) for part in launch))
        self.assertFalse(any(row[0] == "sudo" for row in calls))

    def test_launch_with_lan_identity_does_not_ask_incus_for_a_physical_nic(self):
        calls = []
        records = {}
        with patch.object(lxc_helper, "incus_path", return_value="/usr/bin/incus"):
            lxc_helper.launch_containers(
                run=self._lan_run(calls, records=records),
                body={"name": "web", "source": "images:debian/12", "configs": [], "diskGiB": 8, "lanIdentity": True},
            )
        launch = next(row[1] for row in calls if row[1] and row[1][0] == "launch")
        self.assertFalse(any("nictype=physical" in str(part) for part in launch))
        self.assertFalse(any("nictype=physical" in str(part) for row in calls for part in (row[1] or [])))
        self.assertTrue(any(row[0] == "sudo" and "lan-incus-macvlan-add" in row[1] and "mc-web" in row[1] for row in calls))
        self.assertTrue(any("network=mc-web" in str(part) for part in launch))
        self.assertFalse(any(row[0] == "sudo" and "lan-macvlan-add" in row[1] for row in calls))

    def test_launch_with_lan_identity_asks_the_helper_to_add_mc_web(self):
        calls = []
        records = {}
        with patch.object(lxc_helper, "incus_path", return_value="/usr/bin/incus"):
            lxc_helper.launch_containers(
                run=self._lan_run(calls, records=records),
                body={"name": "web", "source": "images:debian/12", "configs": [], "diskGiB": 8, "lanIdentity": True},
            )
        self.assertTrue(any(row[0] == "sudo" and "lan-incus-macvlan-add" in row[1] and "mc-web" in row[1] for row in calls))
        launch = next(row[1] for row in calls if row[1] and row[1][0] == "launch")
        self.assertTrue(any("network=mc-web" in str(part) for part in launch))
        self.assertEqual(records["web"]["config"].get("user.modc.lanIdentity"), "true")
        self.assertEqual(records["web"]["config"].get("user.modc.lanMacvlan"), "mc-web")

    def test_launch_with_lan_identity_on_wifi_is_refused(self):
        calls = []
        with patch.object(lxc_helper, "incus_path", return_value="/usr/bin/incus"):
            with self.assertRaises(lxc_helper.HelperError) as err:
                lxc_helper.launch_containers(
                    run=self._lan_run(calls, wireless=True),
                    body={"name": "web", "source": "images:debian/12", "configs": [], "diskGiB": 8, "lanIdentity": True},
                )
        self.assertIn("A wired connection is needed.", str(err.exception))

    def test_boot_protect_masks_avahi_on_a_running_switch_off_container(self):
        # Named like this computer, so it could take its .local name.
        self.enterContext(patch.object(lxc_helper.socket, "gethostname", return_value="web"))
        calls = []
        records = {"web": {"name": "web", "type": "container", "status": "Running", "config": {"image.os": "Debian", "boot.autostart": "true"}}}
        with patch.object(lxc_helper, "incus_path", return_value="/usr/bin/incus"):
            lxc_helper.boot_protect(run=self._lan_run(calls, records=records))
        self.assertTrue(any(row[1][:3] == ["exec", "web", "--"] and "mask" in row[1] and "avahi-daemon.service" in row[1] for row in calls))

    def test_start_of_an_existing_container_execs_the_avahi_mask(self):
        # Named like this computer, so it could take its .local name.
        self.enterContext(patch.object(lxc_helper.socket, "gethostname", return_value="web"))
        calls = []
        records = {"web": {"name": "web", "type": "container", "status": "Stopped", "config": {"image.os": "Debian"}}}
        with patch.object(lxc_helper, "incus_path", return_value="/usr/bin/incus"):
            lxc_helper.power_verb(self._lan_run(calls, records=records), "start", "web")
        self.assertTrue(any(row[1][:3] == ["exec", "web", "--"] and "mask" in row[1] and "avahi-daemon.service" in row[1] for row in calls))

    def test_start_of_an_alpine_container_uses_openrc(self):
        # Named like this computer, so it could take its .local name.
        self.enterContext(patch.object(lxc_helper.socket, "gethostname", return_value="alp"))
        calls = []
        records = {"alp": {"name": "alp", "type": "container", "status": "Stopped", "config": {"image.os": "Alpine"}}}
        with patch.object(lxc_helper, "incus_path", return_value="/usr/bin/incus"):
            lxc_helper.power_verb(self._lan_run(calls, records=records), "start", "alp")
        self.assertTrue(any("rc-service" in row[1] and "avahi-daemon" in row[1] for row in calls))
        self.assertFalse(any("mask" in row[1] and "avahi-daemon.service" in row[1] for row in calls))

    def test_an_ordinary_container_has_its_mdns_turned_off(self):
        self.enterContext(patch.object(lxc_helper.socket, "gethostname", return_value="desk"))
        calls = []
        records = {"web": {"name": "web", "type": "container", "status": "Running", "config": {"image.os": "Debian", "boot.autostart": "true"}}}
        with patch.object(lxc_helper, "incus_path", return_value="/usr/bin/incus"):
            lxc_helper.boot_protect(run=self._lan_run(calls, records=records))
            self.assertTrue(any(row[1][:3] == ["exec", "web", "--"] and "mask" in row[1] and "avahi-daemon.service" in row[1] for row in calls), "boot must mask Avahi even when the name is free")
            calls.clear()
            records["web"]["status"] = "Stopped"
            lxc_helper.power_verb(self._lan_run(calls, records=records), "start", "web")
        self.assertTrue(any(row[1][:3] == ["exec", "web", "--"] and "mask" in row[1] and "avahi-daemon.service" in row[1] for row in calls), "start must mask Avahi even when the name is free")

    def test_delete_of_a_lan_identity_container_removes_the_macvlan(self):
        calls = []
        records = {"web": {"name": "web", "type": "container", "status": "Stopped", "config": {"user.modc.lanIdentity": "true", "user.modc.lanMacvlan": "mc-web"}}}
        with patch.object(lxc_helper, "incus_path", return_value="/usr/bin/incus"):
            lxc_helper.delete_container(run=self._lan_run(calls, records=records), name="web")
        self.assertTrue(any(row[0] == "sudo" and "lan-incus-macvlan-del" in row[1] and "mc-web" in row[1] for row in calls))

    def test_copy_of_a_lan_identity_container_gets_its_own_macvlan(self):
        calls = []
        records = {"web": {"name": "web", "type": "container", "status": "Running", "config": {"user.modc.lanIdentity": "true", "user.modc.lanMacvlan": "mc-web", "image.os": "Debian"}, "devices": {"eth0": {"network": "mc-web"}}}}
        with patch.object(lxc_helper, "incus_path", return_value="/usr/bin/incus"):
            lxc_helper.copy_instance(run=self._lan_run(calls, records=records), body={"name": "web", "as": "web-2"})
        self.assertTrue(any(row[0] == "sudo" and "lan-incus-macvlan-add" in row[1] and "mc-web-2" in row[1] for row in calls))
        self.assertEqual(records["web-2"]["config"].get("user.modc.lanMacvlan"), "mc-web-2")
        self.assertEqual(records["web-2"]["devices"]["eth0"].get("network"), "mc-web-2")
        self.assertNotIn("nictype", records["web-2"]["devices"]["eth0"])

    def test_copy_of_a_lan_identity_container_fails_when_the_managed_network_cannot_be_attached(self):
        calls = []
        records = {"web": {"name": "web", "type": "container", "status": "Running", "config": {"user.modc.lanIdentity": "true", "user.modc.lanMacvlan": "mc-web", "image.os": "Debian"}, "devices": {"eth0": {"network": "mc-web"}}}}
        with patch.object(lxc_helper, "incus_path", return_value="/usr/bin/incus"):
            with self.assertRaises(lxc_helper.HelperError):
                lxc_helper.copy_instance(run=self._lan_run(calls, records=records, fail_nic=True), body={"name": "web", "as": "web-2"})
        self.assertNotIn("web-2", records)

    def test_restore_of_a_lan_identity_container_gets_its_own_macvlan(self):
        calls = []
        records = {}

        def fake_run(cmd, args, input=None, timeout=120, binary=False):
            if args and args[0] == "import":
                records[args[2]] = {"name": args[2], "type": "container", "status": "Stopped", "config": {"user.modc.lanIdentity": "true", "user.modc.lanMacvlan": "mc-web", "image.os": "Debian"}, "devices": {}}
                calls.append((cmd, list(args)))
                return ""
            return self._lan_run(calls, records=records)(cmd, args, input=input, timeout=timeout, binary=binary)

        with tempfile.TemporaryDirectory() as tmp:
            with patch.dict(os.environ, {"XDG_DATA_HOME": tmp}, clear=False):
                folder = os.path.join(tmp, "omarchy-connector", "container-backups")
                os.makedirs(folder)
                dest = os.path.join(folder, "web--20261126T180000Z.tar.gz")
                with open(dest, "wb") as fh:
                    fh.write(b"tar")
                with patch.object(lxc_helper, "incus_path", return_value="/usr/bin/incus"):
                    lxc_helper.restore_backup(run=fake_run, body={"file": "web--20261126T180000Z.tar.gz", "as": "web-old"})
        self.assertTrue(any(row[0] == "sudo" and "lan-incus-macvlan-add" in row[1] and macvlan_ok(row[1], "web-old") for row in calls))
        self.assertEqual(records["web-old"]["config"].get("user.modc.lanMacvlan"), lxc_helper.macvlan_name("web-old"))
        self.assertEqual(records["web-old"]["devices"]["eth0"].get("network"), lxc_helper.macvlan_name("web-old"))
        self.assertNotIn("nictype", records["web-old"]["devices"]["eth0"])

    def test_restore_of_a_lan_identity_container_fails_when_the_managed_network_cannot_be_attached(self):
        calls = []
        records = {}

        def fake_run(cmd, args, input=None, timeout=120, binary=False):
            if args and args[0] == "import":
                records[args[2]] = {"name": args[2], "type": "container", "status": "Stopped", "config": {"user.modc.lanIdentity": "true", "user.modc.lanMacvlan": "mc-web", "image.os": "Debian"}, "devices": {}}
                calls.append((cmd, list(args)))
                return ""
            return self._lan_run(calls, records=records, fail_nic=True)(cmd, args, input=input, timeout=timeout, binary=binary)

        with tempfile.TemporaryDirectory() as tmp:
            with patch.dict(os.environ, {"XDG_DATA_HOME": tmp}, clear=False):
                folder = os.path.join(tmp, "omarchy-connector", "container-backups")
                os.makedirs(folder)
                dest = os.path.join(folder, "web--20261126T180000Z.tar.gz")
                with open(dest, "wb") as fh:
                    fh.write(b"tar")
                with patch.object(lxc_helper, "incus_path", return_value="/usr/bin/incus"):
                    with self.assertRaises(lxc_helper.HelperError):
                        lxc_helper.restore_backup(run=fake_run, body={"file": "web--20261126T180000Z.tar.gz", "as": "web-old"})
        self.assertNotIn("web-old", records)

    def test_restore_of_a_lan_identity_container_refuses_the_server_hostname(self):
        host = lxc_helper.sanitize_hostname(socket.gethostname().split(".")[0])
        if not host or not lxc_helper.NAME.match(host):
            self.skipTest("server hostname is not a valid container name")
        calls = []
        records = {}

        def fake_run(cmd, args, input=None, timeout=120, binary=False):
            if args and args[0] == "import":
                records[args[2]] = {"name": args[2], "type": "container", "status": "Stopped", "config": {"user.modc.lanIdentity": "true", "user.modc.lanMacvlan": "mc-web", "image.os": "Debian"}, "devices": {"eth0": {"nictype": "physical", "parent": "mc-web"}}}
                calls.append((cmd, list(args)))
                return ""
            return self._lan_run(calls, records=records)(cmd, args, input=input, timeout=timeout, binary=binary)

        with tempfile.TemporaryDirectory() as tmp:
            with patch.dict(os.environ, {"XDG_DATA_HOME": tmp}, clear=False):
                folder = os.path.join(tmp, "omarchy-connector", "container-backups")
                os.makedirs(folder)
                dest = os.path.join(folder, "web--20261126T180000Z.tar.gz")
                with open(dest, "wb") as fh:
                    fh.write(b"tar")
                with patch.object(lxc_helper, "incus_path", return_value="/usr/bin/incus"):
                    with self.assertRaises(lxc_helper.HelperError) as err:
                        lxc_helper.restore_backup(run=fake_run, body={"file": "web--20261126T180000Z.tar.gz", "as": host})
        self.assertIn("A guest cannot use this server’s name.", str(err.exception))
        self.assertFalse(any(row[0] == "sudo" and "lan-incus-macvlan-add" in row[1] for row in calls))

    def test_lan_helper_uses_systemd_run_when_no_new_privs_is_set(self):
        argv = lxc_helper.helper_exec_argv(
            "sudo",
            ["-n", lxc_helper.LAN_HELPER, "lan-incus-macvlan-add", "enp5s0", "mc-web"],
            no_new_privs=True,
            systemd_run="/usr/bin/systemd-run",
        )
        self.assertEqual(argv[0], "/usr/bin/systemd-run")
        self.assertIn("--user", argv)
        self.assertIn("--pipe", argv)
        self.assertIn("--wait", argv)
        self.assertIn("--collect", argv)
        self.assertNotIn("--pty", argv)
        self.assertIn("KillMode=process", argv)
        self.assertEqual(argv[argv.index("--") + 1:], ["sudo", "-n", lxc_helper.LAN_HELPER, "lan-incus-macvlan-add", "enp5s0", "mc-web"])
        plain = lxc_helper.helper_exec_argv(
            "sudo",
            ["-n", lxc_helper.LAN_HELPER, "lan-incus-macvlan-add", "enp5s0", "mc-web"],
            no_new_privs=False,
            systemd_run="/usr/bin/systemd-run",
        )
        self.assertEqual(plain, ["sudo", "-n", lxc_helper.LAN_HELPER, "lan-incus-macvlan-add", "enp5s0", "mc-web"])


def macvlan_ok(args, name):
    want = lxc_helper.macvlan_name(name)
    return want in args


if __name__ == "__main__":
    unittest.main()