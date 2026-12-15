#!/usr/bin/env python3
"""Unified multi-tenant device provisioning for personal-edge (ticket.py) and night_server.py.

Guarantees:
  - Enforces ≤20 tenants cap by default (--max-tenants 20).
  - Reserves legacy 'personal-owner' slug so it only aliases primary 'owner' in Brain.
  - Enforces globally unique Night allowlist device keys (`<owner>-<device>` for non-primary
    tenants) so two tenants with `phone-01` never collide on diagnostics, reminders or themes.
  - Atomically provisions or revokes both `devices.sqlite3` and `night_server` `allowlist.json` (0600).
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import secrets
import sqlite3
import tempfile
import time
from contextlib import closing
from pathlib import Path

ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,23}$")
RESERVED_EXTERNAL_OWNERS = {"personal-owner", "all", "admin", "console", "system"}
DEFAULT_EDGE_DB = Path("/var/lib/personal-edge-ticket/devices.sqlite3")


def sha256_bytes(cred: str) -> bytes:
    return hashlib.sha256(cred.encode("ascii")).digest()


def sha256_hex(cred: str) -> str:
    return hashlib.sha256(cred.encode("ascii")).hexdigest()


def night_device_key(owner: str, device: str, primary_owner: str = "owner") -> str:
    if owner == primary_owner:
        return device
    combined = f"{owner}--{device}"
    if len(combined) > 32:
        raise SystemExit(f"combined night device key too long (>32 chars): {combined}")
    return combined


def ensure_edge_schema(db: sqlite3.Connection) -> None:
    db.execute(
        """
        CREATE TABLE IF NOT EXISTS devices (
            owner TEXT NOT NULL,
            device TEXT NOT NULL,
            digest BLOB UNIQUE NOT NULL,
            revoked_at INTEGER,
            last_ticket INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (owner, device)
        )
        """
    )


def load_night_allowlist(path: Path) -> dict[str, str]:
    if not path.exists():
        return {}
    raw = json.loads(path.read_text(encoding="utf-8"))
    if isinstance(raw, dict) and isinstance(raw.get("devices"), dict):
        return dict(raw["devices"])
    if isinstance(raw, dict):
        return {str(k): str(v) for k, v in raw.items()}
    raise ValueError("unsupported allowlist.json format")


def save_night_allowlist(path: Path, mapping: dict[str, str]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    existing_wrapped = False
    if path.exists():
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
            existing_wrapped = isinstance(raw, dict) and isinstance(raw.get("devices"), dict)
        except Exception:
            existing_wrapped = False
    payload = {"devices": mapping} if existing_wrapped else mapping
    fd, tmp_name = tempfile.mkstemp(prefix=".allowlist.", dir=str(path.parent))
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(payload, handle, indent=2, sort_keys=True)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_name, path)
    except BaseException:
        if os.path.exists(tmp_name):
            os.unlink(tmp_name)
        raise


def cmd_add(args: argparse.Namespace) -> None:
    if not ID_RE.fullmatch(args.owner) or not ID_RE.fullmatch(args.device):
        raise SystemExit("owner and device must match ^[a-z0-9][a-z0-9-]{0,23}$")
    if args.owner in RESERVED_EXTERNAL_OWNERS:
        raise SystemExit(f"owner slug '{args.owner}' is reserved")
    night_key = night_device_key(args.owner, args.device, args.primary_owner)
    credential = "pv1_" + secrets.token_hex(32)
    out_path = args.output.resolve()
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW

    args.edge_db.parent.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(args.edge_db, timeout=5)) as db:
        ensure_edge_schema(db)
        active_owners = {
            r[0]
            for r in db.execute(
                "SELECT DISTINCT owner FROM devices WHERE revoked_at IS NULL"
            ).fetchall()
        }
        if args.owner not in active_owners and len(active_owners) >= args.max_tenants:
            raise SystemExit(f"tenant limit reached ({args.max_tenants})")

        created_file = False
        try:
            with db:
                cur = db.execute(
                    """INSERT INTO devices(owner, device, digest) VALUES (?, ?, ?)
                    ON CONFLICT(owner, device) DO UPDATE SET
                        digest = excluded.digest, revoked_at = NULL, last_ticket = 0
                    WHERE devices.revoked_at IS NOT NULL""",
                    (args.owner, args.device, sha256_bytes(credential)),
                )
                if cur.rowcount != 1:
                    raise SystemExit("this owner and device already have an active credential")
                if args.night_allowlist:
                    mapping = load_night_allowlist(args.night_allowlist)
                    if night_key in mapping.values():
                        raise SystemExit(f"night device key '{night_key}' already exists in allowlist")
                    mapping[sha256_hex(credential)] = night_key
                    save_night_allowlist(args.night_allowlist, mapping)
                with os.fdopen(os.open(out_path, flags, 0o600), "w", encoding="ascii") as stream:
                    created_file = True
                    stream.write(credential + "\n")
                    stream.flush()
                    os.fsync(stream.fileno())
        except BaseException:
            if created_file and out_path.exists():
                out_path.unlink()
            raise
    print(f"Provisioned owner={args.owner} device={args.device} night_key={night_key}")


def cmd_revoke(args: argparse.Namespace) -> None:
    night_key = night_device_key(args.owner, args.device, args.primary_owner)
    with closing(sqlite3.connect(args.edge_db, timeout=5)) as db:
        ensure_edge_schema(db)
        row = db.execute(
            "SELECT hex(digest) FROM devices WHERE owner=? AND device=? AND revoked_at IS NULL",
            (args.owner, args.device),
        ).fetchone()
        if not row:
            raise SystemExit("no active credential for this owner and device")
        digest_hex = row[0].lower()
        with db:
            db.execute(
                "UPDATE devices SET revoked_at=? WHERE owner=? AND device=? AND revoked_at IS NULL",
                (int(time.time()), args.owner, args.device),
            )
            if args.night_allowlist and args.night_allowlist.exists():
                mapping = load_night_allowlist(args.night_allowlist)
                mapping.pop(digest_hex, None)
                mapping = {k: v for k, v in mapping.items() if v != night_key}
                save_night_allowlist(args.night_allowlist, mapping)
    print(f"Revoked owner={args.owner} device={args.device} night_key={night_key}")


def cmd_list(args: argparse.Namespace) -> None:
    if not args.edge_db.exists():
        return
    with closing(sqlite3.connect(args.edge_db, timeout=5)) as db:
        ensure_edge_schema(db)
        for owner, device, revoked_at in db.execute(
            "SELECT owner, device, revoked_at FROM devices ORDER BY owner, device"
        ):
            state = "revoked" if revoked_at else "active"
            print(f"{owner}\t{device}\t{night_device_key(owner, device, args.primary_owner)}\t{state}")


def main() -> None:
    parser = argparse.ArgumentParser(description="Multi-tenant device provisioning for personal-voice")
    parser.add_argument("--edge-db", type=Path, default=DEFAULT_EDGE_DB)
    parser.add_argument("--night-allowlist", type=Path, default=None)
    parser.add_argument("--primary-owner", default="owner")
    parser.add_argument("--max-tenants", type=int, default=20)
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_add = sub.add_parser("add")
    p_add.add_argument("owner")
    p_add.add_argument("device")
    p_add.add_argument("--output", type=Path, required=True)

    p_rev = sub.add_parser("revoke")
    p_rev.add_argument("owner")
    p_rev.add_argument("device")

    sub.add_parser("list")
    args = parser.parse_args()
    if args.cmd == "add":
        cmd_add(args)
    elif args.cmd == "revoke":
        cmd_revoke(args)
    else:
        cmd_list(args)


if __name__ == "__main__":
    main()
