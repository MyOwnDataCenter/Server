import os
import tempfile
import unittest
from unittest import mock

import agent


class ScratchTests(unittest.TestCase):
    def test_scratch_chunks_stay_inside_the_chosen_folder(self):
        with tempfile.TemporaryDirectory() as folder:
            agent.scratch_write({"folder": folder, "name": "guest.qcow2", "offset": 0, "data": "ZGlzaw=="})
            row = agent.scratch_read({"folder": folder, "name": "guest.qcow2", "offset": 0, "length": 4})
            self.assertEqual(row["bytes"], 4)
            self.assertEqual(agent.scratch_stat({"folder": folder, "name": "guest.qcow2"})["size"], 4)
            with self.assertRaises(RuntimeError):
                agent.scratch_write({"folder": folder, "name": "../escape", "offset": 0, "data": "ZGlzaw=="})
            agent.scratch_delete({"folder": folder, "name": "guest.qcow2"})
            self.assertEqual(agent.scratch_stat({"folder": folder, "name": "guest.qcow2"})["size"], 0)
            self.assertFalse(os.path.exists(os.path.join(folder, "guest.qcow2")))

    def test_scratch_convert_allows_a_long_disk_copy(self):
        with tempfile.TemporaryDirectory() as folder:
            src = os.path.join(folder, "disk.src.qcow2")
            with open(src, "wb") as handle:
                handle.write(b"disk")
            seen = []

            def fake_run(cmd, check=False, timeout=None):
                seen.append(timeout)
                dest = cmd[-1]
                with open(dest, "wb") as out:
                    out.write(b"disk")

            with mock.patch("agent.subprocess.run", side_effect=fake_run):
                agent.scratch_convert({"folder": folder, "src": "disk.src.qcow2", "dest": "disk.qcow2"})
            self.assertTrue(seen)
            self.assertGreaterEqual(seen[0], 6 * 60 * 60)

    def test_scratch_rewrite_drops_the_old_tail(self):
        with tempfile.TemporaryDirectory() as folder:
            agent.scratch_write({"folder": folder, "name": "guest.qcow2", "offset": 0, "data": "bG9uZy10YWls"})
            agent.scratch_write({"folder": folder, "name": "guest.qcow2", "offset": 0, "data": "c2hvcnQ="})
            self.assertEqual(agent.scratch_stat({"folder": folder, "name": "guest.qcow2"})["size"], 5)
