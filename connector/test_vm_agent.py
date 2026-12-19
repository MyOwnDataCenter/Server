import json
import os
import unittest

from agent import ABILITY_NAMES, _vm_spawn, open_guest_vnc, supported_abilities, vm_call


class VmAgent(unittest.TestCase):
    def test_ability_and_dispatch(self):
        self.assertIn("vms", ABILITY_NAMES)
        win = supported_abilities({"vms": True, "terminal": True}, windows=True)
        self.assertFalse(win["vms"])
        mac = supported_abilities({"vms": True}, mac=True)
        self.assertFalse(mac["vms"])
        spawned = []

        def spawn(argv, stdin=None):
            spawned.append((argv, stdin))
            if argv[-3] == "fetch":
                return "PROGRESS 40\nPROGRESS 100\n", "/data/vm-images/debian-12"
            return "", "ok"

        progress = []
        with self.assertRaises(RuntimeError) as off:
            vm_call("vm-status", {}, allowed={"vms": False}, spawn=spawn, progress=progress.append)
        self.assertIn("doesn’t allow virtual machines", str(off.exception))
        self.assertEqual(spawned, [])
        out = vm_call("vm-fetch", {"imageId": "debian-12", "catalogUrl": "https://example.test/catalog.json"}, allowed={"vms": True}, spawn=spawn, progress=progress.append)
        self.assertEqual(out, "/data/vm-images/debian-12")
        self.assertEqual(progress, [0.4, 1.0])
        argv = spawned[-1][0]
        self.assertNotIn("sh", argv)
        self.assertNotIn("sudo", argv)
        self.assertEqual(argv[-3:], ["fetch", "debian-12", "https://example.test/catalog.json"])
        with self.assertRaises(RuntimeError):
            vm_call("vm-fetch", {"imageId": "debian-12", "catalogUrl": "https://evil.test/a b"}, allowed={"vms": True}, spawn=spawn)
        with self.assertRaises(RuntimeError):
            vm_call("vm-nope", {}, allowed={"vms": True}, spawn=spawn)

    def test_progress_is_reported_before_the_helper_exits(self):
        import sys
        import tempfile
        import textwrap

        d = tempfile.mkdtemp()
        gate = os.path.join(d, "go")
        script = os.path.join(d, "helper.py")
        with open(script, "w", encoding="utf-8") as fh:
            fh.write(textwrap.dedent(
                """
                import os, sys, time
                sys.stderr.write("PROGRESS 25\\n")
                sys.stderr.flush()
                for _ in range(50):
                    if os.path.exists(%r):
                        break
                    time.sleep(0.05)
                else:
                    sys.exit(2)
                sys.stderr.write("PROGRESS 100\\n")
                sys.stderr.flush()
                sys.stdout.write("done\\n")
                """
                % gate
            ))
        seen = []

        def progress(value):
            seen.append(value)
            if value >= 0.25:
                open(gate, "w", encoding="utf-8").close()

        err, out = _vm_spawn([sys.executable, script], progress=progress)
        self.assertEqual(seen[0], 0.25)
        self.assertIn(1.0, seen)
        self.assertNotIn("PROGRESS", err)
        self.assertEqual(out.strip(), "done")

    def test_a_bad_byte_does_not_stop_progress(self):
        import sys
        import tempfile

        d = tempfile.mkdtemp()
        gate = os.path.join(d, "go")
        script = os.path.join(d, "helper.py")
        with open(script, "w", encoding="utf-8") as fh:
            fh.write(
                "import os, sys, time\n"
                "sys.stderr.buffer.write(b'bad \\xff byte\\n')\n"
                "sys.stderr.buffer.flush()\n"
                "sys.stderr.buffer.write(b'PROGRESS 25\\n')\n"
                "sys.stderr.buffer.flush()\n"
                "gate = %r\n"
                "for _ in range(50):\n"
                "    if os.path.exists(gate):\n"
                "        break\n"
                "    time.sleep(0.05)\n"
                "else:\n"
                "    sys.exit(2)\n"
                "sys.stdout.buffer.write(b'done\\n')\n" % gate
            )
        seen = []

        def progress(value):
            seen.append(value)
            if value >= 0.25:
                open(gate, "w", encoding="utf-8").close()

        err, out = _vm_spawn([sys.executable, script], progress=progress)
        self.assertEqual(seen, [0.25])
        self.assertIn("bad", err)
        self.assertEqual(out.strip(), "done")

    def test_stream_reader_keeps_the_locale_encoding(self):
        import inspect

        src = inspect.getsource(_vm_spawn)
        self.assertNotIn('encoding="utf-8"', src)
        self.assertIn('errors="replace"', src)

    def test_guest_vnc_uses_the_helper_socket_not_the_desktop(self):
        import socket
        import tempfile
        d = tempfile.mkdtemp()
        guest = "abcd1234"
        sock_dir = os.path.join(d, "vms", guest)
        os.makedirs(sock_dir)
        path = os.path.join(sock_dir, "vnc.sock")
        srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        srv.bind(path)
        srv.listen(1)
        seen = []

        def run(argv, stdin=None):
            seen.append(argv)
            return "", path + "\n"

        class Conn:
            sent = []
            def send(self, msg):
                self.sent.append(msg)

        conn = Conn()
        # open_guest_vnc returns the connected client socket or raises
        client = open_guest_vnc(conn, 7, "abcd1234", d, run)
        self.assertTrue(any(a[-2:] == ["vnc-path", "abcd1234"] for a in seen))
        self.assertFalse(any("wayvnc" in " ".join(a) for a in seen))
        with self.assertRaises(RuntimeError):
            open_guest_vnc(conn, 8, "../abcd1234", d, run)
        client.close()
        srv.close()


if __name__ == "__main__":
    unittest.main()
