"""Tests of the schema check. Run: python3 -m unittest (in tools/schema)."""

import io
import shutil
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest import mock

import allowlist
import check

REPO = Path(__file__).resolve().parents[2]
INIT = (REPO / "server" / "migrations" / "0001_init.sql").read_text(encoding="utf-8")


class Repo:
    """A throw-away repository with server/migrations and server/src."""

    def __init__(self, migrations: dict[str, str], sources: dict[str, str] | None = None) -> None:
        self.dir = Path(tempfile.mkdtemp())
        (self.dir / "server" / "migrations").mkdir(parents=True)
        (self.dir / "server" / "src").mkdir(parents=True)
        for name, sql in migrations.items():
            (self.dir / "server" / "migrations" / name).write_text(sql, encoding="utf-8")
        for name, code in (sources or {}).items():
            path = self.dir / "server" / "src" / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(code, encoding="utf-8")

    def violations(self) -> list[str]:
        try:
            return [str(v) for v in check.Checker(self.dir).run()]
        finally:
            shutil.rmtree(self.dir)


def with_init(**extra: str) -> list[str]:
    return Repo({"0001_init.sql": INIT, **extra}).violations()


class RealRepositoryTest(unittest.TestCase):
    def test_repository_is_clean(self) -> None:
        self.assertEqual([str(v) for v in check.Checker(REPO).run()], [])

    def test_cli_exit_codes(self) -> None:
        out = io.StringIO()
        with redirect_stdout(out):
            self.assertEqual(check.main(["--root", str(REPO)]), 0)
        self.assertIn("clean", out.getvalue())
        planted = Repo({"0001_init.sql": "CREATE TABLE notes (body TEXT NOT NULL);"})
        err = io.StringIO()
        with redirect_stderr(err):
            self.assertEqual(check.main(["--root", str(planted.dir)]), 1)
        shutil.rmtree(planted.dir)
        self.assertIn("violation", err.getvalue())

    def test_init_creates_exactly_the_allow_list(self) -> None:
        checker = check.Checker(REPO)
        checker.run()
        self.assertEqual(set(checker.schema.tables), set(allowlist.TABLES))
        for table, columns in checker.schema.tables.items():
            self.assertEqual({n: c.spec() for n, c in columns.items()}, allowlist.TABLES[table], table)

    def test_without_the_dev_module_no_folder_has_its_own_keys(self) -> None:
        tmp = Path(tempfile.mkdtemp())
        try:
            shutil.copy(Path(allowlist.__file__), tmp / "allowlist.py")
            out = subprocess.run([sys.executable, "-I", "-c", "import sys; sys.path.insert(0, sys.argv[1]); "
                                  "import allowlist; print(allowlist.SCOPED_KEYS)", str(tmp)],
                                 capture_output=True, text=True, check=True).stdout.strip()
            self.assertEqual(out, "{}")
        finally:
            shutil.rmtree(tmp)


