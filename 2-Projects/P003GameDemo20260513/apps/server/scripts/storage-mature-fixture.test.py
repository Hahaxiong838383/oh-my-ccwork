"""Unit tests for storage-mature-fixture.py: random sha256 keys, received-order insertion, seed determinism, resume validation."""
import hashlib, importlib.util, json, sqlite3, subprocess, tempfile, unittest
from pathlib import Path

SERVER_DIR = Path(__file__).resolve().parent.parent


def load_fixture_module():
    path = Path(__file__).with_name('storage-mature-fixture.py')
    spec = importlib.util.spec_from_file_location('storage_mature_fixture', path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def export_analytics_schema(dest: Path) -> Path:
    tmp_db = dest.with_suffix('.schema-src.db')
    code = (
        "import {AnalyticsStore} from './src/analytics/store.js';"
        "import {writeFileSync} from 'node:fs';"
        f"const s=new AnalyticsStore({json.dumps(str(tmp_db))});"
        "const rows=s.db.prepare(\"SELECT type,name,sql FROM sqlite_master WHERE type IN ('table','index') AND name NOT LIKE 'sqlite_%'\").all();"
        f"writeFileSync({json.dumps(str(dest))},JSON.stringify(rows));"
        "s.close();"
    )
    subprocess.run(
        ['node', '--experimental-sqlite', '--import', 'tsx', '-e', code],
        cwd=SERVER_DIR,
        check=True,
    )
    return dest


class MatureFixtureTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.mod = load_fixture_module()
        cls.schema_tmp = tempfile.TemporaryDirectory()
        cls.schema_file = export_analytics_schema(Path(cls.schema_tmp.name) / 'schema.json')

    @classmethod
    def tearDownClass(cls):
        cls.schema_tmp.cleanup()

    def test_random_sha256_keys_and_chronological_received_order(self):
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / 'mature.db'
            state = self.mod.build(str(self.schema_file), str(db_path), devices=3, events_per_day=10, days=4, seed=42)
            self.assertEqual(state['seed'], 42)
            self.assertEqual(state['key_distribution'], 'sha256_seeded_random')
            self.assertEqual(state['insert_order'], 'received_at_ms_asc')
            self.assertEqual(state['counts']['analytics_event_seen'], 120)
            self.assertEqual(state['counts']['analytics_event'], 120)
            self.assertEqual(state['counts']['analytics_settlement'], 120)
            self.assertEqual(state['counts']['analytics_rollup_fact'], 240)

            with sqlite3.connect(db_path) as db:
                seen_rows = db.execute(
                    'SELECT device_key, id_digest, event_hash, first_received_at_ms FROM analytics_event_seen ORDER BY rowid'
                ).fetchall()
                self.assertEqual(len(seen_rows), 120)
                # Verify deterministic sha256(seed + kind + n) keys instead of sequential printf('%064x', n)
                expected_dev0 = hashlib.sha256(b'42:device:0').hexdigest()
                expected_id0 = hashlib.sha256(b'42:id:0').hexdigest()
                expected_hash0 = hashlib.sha256(b'42:hash:0').hexdigest()
                self.assertEqual(seen_rows[0][0], expected_dev0)
                self.assertEqual(seen_rows[0][1], expected_id0)
                self.assertEqual(seen_rows[0][2], expected_hash0)
                # Keys must NOT be monotonic / sequential hex
                id_digests = [r[1] for r in seen_rows]
                self.assertNotEqual(id_digests, sorted(id_digests), 'id_digest must be randomly distributed, not sequential')
                self.assertEqual(len(set(id_digests)), 120)
                self.assertTrue(all(len(d) == 64 and not d.startswith('000000000000') for d in id_digests))
                # Insertion order must be chronologically non-decreasing by received_at_ms
                seen_ts = [r[3] for r in seen_rows]
                self.assertEqual(seen_ts, sorted(seen_ts), 'analytics_event_seen must be inserted in received_at_ms ascending order')
                self.assertGreater(seen_ts[-1], seen_ts[0] + 2 * 86400000)

                event_rows = db.execute(
                    'SELECT device_key, client_event_id, received_at_ms FROM analytics_event ORDER BY rowid'
                ).fetchall()
                self.assertEqual(event_rows[0][1], hashlib.sha256(b'42:event:0').hexdigest())
                event_ids = [r[1] for r in event_rows]
                self.assertNotEqual(event_ids, sorted(event_ids), 'client_event_id must be randomly distributed')
                event_ts = [r[2] for r in event_rows]
                self.assertEqual(event_ts, sorted(event_ts), 'analytics_event must be inserted in received_at_ms ascending order')

                settlement_ids = [r[0] for r in db.execute('SELECT id_digest FROM analytics_settlement ORDER BY rowid').fetchall()]
                self.assertEqual(settlement_ids[0], expected_id0)
                self.assertNotEqual(settlement_ids, sorted(settlement_ids), 'settlement id_digest must be randomly distributed')

    def test_seed_determinism_sensitivity_and_resume_validation(self):
        with tempfile.TemporaryDirectory() as tmp:
            db1 = Path(tmp) / 'a.db'
            db2 = Path(tmp) / 'b.db'
            db3 = Path(tmp) / 'c.db'
            s1 = self.mod.build(str(self.schema_file), str(db1), devices=2, events_per_day=5, days=2, seed=17)
            s2 = self.mod.build(str(self.schema_file), str(db2), devices=2, events_per_day=5, days=2, seed=17)
            s3 = self.mod.build(str(self.schema_file), str(db3), devices=2, events_per_day=5, days=2, seed=99)
            self.assertEqual(s1['sample_sha256'], s2['sample_sha256'], 'same seed must reproduce identical fixture')
            self.assertNotEqual(s1['sample_sha256'], s3['sample_sha256'], 'different seed must change keys')
            # Resume with same seed succeeds; resume with different seed fails closed
            resumed = self.mod.build(str(self.schema_file), str(db1), devices=2, events_per_day=5, days=2, resume=True, seed=17)
            self.assertEqual(resumed['counts'], s1['counts'])
            with self.assertRaisesRegex(ValueError, 'fixture_resume_scale_mismatch'):
                self.mod.build(str(self.schema_file), str(db1), devices=2, events_per_day=5, days=2, resume=True, seed=99)
            # Resume succeeds even if .progress.json was absent after an early interruption
            progress = db1.with_suffix('.progress.json')
            progress.unlink()
            resumed_no_progress = self.mod.build(str(self.schema_file), str(db1), devices=2, events_per_day=5, days=2, resume=True, seed=17)
            self.assertEqual(resumed_no_progress['counts'], s1['counts'])
            self.assertTrue(progress.exists())


if __name__ == '__main__':
    unittest.main()
