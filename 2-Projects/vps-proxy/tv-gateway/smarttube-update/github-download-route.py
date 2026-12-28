#!/usr/bin/env python3
"""Prepare a private sing-box config candidate with the X96 HTTPS update rule."""
import argparse
import json
import os
from pathlib import Path


RULE = json.loads(Path(__file__).with_name("github-download-rule.json").read_bytes())


def add_rule(config):
    if not any(item.get("tag") == RULE["outbound"] and item.get("type") == "selector"
               for item in config["outbounds"]):
        raise ValueError("the TV exit selector is missing")
    if not any(item.get("tag") == "tun-in" and item.get("type") == "tun" for item in config["inbounds"]):
        raise ValueError("the TV TUN inbound is missing")
    # Replace only our old HK pin or an existing canonical rule. Other clients'
    # GitHub rules must survive. Do not shadow a conflicting TV policy.
    old = dict(RULE, outbound="hk-hy2")
    rules = [r for r in config["route"]["rules"] if r != old and r != RULE]
    if any(all(r.get(k) == v for k, v in RULE.items() if k != "outbound") for r in rules):
        raise ValueError("conflicting TV update rule")
    index = next((i for i, rule in enumerate(rules) if rule.get("action") not in ("sniff", "hijack-dns")), len(rules))
    if not any(rule.get("action") == "sniff" and "tls" in rule.get("sniffer", []) for rule in rules[:index]):
        raise ValueError("no TLS sniff action precedes the routing rules")
    rules.insert(index, RULE)
    config["route"]["rules"] = rules


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("candidate", type=Path, help="new file, mode 0600")
    args = parser.parse_args()
    config = json.loads(args.source.read_bytes())
    add_rule(config)
    with os.fdopen(os.open(args.candidate, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as out:
        json.dump(config, out, ensure_ascii=False, indent=1)
        out.write("\n")
