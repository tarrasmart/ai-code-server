#!/usr/bin/env python3
"""Schema check.

Fails when any D1 migration in server/migrations/ or any Durable Object storage key in server/src/ could hold work
content: every table, column, type and nullability must match the approved allow-list of (allowlist.py),
no column name may contain a content word, migration files are numbered NNNN_<slug>.sql from 0001 without gaps, and
statements the check cannot read (views, triggers, virtual tables, CREATE TABLE AS) are refused.

Usage: python3 tools/schema/check.py [--root <repository>]   (exit 0 clean, 1 on any violation)
"""

from __future__ import annotations

import argparse
import re
import sys
from dataclasses import dataclass, field
from pathlib import Path

if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parent))

import allowlist  # noqa: E402

MIGRATION_NAME = re.compile(r"^(\d{4})_[a-z0-9_]+\.sql$")
# A table rebuilt to change a CHECK (SQLite cannot alter one): `<table>_rebuild` holds the allow-listed table's own
# columns and must be renamed to the table, or dropped, by the end of the same migration.
REBUILD = "_rebuild"
IDENT = r'(?:"[^"]+"|`[^`]+`|\[[^\]]+\]|[A-Za-z_][A-Za-z0-9_]*)'
TABLE_CONSTRAINT = re.compile(r"^(CONSTRAINT|PRIMARY\s+KEY|UNIQUE|CHECK|FOREIGN\s+KEY)\b", re.I)
STORAGE_CALL = re.compile(r"storage\s*\.\s*(put|get|delete)\s*(?:<[^>()]*>)?\s*\(\s*(.)", re.S)
SQL_EXEC = re.compile(r"storage\s*\.\s*sql\s*\.\s*exec\s*\(")


@dataclass
class Violation:
    where: str
    message: str

    def __str__(self) -> str:
        return f"{self.where}: {self.message}"


@dataclass
class Column:
    name: str
    type: str
    nullable: bool

    def spec(self) -> str:
        return self.type + ("?" if self.nullable else "")


@dataclass
class Schema:
    tables: dict[str, dict[str, Column]] = field(default_factory=dict)


def listed(table: str) -> str | None:
    """The allow-listed table [table] is or rebuilds (`<table>_rebuild`); None for any other name."""
    if table in allowlist.TABLES:
        return table
    if table.endswith(REBUILD) and table[: -len(REBUILD)] in allowlist.TABLES:
        return table[: -len(REBUILD)]
    return None


def unquote(name: str) -> str:
    if name[:1] in "\"`[":
        return name[1:-1]
    return name


def strip_comments(sql: str) -> str:
    """Removes -- and /* */ comments outside string literals, keeping newlines so line numbers stay right."""
    out: list[str] = []
    i, n = 0, len(sql)
    quote: str | None = None
    while i < n:
        ch = sql[i]
        if quote is not None:
            out.append(ch)
            if ch == quote:
                quote = None
            i += 1
        elif ch in "'\"`":
            quote = ch
            out.append(ch)
            i += 1
        elif sql.startswith("--", i):
            end = sql.find("\n", i)
            i = n if end < 0 else end
        elif sql.startswith("/*", i):
            end = sql.find("*/", i + 2)
            chunk = sql[i : n if end < 0 else end + 2]
            out.append("\n" * chunk.count("\n"))
            i = n if end < 0 else end + 2
        else:
            out.append(ch)
            i += 1
    return "".join(out)


def split_top(text: str, sep: str) -> list[tuple[str, int]]:
    """Splits on `sep` outside quotes and parentheses; returns (part, offset of the part)."""
    parts: list[tuple[str, int]] = []
    depth, start = 0, 0
    quote: str | None = None
    for i, ch in enumerate(text):
        if quote is not None:
            if ch == quote:
                quote = None
        elif ch in "'\"`":
            quote = ch
        elif ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
        elif ch == sep and depth == 0:
            parts.append((text[start:i], start))
            start = i + 1
    parts.append((text[start:], start))
    return parts


