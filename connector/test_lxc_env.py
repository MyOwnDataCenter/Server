import os
import tempfile
import unittest
from unittest import mock

from agent import gpus, in_lxc, info, shares_host_kernel, supported_abilities, temperature


class LxcAbilities(unittest.TestCase):
    def test_lxc_strips_desktop_storage_vms(self):
        raw = {k: True for k in ("terminal", "desktop", "manage", "storage", "backup", "services", "files", "vms")}
        out = supported_abilities(raw, windows=False, mac=False, lxc=True)
        self.assertTrue(out["terminal"])
        self.assertTrue(out["files"])
        self.assertTrue(out["backup"])
        self.assertTrue(out["manage"])
        self.assertTrue(out["services"])
        self.assertFalse(out["desktop"])
        self.assertFalse(out["storage"])
        self.assertFalse(out["vms"])

    def test_in_lxc_reads_environ_sock_and_flag(self):
        with tempfile.TemporaryDirectory() as tmp:
            flag = os.path.join(tmp, "lxc")
            self.assertFalse(in_lxc(environ=b"", exists=lambda p: False, data_dir=tmp))
            self.assertTrue(in_lxc(environ=b"PATH=/bin\0container=lxc\0HOME=/\0", exists=lambda p: False, data_dir=tmp))
            self.assertTrue(in_lxc(environ=b"", exists=lambda p: p == "/dev/incus/sock", data_dir=tmp))
            open(flag, "w").close()
            self.assertTrue(in_lxc(environ=b"", exists=lambda p: False, data_dir=tmp))

    def test_a_guest_socket_alone_does_not_hide_sensors(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.assertFalse(shares_host_kernel(environ=b"", data_dir=tmp))
            self.assertTrue(shares_host_kernel(environ=b"PATH=/bin\0container=lxc\0HOME=/\0", data_dir=tmp))
            open(os.path.join(tmp, "lxc"), "w").close()
            self.assertTrue(shares_host_kernel(environ=b"", data_dir=tmp))

    def test_info_reports_lxc_environment(self):
        got = info(abilities={}, environment="lxc")
        self.assertEqual(got.get("environment"), "lxc")
        plain = info(abilities={}, environment="")
        self.assertNotIn("environment", plain)

    def test_lxc_does_not_report_host_temperature_or_gpus(self):
        dirs = {
            "/sys/class/hwmon": ["hwmon0"],
            "/sys/class/hwmon/hwmon0": ["temp1_input"],
            "/sys/class/thermal": [],
            "/sys/class/drm": ["card0"],
            "/sys/class/drm/card0/device/hwmon": ["hwmon1"],
        }
        files = {
            "/sys/class/hwmon/hwmon0/temp1_input": "91000\n",
            "/sys/class/drm/card0/device/vendor": "0x1002\n",
            "/sys/class/drm/card0/device/gpu_busy_percent": "40\n",
            "/sys/class/drm/card0/device/product_name": "Radeon 780M\n",
            "/sys/class/drm/card0/device/hwmon/hwmon1/temp1_input": "88000\n",
        }

        def listdir(path):
            if path not in dirs:
                raise OSError(path)
            return list(dirs[path])

        def read_file(path, default=""):
            return files.get(path, default)

        with mock.patch("agent.shares_host_kernel", return_value=True), mock.patch("agent.os.path.isdir", side_effect=lambda p: p in dirs), mock.patch("agent.os.listdir", side_effect=listdir), mock.patch("agent.read", side_effect=read_file), mock.patch("agent.nvidia_asleep", return_value=False), mock.patch("agent._nvidia_gpus", return_value=[]):
            self.assertIsNone(temperature())
            self.assertEqual(gpus(list_dir=listdir, read_file=read_file), [])

    def test_a_computer_still_reports_its_own_temperature_and_gpus(self):
        dirs = {
            "/sys/class/hwmon": ["hwmon0"],
            "/sys/class/hwmon/hwmon0": ["temp1_input"],
            "/sys/class/thermal": [],
            "/sys/class/drm": ["card0"],
            "/sys/class/drm/card0/device/hwmon": ["hwmon1"],
        }
        files = {
            "/sys/class/hwmon/hwmon0/temp1_input": "54000\n",
            "/sys/class/drm/card0/device/vendor": "0x1002\n",
            "/sys/class/drm/card0/device/gpu_busy_percent": "12\n",
            "/sys/class/drm/card0/device/product_name": "Radeon 780M\n",
            "/sys/class/drm/card0/device/hwmon/hwmon1/temp1_input": "51000\n",
        }

        def listdir(path):
            if path not in dirs:
                raise OSError(path)
            return list(dirs[path])

        def read_file(path, default=""):
            return files.get(path, default)

        with mock.patch("agent.shares_host_kernel", return_value=False), mock.patch("agent.os.path.isdir", side_effect=lambda p: p in dirs), mock.patch("agent.os.listdir", side_effect=listdir), mock.patch("agent.read", side_effect=read_file), mock.patch("agent.nvidia_asleep", return_value=False), mock.patch("agent._nvidia_gpus", return_value=[]):
            self.assertEqual(temperature(), 54.0)
            rows = gpus(list_dir=listdir, read_file=read_file)
            self.assertEqual(len(rows), 1)
            self.assertEqual(rows[0]["name"], "Radeon 780M")
            self.assertEqual(rows[0]["temp"], 51.0)


if __name__ == "__main__":
    unittest.main()
