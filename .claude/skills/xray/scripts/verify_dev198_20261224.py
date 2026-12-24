"""只读重建并核对 2026-12-24 的配置。参数依次为发布前备份、待验文件。"""

import hashlib
import json
from pathlib import Path
import sys

BASE = "17d278bbf6d928f68607c14803c43d8be7a00af4bc4141abb51fd712c47edc2f"
EXPECTED = "1724a4b4b6a6d09449af32d6752f1ad21d93302f9698edddc280709ed6f7658d"
PRIMARY = "cf-dmit"
BACKUP = "admin-dmit-ZGO-不限速"
DOMAINS = (
    "daily-cloudcode-pa.googleapis.com", "cloudcode-pa.googleapis.com",
    "daily-cloudcode-pa.sandbox.googleapis.com", "oauth2.googleapis.com",
    "www.googleapis.com", "lh3.googleusercontent.com", "accounts.google.com",
    "openidconnect.googleapis.com", "antigravity.google",
)


def rebuild(before, primary):
    """仅在内存中处理已核对的私有原件，保留原有字段顺序。"""
    if hashlib.sha256(before).hexdigest() != BASE:
        raise ValueError("不是本次发布的旧配置")
    cfg = json.loads(before)
    cfg["inbounds"] = [i for i in cfg["inbounds"] if i["tag"] == "in-main"]
    cfg["outbounds"] = [o for o in cfg["outbounds"] if o["tag"] != "mini"] + [primary]
    routing = cfg["routing"]
    main, = routing["balancers"]
    main["selector"].remove("mini")
    main["fallbackTag"] = BACKUP
    cfg["burstObservatory"]["subjectSelector"] = main["selector"] + [PRIMARY]
    direct, _, catch_all = routing["rules"]
    routing["rules"] = [direct, {
        "type": "field", "inboundTag": ["in-main"],
        "domain": ["full:" + host for host in DOMAINS], "balancerTag": "agy-lisa",
    }, catch_all]
    routing["balancers"].append({
        "tag": "agy-lisa", "selector": [PRIMARY], "fallbackTag": BACKUP,
        "strategy": {"type": "leastPing"},
    })
    return (json.dumps(cfg, ensure_ascii=False, indent=2) + "\n").encode()


def verify(before, candidate):
    # 私有出站由待验文件提供。固定的发布摘要同时约束出站内容和路由。
    primary, = [o for o in json.loads(candidate)["outbounds"] if o["tag"] == PRIMARY]
    if rebuild(before, primary) != candidate:
        raise ValueError("路由或序列化结果不符")
    digest = hashlib.sha256(candidate).hexdigest()
    if digest != EXPECTED:
        raise ValueError("发布摘要不符")
    return digest


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit("用法：python3 verify_dev198_20261224.py 旧配置路径 待验文件路径")
    try:
        print(verify(Path(sys.argv[1]).read_bytes(), Path(sys.argv[2]).read_bytes()))
    except (OSError, KeyError, ValueError, TypeError) as exc:
        sys.exit("核验失败，请检查文件权限、版本和配置结构（" + type(exc).__name__ + "）")
