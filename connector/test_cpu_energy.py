import json
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(__file__))

from agent import forget_package_power, is_package_zone, package_watts, cpu_package_reading  # noqa: E402
from helper import handle  # noqa: E402

ROOT = "/sys/class/powercap"

def zones():
    return {
        ROOT + "/intel-rapl:0/name": "package-0\n",
        ROOT + "/intel-rapl:0/energy_uj": "1000\n",
        ROOT + "/intel-rapl:0/max_energy_range_uj": "65532610987\n",
        ROOT + "/intel-rapl:0:0/name": "core\n",
        ROOT + "/intel-rapl:0:0/energy_uj": "400\n",
        ROOT + "/intel-rapl:0:0/max_energy_range_uj": "65532610987\n",
        ROOT + "/not-a-zone/name": "package-9\n",
        ROOT + "/not-a-zone/energy_uj": "1\n",
        ROOT + "/intel-rapl:0/../../etc/passwd": "root\n",
    }

class CpuEnergy(unittest.TestCase):
    def kw(self, files):
        return dict(run=lambda *_a, **_k: "", user={"name": "joseph", "uid": 1000, "home": "/home/joseph"}, files=files)

    def test_verb_returns_package_and_core_and_refuses_a_path(self):
        got = json.loads(handle("cpu-energy", [], **self.kw(zones())))
        self.assertEqual(sorted(z["name"] for z in got["zones"]), ["core", "package-0", "package-9"])
        with self.assertRaisesRegex(Exception, "no arguments"):
            handle("cpu-energy", ["/etc/passwd"], **self.kw(zones()))

    def test_socket_name_counts_and_a_part_does_not(self):
        self.assertTrue(is_package_zone("Esocket0"))
        self.assertFalse(is_package_zone("Ecore000"))
        self.assertFalse(is_package_zone("psys"))
        self.assertEqual(package_watts([{"name": "Esocket0", "energy": 0, "max": None}], [{"name": "Esocket0", "energy": 20_000_000, "max": None}], 1), 20)
        stored = {
            "/sys/class/hwmon/hwmon0/energy1_label": "Esocket0\n",
            "/sys/class/hwmon/hwmon0/energy1_input": "1000\n",
            "/sys/class/hwmon/hwmon0/energy2_label": "Ecore000\n",
            "/sys/class/hwmon/hwmon0/energy2_input": "400\n",
        }
        got = json.loads(handle("cpu-energy", [], **self.kw(stored)))
        self.assertEqual(sorted(z["name"] for z in got["zones"]), ["Ecore000", "Esocket0"])
        both = dict(zones())
        both["/sys/class/hwmon/hwmon0/energy1_label"] = "Esocket0\n"
        both["/sys/class/hwmon/hwmon0/energy1_input"] = "999\n"
        mixed = json.loads(handle("cpu-energy", [], **self.kw(both)))
        self.assertNotIn("Esocket0", [z["name"] for z in mixed["zones"]])

    def test_package_watts_skip_core_and_handle_wrap(self):
        limit = 100_000_000
        prev = [{"name": "package-0", "energy": limit - 5_000_000, "max": limit}, {"name": "core", "energy": 0, "max": limit}]
        curr = [{"name": "package-0", "energy": 15_000_000, "max": limit}, {"name": "core", "energy": 20_000_000, "max": limit}]
        self.assertEqual(package_watts(prev, curr, 1), 20)
        self.assertIsNone(package_watts([{"name": "core", "energy": 0, "max": limit}], [{"name": "core", "energy": 20_000_000, "max": limit}], 1))

    def test_two_reads_become_watts(self):
        forget_package_power()
        energy = {"n": 0}

        def run():
            return json.dumps({"zones": [{"name": "package-0", "energy": energy["n"], "max": 10**15}, {"name": "core", "energy": energy["n"], "max": 10**15}]})

        self.assertIsNone(cpu_package_reading(now=lambda: 0, run=run))
        energy["n"] = 20_000_000
        self.assertEqual(cpu_package_reading(now=lambda: 1, run=run), 20)
        forget_package_power()

if __name__ == "__main__":
    unittest.main()
