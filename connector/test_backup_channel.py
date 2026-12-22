"""The connector backup channel: jail paths, and a window sized by the server."""

import os
import tempfile
import time
import unittest

import agent


def wait_until(fn, seconds=2):
    end = time.time() + seconds
    last = None
    while time.time() < end:
        last = fn()
        if last:
            return last
        time.sleep(0.01)
    return last


class FakeWs:
    def __init__(self):
        self.binary = []

    def send_binary(self, data):
        self.binary.append(bytes(data))


class FakeConn:
    def __init__(self):
        self.messages = []
        self.ws = FakeWs()

    def send(self, msg):
        self.messages.append(msg)


class BackupChannelTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.data = os.path.join(self.tmp.name, "data")
        os.makedirs(os.path.join(self.data, "vms", "backups", "bak_1"))
        self.path = os.path.join(self.data, "vms", "backups", "bak_1", "disk.qcow2")

    def tearDown(self):
        self.tmp.cleanup()

    def test_refuses_a_name_that_leaves_the_backup_folder(self):
        with self.assertRaises(RuntimeError):
            agent.backup_channel_path({"store": "vm", "backupId": "bak_1", "name": "../disk.qcow2"}, self.data)
        with self.assertRaises(RuntimeError):
            agent.backup_channel_path({"store": "vm", "backupId": "../bak_1", "name": "disk.qcow2"}, self.data)
        with self.assertRaises(RuntimeError):
            agent.backup_channel_path({"store": "lxc", "name": "../web--20261126T180000Z.tar.gz"}, self.data)
        with self.assertRaises(RuntimeError):
            agent.backup_channel_path({"store": "computer", "source": "pc1", "path": "../config"}, self.data)

    def test_a_link_above_a_new_backup_folder_cannot_lead_outside(self):
        outside = tempfile.mkdtemp()
        data = os.path.join(self.tmp.name, "fresh")
        try:
            os.makedirs(os.path.join(data, "vms"))
            os.symlink(outside, os.path.join(data, "vms", "backups"))
            with self.assertRaises(RuntimeError):
                agent.backup_channel_path({"store": "vm", "backupId": "bak_new", "name": "disk.qcow2"}, data)
            os.symlink(outside, os.path.join(data, "computer-stores"))
            with self.assertRaises(RuntimeError):
                agent.backup_channel_path({"store": "computer", "source": "laptop", "path": "a/b.txt"}, data)
            self.assertEqual(os.listdir(outside), [])
        finally:
            import shutil
            shutil.rmtree(outside, ignore_errors=True)

    def test_a_data_folder_reached_through_a_link_still_takes_a_new_backup(self):
        holder = tempfile.mkdtemp()
        try:
            link = os.path.join(holder, "data")
            os.symlink(self.data, link)
            path = agent.backup_channel_path({"store": "vm", "backupId": "bak_new", "name": "disk.qcow2"}, link)
            self.assertEqual(path, os.path.join(link, "vms", "backups", "bak_new", "disk.qcow2"))
        finally:
            import shutil
            shutil.rmtree(holder, ignore_errors=True)

    def test_read_honors_the_window_the_server_sent(self):
        payload = os.urandom(300 * 1024)
        with open(self.path, "wb") as fh:
            fh.write(payload)
        conn = FakeConn()
        reader = agent.BackupRead(conn, 4, {"store": "vm", "backupId": "bak_1", "name": "disk.qcow2", "chunk": 64 * 1024, "window": 2}, data_dir=self.data)
        self.assertTrue(wait_until(lambda: len(conn.ws.binary) >= 2))
        time.sleep(0.2)
        self.assertEqual(len(conn.ws.binary), 2)
        for _ in range(8):
            if any(msg.get("op") == "closed" for msg in conn.messages):
                break
            reader.ack(1)
            time.sleep(0.02)
        self.assertTrue(wait_until(lambda: any(msg.get("op") == "closed" for msg in conn.messages)))
        body = b"".join(frame[4:] for frame in conn.ws.binary)
        self.assertEqual(body, payload)

    def test_a_committed_write_keeps_the_backup_file(self):
        payload = b'{"machine":{"layout":{}}}'
        conn = FakeConn()
        writer = agent.BackupWrite(conn, 7, {"store": "vm", "backupId": "bak_keep", "name": "machine.json"}, len(payload), data_dir=self.data)
        path = writer.path
        writer.write(payload)
        writer.commit()
        self.assertTrue(wait_until(lambda: any(msg.get("op") == "closed" and msg.get("code") == 1000 for msg in conn.messages)))
        self.assertTrue(os.path.isfile(path))
        with open(path, "rb") as fh:
            self.assertEqual(fh.read(), payload)

    def test_closing_before_commit_drops_the_partial_backup(self):
        conn = FakeConn()
        writer = agent.BackupWrite(conn, 8, {"store": "vm", "backupId": "bak_partial", "name": "machine.json"}, 12, data_dir=self.data)
        path = writer.path
        writer.write(b"partial")
        writer.close()
        self.assertFalse(os.path.exists(path))
