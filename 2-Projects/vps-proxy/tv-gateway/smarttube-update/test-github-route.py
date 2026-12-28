"""Offline checks for the X96 release rule and migration of the old HK pin."""
from copy import deepcopy
from pathlib import Path
import runpy
import unittest


add_rule = runpy.run_path(str(Path(__file__).with_name("github-download-route.py")))["add_rule"]
EXPECTED = {
    "inbound": ["tun-in"], "source_ip_cidr": ["192.168.1.144/32"],
    "network": "tcp", "port": [443],
    "domain": ["github.com", "release-assets.githubusercontent.com"],
    "outbound": "proxy",
}
OLD = dict(EXPECTED, outbound="hk-hy2")
OTHER = dict(OLD, source_ip_cidr=["192.168.1.99/32"])
SNIFF = {"action": "sniff", "sniffer": ["tls"]}
DNS = {"action": "hijack-dns"}


def fixture(*rules):
    return deepcopy({
        "inbounds": [{"tag": "tun-in", "type": "tun"}],
        "outbounds": [{"tag": "proxy", "type": "selector"}, {"tag": "hk-hy2", "type": "hysteria2"}],
        "route": {"rules": [SNIFF, DNS, *rules, OTHER]},
    })


class UpdateRouteTest(unittest.TestCase):
    def test_migrate_exact_rule_once_and_preserve_other_clients(self):
        for existing in ([], [OLD], [EXPECTED], [OLD, EXPECTED, OLD]):
            with self.subTest(existing=existing):
                config = fixture(*existing)
                add_rule(config)
                add_rule(config)
                self.assertEqual(config, fixture(EXPECTED))

    def test_reject_missing_dependencies_without_mutation(self):
        for missing in ("tun", "selector", "sniff", "conflict"):
            with self.subTest(missing=missing):
                config = fixture(OLD)
                if missing == "tun":
                    config["inbounds"].clear()
                elif missing == "selector":
                    config["outbounds"].pop(0)
                elif missing == "sniff":
                    config["route"]["rules"].remove(SNIFF)
                else:
                    config["route"]["rules"].append(dict(EXPECTED, outbound="direct"))
                original = deepcopy(config)
                with self.assertRaises(ValueError):
                    add_rule(config)
                self.assertEqual(config, original)


if __name__ == "__main__":
    unittest.main()