def parse_column(definition: str) -> Column | None:
    """Parses one column definition; None for a table constraint."""
    definition = definition.strip()
    if TABLE_CONSTRAINT.match(definition):
        return None
    m = re.match(rf"({IDENT})\s*(.*)$", definition, re.S)
    if m is None:
        raise ValueError(f"cannot read column definition {definition!r}")
    name, rest = unquote(m.group(1)), m.group(2)
    t = re.match(r"([A-Za-z]+)(\s*\([^)]*\))?", rest)
    type_name = ""
    if t is not None and not re.match(r"(NOT|NULL|PRIMARY|UNIQUE|CHECK|DEFAULT|REFERENCES|COLLATE|CONSTRAINT|GENERATED|AS)\b", t.group(1), re.I):
        type_name = (t.group(1) + (t.group(2) or "")).upper()
    upper = rest.upper()
    not_null = re.search(r"\bNOT\s+NULL\b", upper) is not None or re.search(r"\bPRIMARY\s+KEY\b", upper) is not None
    return Column(name, type_name, not not_null)


class Checker:
    def __init__(self, root: Path) -> None:
        self.root = root
        self.violations: list[Violation] = []
        self.schema = Schema()

    def fail(self, where: str, message: str) -> None:
        self.violations.append(Violation(where, message))

    # Allow-list self-check -------------------------------------------------------------------------------------------

    def check_allowlist(self) -> None:
        for table, columns in allowlist.TABLES.items():
            for name, spec in columns.items():
                where = f"tools/schema/allowlist.py {table}.{name}"
                self.check_name(where, name)
                if spec.rstrip("?") not in allowlist.ALLOWED_TYPES:
                    self.fail(where, f"type {spec} is not one of {sorted(allowlist.ALLOWED_TYPES)}")

    def check_name(self, where: str, name: str) -> None:
        parts = re.split(r"[_\W]+|(?<=[a-z])(?=[A-Z])", name)
        bad = sorted({p.lower() for p in parts if p.lower() in allowlist.DENY_PARTS})
        if bad:
            self.fail(where, f"name {name!r} contains content word(s) {bad}; content words are refused")

    # Migrations ------------------------------------------------------------------------------------------------------

    def check_migrations(self) -> None:
        folder = self.root / "server" / "migrations"
        files = sorted(p for p in folder.iterdir() if p.is_file()) if folder.is_dir() else []
        if not files:
            self.fail("server/migrations", "no migration files")
            return
        expected = 1
        for path in files:
            rel = f"server/migrations/{path.name}"
            m = MIGRATION_NAME.match(path.name)
            if m is None:
                self.fail(rel, "file name must be NNNN_<slug>.sql in lowercase")
                continue
            if int(m.group(1)) != expected:
                self.fail(rel, f"expected number {expected:04d}: migrations are numbered from 0001 without gaps")
            expected = int(m.group(1)) + 1
            self.check_sql(rel, path.read_text(encoding="utf-8"))
            for table in [t for t in self.schema.tables if t.endswith(REBUILD)]:
                self.fail(rel, f"rebuild table {table!r} is still there at the end of its migration")
                self.schema.tables.pop(table)
        for table, columns in self.schema.tables.items():
            allowed = allowlist.TABLES.get(table, {})
            for name, column in columns.items():
                if name in allowed and column.spec() != allowed[name]:
                    self.fail("server/migrations", f"final {table}.{name} is {column.spec()}, allow-list says {allowed[name]}")

    def check_sql(self, rel: str, sql: str) -> None:
        clean = strip_comments(sql)
        for statement, offset in split_top(clean, ";"):
            text = statement.strip()
            if not text:
                continue
            line = clean.count("\n", 0, offset + len(statement) - len(statement.lstrip())) + 1
            try:
                self.check_statement(f"{rel}:{line}", " ".join(text.split()))
            except ValueError as err:
                self.fail(f"{rel}:{line}", str(err))

    def check_statement(self, where: str, s: str) -> None:
        u = s.upper()
        if re.match(r"CREATE\s+(TEMP\s+|TEMPORARY\s+)?TABLE\b", u):
            self.create_table(where, s)
        elif re.match(r"ALTER\s+TABLE\b", u):
            self.alter_table(where, s)
        elif m := re.match(rf"DROP\s+TABLE\s+(IF\s+EXISTS\s+)?({IDENT})\s*$", s, re.I):
            self.schema.tables.pop(unquote(m.group(2)), None)
        elif re.match(r"(CREATE\s+(UNIQUE\s+)?INDEX|DROP\s+INDEX)\b", u):
            self.check_index(where, s)
        elif re.match(r"(INSERT|UPDATE|DELETE)\b", u):
            target = re.match(rf"(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|UPDATE|DELETE\s+FROM)\s+({IDENT})", s, re.I)
            if target is None or unquote(target.group(1)) not in self.schema.tables:
                self.fail(where, "data statement on a table this check does not know")
        else:
            keyword = " ".join(s.split()[:3])
            self.fail(where, f"statement the schema check cannot read: {keyword!r} (views, triggers, virtual tables, pragmas)")

    def create_table(self, where: str, s: str) -> None:
        m = re.match(rf"CREATE\s+(?:TEMP\s+|TEMPORARY\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?({IDENT})\s*(.*)$", s, re.I | re.S)
        if m is None:
            raise ValueError("cannot read CREATE TABLE")
        table, rest = unquote(m.group(1)), m.group(2)
        if not rest.startswith("("):
            self.fail(where, f"CREATE TABLE {table} without a column list (AS SELECT is refused)")
            return
        close = self.closing(rest)
        body, options = rest[1:close], rest[close + 1 :].strip()
        if options and not re.fullmatch(r"(STRICT|WITHOUT\s+ROWID)(\s*,\s*(STRICT|WITHOUT\s+ROWID))*", options, re.I):
            self.fail(where, f"unknown table options {options!r}")
        if listed(table) is None:
            self.fail(where, f"table {table!r} is not in the allow-list ({sorted(allowlist.TABLES)})")
        columns: dict[str, Column] = {}
        for definition, _ in split_top(body, ","):
            column = parse_column(definition)
            if column is not None:
                columns[column.name] = column
                self.check_column(where, table, column)
        self.schema.tables[table] = columns

    @staticmethod
    def closing(text: str) -> int:
        depth = 0
        quote: str | None = None
        for i, ch in enumerate(text):
            if quote is not None:
                if ch == quote:
                    quote = None
            elif ch in "'\"`":
                quote = ch
            elif ch == "(":
                depth += 1
            elif ch == ")":
                depth -= 1
                if depth == 0:
                    return i
        raise ValueError("unbalanced parentheses")

    def alter_table(self, where: str, s: str) -> None:
        m = re.match(rf"ALTER\s+TABLE\s+({IDENT})\s+(.*)$", s, re.I | re.S)
        if m is None:
            raise ValueError("cannot read ALTER TABLE")
        table, action = unquote(m.group(1)), m.group(2)
        columns = self.schema.tables.get(table)
        if columns is None:
            self.fail(where, f"ALTER TABLE on unknown table {table!r}")
            return
        if a := re.match(r"ADD\s+(?:COLUMN\s+)?(.*)$", action, re.I | re.S):
            column = parse_column(a.group(1))
            if column is None:
                raise ValueError("ADD without a column")
            columns[column.name] = column
            self.check_column(where, table, column)
        elif r := re.match(rf"RENAME\s+TO\s+({IDENT})$", action, re.I):
            new = unquote(r.group(1))
            if listed(new) is None:
                self.fail(where, f"table {new!r} is not in the allow-list")
            self.schema.tables[new] = self.schema.tables.pop(table)
        elif r := re.match(rf"RENAME\s+(?:COLUMN\s+)?({IDENT})\s+TO\s+({IDENT})$", action, re.I):
            old, new = unquote(r.group(1)), unquote(r.group(2))
            column = columns.pop(old, None)
            if column is None:
                self.fail(where, f"RENAME of unknown column {table}.{old}")
                return
            column.name = new
            columns[new] = column
            self.check_column(where, table, column)
        elif d := re.match(rf"DROP\s+(?:COLUMN\s+)?({IDENT})$", action, re.I):
            columns.pop(unquote(d.group(1)), None)
        else:
            self.fail(where, f"ALTER TABLE action the schema check cannot read: {action[:40]!r}")

    def check_index(self, where: str, s: str) -> None:
        m = re.search(rf"\bON\s+({IDENT})", s, re.I)
        if m is not None and unquote(m.group(1)) not in self.schema.tables:
            self.fail(where, f"index on unknown table {unquote(m.group(1))!r}")

    def check_column(self, where: str, table: str, column: Column) -> None:
        self.check_name(where, column.name)
        if column.type not in allowlist.ALLOWED_TYPES:
            self.fail(where, f"{table}.{column.name}: type {column.type or '(none)'} is not one of {sorted(allowlist.ALLOWED_TYPES)}")
        allowed = allowlist.TABLES.get(listed(table) or table)
        if allowed is None:
            return
        if column.name not in allowed:
            self.fail(where, f"column {table}.{column.name} is not in the allow-list")
        elif column.spec() != allowed[column.name]:
            self.fail(where, f"{table}.{column.name} is {column.spec()}, allow-list says {allowed[column.name]}")

    # Durable Object storage keys -------------------------------------------------------------------------------------

    def check_storage_keys(self) -> None:
        src = self.root / "server" / "src"
        if not src.is_dir():
            return
        for path in sorted(src.rglob("*.ts")):
            rel = path.relative_to(self.root).as_posix()
            text = path.read_text(encoding="utf-8")
            scoped = next((keys for folder, keys in allowlist.SCOPED_KEYS.items() if rel.startswith(folder)), frozenset())
            for m in SQL_EXEC.finditer(text):
                self.fail(f"{rel}:{text.count(chr(10), 0, m.start()) + 1}", "Durable Object SQL needs its tables in the allow-list and this check")
            for m in STORAGE_CALL.finditer(text):
                where = f"{rel}:{text.count(chr(10), 0, m.start()) + 1}"
                key = self.literal_key(text, m.end() - 1)
                if key is None:
                    self.fail(where, f"storage.{m.group(1)} key must be a string literal or a template with a literal prefix")
                elif not self.key_allowed(key, scoped):
                    self.fail(where, f"Durable Object key {key!r} is not in the allow-list")

    @staticmethod
    def literal_key(text: str, start: int) -> str | None:
        quote = text[start]
        if quote not in "\"'`":
            return None
        end = start + 1
        while end < len(text) and text[end] != quote:
            if quote == "`" and text.startswith("${", end):
                break
            end += 1
        return text[start + 1 : end]

    @staticmethod
    def key_allowed(key: str, scoped: frozenset[str]) -> bool:
        if key in scoped:
            return True
        return any(key == k or (k.endswith(":") and key.startswith(k)) for k in allowlist.DO_KEYS)

    def run(self) -> list[Violation]:
        self.check_allowlist()
        self.check_migrations()
        self.check_storage_keys()
        return self.violations


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[2], help="repository root")
    args = parser.parse_args(argv)
    violations = Checker(args.root).run()
    for v in violations:
        print(v, file=sys.stderr)
    if violations:
        print(f"schema check: {len(violations)} violation(s)", file=sys.stderr)
        return 1
    tables = len(allowlist.TABLES)
    print(f"schema check: clean ({tables} allow-listed tables, no content column, no unlisted storage key)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