class PlantedViolationTest(unittest.TestCase):
    def test_content_column_added_later_fails(self) -> None:
        found = with_init(**{"0002_notes.sql": "ALTER TABLE devices ADD COLUMN prompt_text TEXT;"})
        self.assertTrue(any("prompt_text" in v and "content word" in v for v in found), found)
        self.assertTrue(any("0002_notes.sql:1" in v for v in found), found)

    def test_unlisted_innocent_column_fails(self) -> None:
        found = with_init(**{"0002_x.sql": "ALTER TABLE accounts ADD COLUMN locale TEXT;"})
        self.assertEqual(found, ["server/migrations/0002_x.sql:1: column accounts.locale is not in the allow-list"])

    def test_unlisted_table_fails(self) -> None:
        found = with_init(**{"0002_t.sql": "CREATE TABLE sessions (session_id TEXT PRIMARY KEY, started_at INTEGER NOT NULL);"})
        self.assertTrue(any("table 'sessions' is not in the allow-list" in v for v in found), found)

    def test_a_rebuild_table_passes_only_when_it_becomes_the_table(self) -> None:
        rebuild = (
            "CREATE TABLE usage_daily_rebuild (day TEXT NOT NULL, metric TEXT NOT NULL, value INTEGER NOT NULL, "
            "PRIMARY KEY (day, metric)) STRICT; INSERT INTO usage_daily_rebuild SELECT * FROM usage_daily; "
            "DROP TABLE usage_daily; "
        )
        self.assertEqual(with_init(**{"0002_r.sql": rebuild + "ALTER TABLE usage_daily_rebuild RENAME TO usage_daily;"}), [])
        left = with_init(**{"0002_r.sql": rebuild})
        self.assertTrue(any("rebuild table 'usage_daily_rebuild' is still there" in v for v in left), left)
        wide = with_init(**{"0002_r.sql": "CREATE TABLE usage_daily_rebuild (day TEXT NOT NULL, body TEXT);"})
        self.assertTrue(any("column usage_daily_rebuild.body is not in the allow-list" in v for v in wide), wide)

    def test_wrong_type_or_nullability_fails(self) -> None:
        sql = INIT.replace("fcm_token  TEXT    NOT NULL", "fcm_token  TEXT")
        found = Repo({"0001_init.sql": sql}).violations()
        self.assertTrue(any("push_tokens.fcm_token is TEXT?, allow-list says TEXT" in v for v in found), found)
        sql = INIT.replace("value  INTEGER NOT NULL", "value  REAL NOT NULL")
        found = Repo({"0001_init.sql": sql}).violations()
        self.assertTrue(any("type REAL" in v for v in found), found)

    def test_rename_into_content_name_fails(self) -> None:
        found = with_init(**{"0002_r.sql": "ALTER TABLE usage_daily RENAME COLUMN metric TO file_path;"})
        self.assertTrue(any("file_path" in v for v in found), found)

    def test_unreviewable_statements_fail(self) -> None:
        for sql in (
            "CREATE VIEW v AS SELECT * FROM accounts;",
            "CREATE TRIGGER t AFTER INSERT ON accounts BEGIN SELECT 1; END;",
            "CREATE VIRTUAL TABLE f USING fts5(body);",
            "CREATE TABLE accounts_copy AS SELECT * FROM accounts;",
            "PRAGMA foreign_keys = OFF;",
        ):
            self.assertTrue(with_init(**{"0002_s.sql": sql}), sql)

    def test_comments_and_strings_do_not_confuse_the_parser(self) -> None:
        sql = "-- a note; with semicolon\n/* block; comment */\nUPDATE accounts SET created_day = '--;' WHERE 0;"
        self.assertEqual(with_init(**{"0002_c.sql": sql}), [])

    def test_numbering(self) -> None:
        found = with_init(**{"0003_gap.sql": "SELECT 1;"})
        self.assertTrue(any("expected number 0002" in v for v in found), found)
        found = with_init(**{"0002_Bad-Name.sql": ""})
        self.assertTrue(any("NNNN_<slug>.sql" in v for v in found), found)

    def test_widening_the_allow_list_with_content_fails(self) -> None:
        allowlist.TABLES["accounts"]["email"] = "TEXT"
        try:
            found = Repo({"0001_init.sql": INIT + "\nALTER TABLE accounts ADD COLUMN email TEXT NOT NULL;"}).violations()
        finally:
            del allowlist.TABLES["accounts"]["email"]
        self.assertTrue(any("allowlist.py accounts.email" in v for v in found), found)


class StorageKeyTest(unittest.TestCase):
    def test_listed_keys_and_prefixes_pass(self) -> None:
        code = "await this.ctx.storage.put(`pending:${id}`, e); await storage.get<number>(\"room\");"
        self.assertEqual(Repo({"0001_init.sql": INIT}, {"rooms/room.ts": code}).violations(), [])

    def test_unlisted_key_fails(self) -> None:
        code = 'await this.ctx.storage.put("transcript", text);'
        found = Repo({"0001_init.sql": INIT}, {"rooms/room.ts": code}).violations()
        self.assertEqual(len(found), 1)
        self.assertIn("'transcript' is not in the allow-list", found[0])

    def test_computed_key_and_sql_fail(self) -> None:
        code = "await this.ctx.storage.put(key, v);\nthis.ctx.storage.sql.exec('CREATE TABLE x (y)');"
        found = Repo({"0001_init.sql": INIT}, {"rooms/room.ts": code}).violations()
        self.assertEqual(len(found), 2, found)

    def test_scoped_keys_only_inside_their_folder(self) -> None:
        code = 'await this.ctx.storage.put("meta", m);'
        with mock.patch.object(allowlist, "SCOPED_KEYS", {"server/src/scoped/": frozenset({"meta"})}):
            self.assertEqual(Repo({"0001_init.sql": INIT}, {"scoped/r.ts": code}).violations(), [])
            self.assertEqual(len(Repo({"0001_init.sql": INIT}, {"rooms/r.ts": code}).violations()), 1)


if __name__ == "__main__":
    unittest.main()
