import os
import tempfile
import unittest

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
