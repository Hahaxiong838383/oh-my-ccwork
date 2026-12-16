import copy
import os
import runpy
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

TEST = {
    "NAS_RELAY_IP": "192.0.2.10",
    "NAS_INSTANCE": "example",
    "NAS_REGION": "ap-northeast-1",
    "NAS_PROFILE": "offline",
    "NAS_ACCOUNT": "test",
    "NAS_UDP_PORT": "40000",
    "NAS_RULE_LABEL": "nas-test",
    "NAS_SSH_USER": "test",
    "NAS_SSH_PORT": "22",
    "NAS_SSH_IDENTITY": "/unused",
    "NAS_MEDIA_HOST": "media.example.org",
    "NAS_MEDIA_PORT": "8666",
    "NAS_HY2_LOOPBACK": "40001",
    "NAS_STATS_SOCKET": "/run/example/stats",
}
old, new, third = "1.1.1.1", "8.8.8.8", "9.9.9.9"
ref = {
    "Port": "40000",
    "RuleProtocol": "UDP",
    "Remark": "nas-test",
    "RuleId": "old",
    "SourceCidrIp": old + "/32",
    "Policy": "accept",
}


class Check(unittest.TestCase):
    def setUp(self):
        with patch.dict(os.environ, TEST):
            self.fn = runpy.run_path(str(Path(__file__).with_name("nas_hy2_allow.py")))[
                "reconcile"
            ]
        self.g = self.fn.__globals__
        self.rows = [
            dict(ref, InstanceId=self.g["INSTANCE"]),
            dict(ref, InstanceId=self.g["INSTANCE"], RuleId="foreign", Remark="other"),
        ]
        self.addr = new
        self.changes = []
        self.proof = True
        self.g.update(
            tokyo=self.tokyo,
            api=self.api,
            time=SimpleNamespace(sleep=lambda x: None),
            log=lambda x: None,
        )

    def tokyo(self, cmd):
        if cmd.startswith("python3"):
            self.assertIn("127.0.0.1:40001", cmd)
            self.changes.append("proof")
            if not self.proof:
                raise RuntimeError("unavailable")
        return self.addr.encode()

    def api(self, *args):
        a = list(args)
        if a[0] == "sts":
            return {"AccountId": self.g["OWNER"]}
        self.assertEqual(
            a[2:6],
            ["--instance-id", self.g["INSTANCE"], "--biz-region-id", "ap-northeast-1"],
        )
        if a[1] == "list-firewall-rules":
            return {
                "TotalCount": len(self.rows),
                "FirewallRules": copy.deepcopy(self.rows),
            }
        if a[1] == "create-firewall-rules":
            spec = dict(i.split("=", 1) for i in a[a.index("--firewall-rules") + 1 :])
            self.assertEqual(
                spec,
                {
                    "Port": "40000",
                    "RuleProtocol": "UDP",
                    "SourceCidrIp": self.addr + "/32",
                    "Remark": "nas-test",
                },
            )
            self.changes.append("add")
            self.rows.append(
                dict(
                    self.rows[0],
                    RuleId="id-" + self.addr,
                    SourceCidrIp=spec["SourceCidrIp"],
                )
            )
            return {}
        self.assertEqual(a[1], "delete-firewall-rule")
        key = a[a.index("--rule-id") + 1]
        self.assertNotEqual(key, "foreign")
        self.changes.append("delete")
        self.rows[:] = [r for r in self.rows if r["RuleId"] != key]

    def test_read_only(self):
        self.fn()
        self.assertEqual(self.changes, ["proof"])

    def test_incomplete_inventory(self):
        self.rows.append(dict(self.rows[0], RuleId="duplicate"))
        with self.assertRaisesRegex(RuntimeError, "duplicate"):
            self.fn(apply=True)
        self.rows.pop()
        self.g["swas"] = lambda *args: {"TotalCount": 10, "FirewallRules": self.rows}
        with self.assertRaisesRegex(RuntimeError, "incomplete"):
            self.fn(apply=True)
        self.assertFalse(self.changes)

    def test_wrong_account(self):
        api = self.api
        self.g["api"] = lambda *args: (
            {"AccountId": "actual"} if args[0] == "sts" else api(*args)
        )
        with self.assertRaisesRegex(RuntimeError, "unexpected cloud account"):
            self.fn(apply=True)
        self.assertFalse(self.changes)

    def test_change(self):
        self.fn(apply=True)
        self.assertEqual(self.changes, ["add", "proof", "delete"])
        self.assertEqual([r["RuleId"] for r in self.rows], ["foreign", "id-" + new])
        self.fn(apply=True)
        self.assertEqual(len(self.changes), 3)

    def test_stable(self):
        self.addr = old
        self.fn(apply=True)
        self.assertEqual(self.changes, [])

    def test_failed_hy_and_next_redial(self):
        self.proof = False
        with self.assertRaises(RuntimeError):
            self.fn(apply=True)
        self.assertEqual(len(self.rows), 3)
        self.assertNotIn("delete", self.changes)
        self.addr = third
        self.proof = True
        self.fn(apply=True)
        self.assertEqual([r["RuleId"] for r in self.rows], ["foreign", "id-" + third])

    def test_drift(self):
        def drift(ip):
            self.addr = third

        self.g["verify"] = drift
        with self.assertRaises(RuntimeError):
            self.fn(apply=True)
        self.assertNotIn("delete", self.changes)

    def test_api_fail(self):
        def fail(ip):
            raise RuntimeError("cloud")

        self.g["add"] = fail
        with self.assertRaises(RuntimeError):
            self.fn(apply=True)
        self.assertFalse(self.changes)

    def test_stale_read(self):
        self.g["add"] = lambda ip: None
        with self.assertRaises(RuntimeError):
            self.fn(apply=True)
        self.assertFalse(self.changes)

    def test_reject(self):
        for addr in (
            "100.64.0.1",
            "127.0.0.1",
            "10.0.0.1",
            "0.0.0.0",
            "::1",
            "224.0.0.1",
            "192.0.2.10",
        ):
            self.addr = addr
            with self.assertRaises((RuntimeError, ValueError)):
                self.fn(apply=True)
        self.assertFalse(self.changes)

    def test_bad_scope(self):
        for k, v in [
            ("Port", "443"),
            ("RuleProtocol", "TCP"),
            ("SourceCidrIp", "0.0.0.0/0"),
            ("InstanceId", "other"),
        ]:
            x = self.rows[0][k]
            self.rows[0][k] = v
            with self.assertRaises(RuntimeError):
                self.fn(apply=True)
            self.rows[0][k] = x
        self.assertFalse(self.changes)


if __name__ == "__main__":
    unittest.main(verbosity=2)
