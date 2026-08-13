#!/usr/bin/env python3
"""Incremental maintenance tool for Obsidian content indexes."""

from __future__ import annotations

import argparse
import copy
import dataclasses
import datetime as dt
import fnmatch
import hashlib
import json
import os
import posixpath
import re
import shutil
import stat
import sys
import tempfile
import urllib.parse
from pathlib import Path, PurePosixPath
from typing import Any, Iterable


INDEX_FILENAME = "内容索引.md"
STATE_REL = ".obsidian/plugins/content-index-sync/runtime/state.json"
TODO_REL = ".obsidian/plugins/content-index-sync/runtime/TODO.md"
TASKS_REL = ".obsidian/plugins/content-index-sync/runtime/tasks.json"
BACKUPS_REL = ".obsidian/plugins/content-index-sync/runtime/backups"
LEGACY_STATE_REL = ".content-index/runtime/state.json"

BEGIN_TEMPLATE = "<!-- INDEX:BEGIN {name} -->"
END_TEMPLATE = "<!-- INDEX:END {name} -->"

TODO_MARKER = "INDEX_TODO"
REVIEW_MARKER = "INDEX_REVIEW"
MISSING_MARKER = "INDEX_MISSING"
MOVED_MARKER = "INDEX_MOVED?"
PRIVATE_MARKER = "INDEX_PRIVATE"
MAX_INDEX_ENTRIES = 4
MAX_NOTE_LIFT = 2
LARGE_TODO_RESET_LIMIT = 25
LARGE_TODO_RESET_RATIO = 0.1
KNOWN_MARKERS = (
    TODO_MARKER,
    REVIEW_MARKER,
    MISSING_MARKER,
    MOVED_MARKER,
    PRIVATE_MARKER,
)
TASK_STATUSES = {"todo", "review", "missing", "moved", "private"}

TECH_DIR_NAMES = {
    ".git",
    ".obsidian",
    ".trash",
    ".venv",
    "venv",
    "node_modules",
    "__pycache__",
    ".mypy_cache",
    ".pytest_cache",
    ".ruff_cache",
    ".cache",
    "dist",
    "build",
    "target",
}

NON_CONTENT_ROOTS = {
    "Private",
    "Assets",
    "Images",
    "Templates",
    "tests",
}

ENTRY_RE = re.compile(
    r"^(?P<indent>\s*)(?P<num>\d+)\.\s+"
    r"\[(?P<title>.*?)\]\((?P<link><[^>]*>|(?:\\\)|[^)])*)\)"
    r"\s*(?P<link_meta>[（(][^：:\n]*[）)])?\s*[：:]\s*(?P<summary>.*)$"
)
BULLET_RE = re.compile(
    r"^(?P<indent>\s*)[-*+]\s+"
    r"\[(?P<title>.*?)\]\((?P<link><[^>]*>|(?:\\\)|[^)])*)\)"
    r"\s*(?P<link_meta>[（(][^：:\n]*[）)])?\s*[：:]\s*(?P<summary>.*)$"
)


@dataclasses.dataclass
class IgnorePattern:
    pattern: str
    negated: bool
    anchored: bool
    dir_only: bool


class GitignoreMatcher:
    def __init__(self, patterns: list[IgnorePattern]) -> None:
        self.patterns = patterns

    @classmethod
    def from_file(cls, path: Path) -> "GitignoreMatcher":
        patterns: list[IgnorePattern] = []
        if not path.exists():
            return cls(patterns)
        for raw_line in path.read_text(encoding="utf-8", errors="replace").splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#"):
                continue
            negated = line.startswith("!")
            if negated:
                line = line[1:]
            anchored = line.startswith("/")
            if anchored:
                line = line[1:]
            dir_only = line.endswith("/")
            if dir_only:
                line = line[:-1]
            if line:
                patterns.append(
                    IgnorePattern(
                        pattern=line.replace("\\", "/"),
                        negated=negated,
                        anchored=anchored,
                        dir_only=dir_only,
                    )
                )
        return cls(patterns)

    def is_ignored(self, rel: str, is_dir: bool = False) -> bool:
        rel = normalize_rel_string(rel)
        ignored = False
        for pat in self.patterns:
            if pat.dir_only and not is_dir and not rel.startswith(pat.pattern.rstrip("/") + "/"):
                continue
            if self._matches(pat, rel, is_dir):
                ignored = not pat.negated
        return ignored

    def _matches(self, pat: IgnorePattern, rel: str, is_dir: bool) -> bool:
        pattern = pat.pattern
        if not pattern:
            return False

        if "/" not in pattern:
            parts = rel.split("/")
            if any(fnmatch.fnmatchcase(part, pattern) for part in parts):
                return True
            return False

        if pat.anchored:
            return self._path_matches(pattern, rel, is_dir)

        if self._path_matches(pattern, rel, is_dir):
            return True
        suffix = "/" + rel
        return fnmatch.fnmatchcase(suffix, "*/" + pattern) or suffix.startswith("*/" + pattern + "/")

    def _path_matches(self, pattern: str, rel: str, is_dir: bool) -> bool:
        if fnmatch.fnmatchcase(rel, pattern):
            return True
        if rel == pattern:
            return True
        if rel.startswith(pattern.rstrip("/") + "/"):
            return True
        if is_dir and fnmatch.fnmatchcase(rel + "/", pattern.rstrip("/") + "/"):
            return True
        return False


@dataclasses.dataclass
class FileRecord:
    rel: str
    hash: str
    size: int
    mtime_ns: int
    owner_index: str
    file_status: str = "present"
    summary_status: str = "todo"
    summary: str = TODO_MARKER
    title: str | None = None
    previous_path: str | None = None
    first_seen_at: str | None = None
    task_changed_at: str | None = None
    last_seen: str | None = None

    def to_json(self) -> dict[str, Any]:
        data = dataclasses.asdict(self)
        return {k: v for k, v in data.items() if v is not None}


@dataclasses.dataclass
class IndexEntry:
    index_rel: str
    target_rel: str
    title: str
    summary: str
    kind: str
    line_no: int
    link_meta: str = ""


@dataclasses.dataclass
class IndexTopology:
    selected_indexes: set[str]
    owner_by_note: dict[str, str]
    children_by_index: dict[str, list[str]]
    meta_by_index: dict[str, dict[str, Any]]
    candidates: set[str]


@dataclasses.dataclass
class Plan:
    root: Path
    state_path: Path
    scope_rel: str
    old_state: dict[str, Any]
    files: dict[str, FileRecord]
    indexes: dict[str, dict[str, Any]]
    parsed_note_entries: dict[str, list[IndexEntry]]
    parsed_child_entries: dict[str, list[IndexEntry]]
    actual_index_paths: set[str]
    index_paths: set[str]
    new_files: set[str]
    changed_files: set[str]
    missing_files: set[str]
    moved_files: dict[str, str]
    pruned_missing: set[str]
    index_text_updates: dict[str, str]
    index_creates: set[str]
    warnings: list[str]
    event_renames: dict[str, str] = dataclasses.field(default_factory=dict)
    index_candidates: set[str] = dataclasses.field(default_factory=set)
    excluded_dirs: tuple[str, ...] = ()
    index_deletes: set[str] = dataclasses.field(default_factory=set)
    excluded_note_entries: set[tuple[str, str]] = dataclasses.field(default_factory=set)
    excluded_child_entries: set[tuple[str, str]] = dataclasses.field(default_factory=set)
    excluded_state_files: set[str] = dataclasses.field(default_factory=set)


def now_iso() -> str:
    return dt.datetime.now().astimezone().isoformat(timespec="seconds")


def today_iso() -> str:
    return dt.date.today().isoformat()


def normalize_rel_string(rel: str) -> str:
    rel = rel.replace("\\", "/")
    rel = posixpath.normpath(rel)
    return "" if rel == "." else rel


def rel_to_path(root: Path, rel: str) -> Path:
    target = (root / Path(rel.replace("/", os.sep))).resolve(strict=False)
    root_resolved = root.resolve(strict=False)
    try:
        target.relative_to(root_resolved)
    except ValueError as exc:
        raise ValueError(f"path escapes vault root: {rel}") from exc
    return target


def path_to_rel(root: Path, path: Path) -> str:
    return path.resolve(strict=False).relative_to(root.resolve(strict=False)).as_posix()


def parent_rel(rel: str) -> str:
    parent = PurePosixPath(rel).parent
    return "" if str(parent) == "." else str(parent)


def index_rel_for_dir(dir_rel: str) -> str:
    return INDEX_FILENAME if not dir_rel else f"{dir_rel}/{INDEX_FILENAME}"


def dir_rel_for_index(index_rel: str) -> str:
    return parent_rel(index_rel)


def is_reparse_or_symlink(path: Path) -> bool:
    try:
        st = path.stat(follow_symlinks=False)
    except OSError:
        return True
    if path.is_symlink():
        return True
    attrs = getattr(st, "st_file_attributes", 0)
    return bool(attrs & getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0))


def is_under_scope(rel: str, scope_rel: str) -> bool:
    rel = normalize_rel_string(rel)
    scope_rel = normalize_rel_string(scope_rel)
    if not scope_rel:
        return True
    return rel == scope_rel or rel.startswith(scope_rel.rstrip("/") + "/")


def normalize_excluded_dirs(root: Path, values: Iterable[str]) -> tuple[str, ...]:
    normalized: list[str] = []
    for value in values:
        rel = normalize_rel_string(value)
        if not rel:
            raise ValueError("--exclude cannot be the vault root")
        path = rel_to_path(root, rel)
        if not path.is_dir():
            raise ValueError(f"excluded folder does not exist: {rel}")
        if any(is_under_scope(rel, existing) for existing in normalized):
            continue
        normalized = [existing for existing in normalized if not is_under_scope(existing, rel)]
        normalized.append(rel)
    return tuple(sorted(normalized, key=lambda value: (value.casefold(), value)))


def is_excluded(rel: str, excluded_dirs: Iterable[str]) -> bool:
    return any(is_under_scope(rel, excluded_dir) for excluded_dir in excluded_dirs)


def index_is_under_scope(index_rel: str, scope_rel: str) -> bool:
    return is_under_scope(dir_rel_for_index(index_rel), scope_rel)


def should_skip_parts(parts: tuple[str, ...]) -> bool:
    if not parts:
        return False
    if parts[0] in NON_CONTENT_ROOTS:
        return True
    return any(part in TECH_DIR_NAMES for part in parts)


def find_vault_root(start: Path) -> Path:
    current = start.resolve(strict=False)
    for candidate in (current, *current.parents):
        if (candidate / ".git").exists():
            return candidate
    return current


def load_state(path: Path) -> dict[str, Any]:
    if not path.exists():
        return {"version": 1, "files": {}, "indexes": {}}
    return json.loads(path.read_text(encoding="utf-8"))


def write_json_atomic(path: Path, data: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(data, ensure_ascii=False, indent=2, sort_keys=True) + "\n"
    write_text_atomic(path, text)


def write_text_atomic(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=path.name + ".", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(text)
        os.replace(tmp_name, path)
    except BaseException:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def iter_markdown_files(
    root: Path,
    scope_rel: str = "",
    *,
    include_indexes: bool = False,
    include_gitignored: bool = False,
    gitignore: GitignoreMatcher | None = None,
) -> Iterable[Path]:
    start = rel_to_path(root, scope_rel) if scope_rel else root
    if not start.exists():
        return
    stack = [start]
    root_resolved = root.resolve(strict=False)
    while stack:
        directory = stack.pop()
        try:
            entries = sorted(os.scandir(directory), key=lambda item: item.name.lower())
        except OSError:
            continue
        for entry in entries:
            path = Path(entry.path)
            try:
                rel = path.resolve(strict=False).relative_to(root_resolved).as_posix()
            except ValueError:
                continue
            parts = tuple(PurePosixPath(rel).parts)
            if entry.is_dir(follow_symlinks=False):
                if is_reparse_or_symlink(path):
                    continue
                if should_skip_parts(parts):
                    continue
                if rel and (path / ".git").exists():
                    continue
                if gitignore and not include_gitignored and gitignore.is_ignored(rel, is_dir=True):
                    continue
                stack.append(path)
                continue
            if not entry.is_file(follow_symlinks=False):
                continue
            if path.suffix.lower() != ".md":
                continue
            if should_skip_parts(parts[:-1]):
                continue
            if not include_indexes and path.name == INDEX_FILENAME:
                continue
            if gitignore and not include_gitignored and gitignore.is_ignored(rel, is_dir=False):
                continue
            yield path


def collect_current_files(
    root: Path,
    old_state: dict[str, Any],
    scope_rel: str,
    include_gitignored: bool,
) -> dict[str, FileRecord]:
    gitignore = GitignoreMatcher.from_file(root / ".gitignore")
    old_files = old_state.get("files", {})
    records: dict[str, FileRecord] = {}
    for path in iter_markdown_files(
        root,
        scope_rel,
        include_indexes=False,
        include_gitignored=include_gitignored,
        gitignore=gitignore,
    ):
        rel = path_to_rel(root, path)
        st = path.stat()
        old = old_files.get(rel, {})
        if (
            old.get("size") == st.st_size
            and old.get("mtime_ns") == st.st_mtime_ns
            and old.get("hash")
        ):
            digest = old["hash"]
        else:
            digest = sha256_file(path)
        records[rel] = FileRecord(
            rel=rel,
            hash=digest,
            size=st.st_size,
            mtime_ns=st.st_mtime_ns,
            owner_index="",
            last_seen=today_iso(),
        )
    return records


def collect_index_paths(
    root: Path,
    scope_rel: str,
    include_gitignored: bool,
) -> set[str]:
    gitignore = GitignoreMatcher.from_file(root / ".gitignore")
    paths = set()
    for path in iter_markdown_files(
        root,
        scope_rel,
        include_indexes=True,
        include_gitignored=include_gitignored,
        gitignore=gitignore,
    ):
        if path.name == INDEX_FILENAME:
            paths.add(path_to_rel(root, path))
    return paths


def collect_note_paths(
    root: Path,
    *,
    include_gitignored: bool,
) -> set[str]:
    gitignore = GitignoreMatcher.from_file(root / ".gitignore")
    return {
        path_to_rel(root, path)
        for path in iter_markdown_files(
            root,
            include_indexes=False,
            include_gitignored=include_gitignored,
            gitignore=gitignore,
        )
    }


def ancestor_dirs(dir_rel: str) -> Iterable[str]:
    current = normalize_rel_string(dir_rel)
    while True:
        yield current
        if not current:
            return
        current = parent_rel(current)


def directory_depth(dir_rel: str) -> int:
    normalized = normalize_rel_string(dir_rel)
    return len(PurePosixPath(normalized).parts) if normalized else 0


def note_lift(note_rel: str, index_rel: str) -> int:
    note_dir = parent_rel(note_rel)
    index_dir = dir_rel_for_index(index_rel)
    if not is_under_scope(note_dir, index_dir):
        raise ValueError(f"index is not an ancestor of note: {index_rel} -> {note_rel}")
    return directory_depth(note_dir) - directory_depth(index_dir)


def build_index_topology(
    note_paths: set[str],
    actual_index_paths: set[str],
    *,
    max_entries: int = MAX_INDEX_ENTRIES,
    max_note_lift: int = MAX_NOTE_LIFT,
) -> IndexTopology:
    if max_entries < 1:
        raise ValueError("max_entries must be at least 1")
    if max_note_lift < 0:
        raise ValueError("max_note_lift must be non-negative")

    direct_notes_by_dir: dict[str, list[str]] = {}
    content_dirs = {""}
    for note_rel in sorted(note_paths):
        dir_rel = parent_rel(note_rel)
        direct_notes_by_dir.setdefault(dir_rel, []).append(note_rel)
        content_dirs.update(ancestor_dirs(dir_rel))
    for index_rel in sorted(actual_index_paths):
        content_dirs.update(ancestor_dirs(dir_rel_for_index(index_rel)))

    children_by_dir: dict[str, list[str]] = {dir_rel: [] for dir_rel in content_dirs}
    for dir_rel in sorted(content_dirs):
        if dir_rel:
            children_by_dir.setdefault(parent_rel(dir_rel), []).append(dir_rel)

    selected_indexes: set[str] = set()
    owner_by_note: dict[str, str] = {}
    children_by_index: dict[str, list[str]] = {}
    meta_by_index: dict[str, dict[str, Any]] = {}
    frontier_notes: dict[str, list[str]] = {}
    frontier_indexes: dict[str, list[str]] = {}

    ordered_dirs = sorted(
        content_dirs,
        key=lambda value: (-len(PurePosixPath(value).parts), value.casefold(), value),
    )
    for dir_rel in ordered_dirs:
        loose_notes = list(direct_notes_by_dir.get(dir_rel, []))
        child_indexes: list[str] = []
        for child_dir in children_by_dir.get(dir_rel, []):
            loose_notes.extend(frontier_notes[child_dir])
            child_indexes.extend(frontier_indexes[child_dir])

        loose_notes = sorted(set(loose_notes), key=sort_key)
        child_indexes = sorted(set(child_indexes), key=sort_key)
        index_rel = index_rel_for_dir(dir_rel)
        projected_entry_count = len(loose_notes) + len(child_indexes)
        is_existing = index_rel in actual_index_paths
        is_root = not dir_rel
        lift_limit_reached = bool(dir_rel) and any(
            note_lift(note_rel, index_rel) >= max_note_lift for note_rel in loose_notes
        )
        entry_limit_exceeded = projected_entry_count > max_entries
        selection_reasons = []
        if is_root:
            selection_reasons.append("root")
        if is_existing:
            selection_reasons.append("existing")
        if lift_limit_reached:
            selection_reasons.append("lift_limit")
        if entry_limit_exceeded:
            selection_reasons.append("entry_limit_exceeded")
        should_select = bool(selection_reasons)

        if not should_select:
            frontier_notes[dir_rel] = loose_notes
            frontier_indexes[dir_rel] = child_indexes
            continue

        selected_indexes.add(index_rel)
        children_by_index[index_rel] = child_indexes
        for note_rel in loose_notes:
            owner_by_note[note_rel] = index_rel
        meta_by_index[index_rel] = {
            "scope": dir_rel,
            "owner_kind": "parent" if child_indexes else "leaf",
            "managed_blocks": ["children", "notes"],
            "direct_note_count": len(direct_notes_by_dir.get(dir_rel, [])),
            "managed_note_count": len(loose_notes),
            "child_count": len(child_indexes),
            "projected_entry_count": projected_entry_count,
            "selection_reasons": selection_reasons,
            "max_note_lift": max_note_lift,
            "max_managed_note_lift": max(
                (note_lift(note_rel, index_rel) for note_rel in loose_notes),
                default=0,
            ),
            "children": child_indexes,
        }
        frontier_notes[dir_rel] = []
        frontier_indexes[dir_rel] = [index_rel]

    if set(owner_by_note) != note_paths:
        missing = sorted(note_paths - set(owner_by_note))
        raise RuntimeError(f"topology left notes without an owner: {missing[:5]}")
    lift_violations = sorted(
        note_rel
        for note_rel, index_rel in owner_by_note.items()
        if note_lift(note_rel, index_rel) > max_note_lift
    )
    if lift_violations:
        raise RuntimeError(f"topology exceeded note lift limit: {lift_violations[:5]}")

    return IndexTopology(
        selected_indexes=selected_indexes,
        owner_by_note=owner_by_note,
        children_by_index=children_by_index,
        meta_by_index=meta_by_index,
        candidates=selected_indexes - actual_index_paths,
    )


def strip_link_wrapper(link: str) -> str:
    link = link.strip()
    if link.startswith("<") and link.endswith(">"):
        link = link[1:-1]
    return link


def resolve_markdown_link(index_rel: str, link: str) -> str | None:
    raw_link = link.strip()
    angle_wrapped = raw_link.startswith("<") and raw_link.endswith(">")
    link = strip_link_wrapper(raw_link)
    if not link or "://" in link or (link.startswith("#") and not angle_wrapped):
        return None
    if not angle_wrapped:
        link = link.split("#", 1)[0]
    link = urllib.parse.unquote(link)
    link = link.replace("\\", "/")
    base = parent_rel(index_rel)
    joined = posixpath.normpath(posixpath.join(base or ".", link))
    if joined == "." or joined.startswith("../"):
        return None
    return normalize_rel_string(joined)


def parse_index_entries(root: Path, index_rel: str) -> tuple[list[IndexEntry], list[IndexEntry]]:
    path = rel_to_path(root, index_rel)
    if not path.exists():
        return [], []
    text = path.read_text(encoding="utf-8", errors="replace")
    note_entries: list[IndexEntry] = []
    child_entries: list[IndexEntry] = []
    for line_no, line in enumerate(text.splitlines(), start=1):
        match = ENTRY_RE.match(line)
        kind = "note"
        if not match:
            match = BULLET_RE.match(line)
            kind = "child"
        if not match:
            continue
        target_rel = resolve_markdown_link(index_rel, match.group("link"))
        if target_rel is None:
            continue
        if PurePosixPath(target_rel).name == INDEX_FILENAME:
            kind = "child"
        entry = IndexEntry(
            index_rel=index_rel,
            target_rel=target_rel,
            title=match.group("title").replace(r"\]", "]").replace(r"\[", "["),
            summary=match.group("summary").strip(),
            kind=kind,
            line_no=line_no,
            link_meta=(match.group("link_meta") or "").strip(),
        )
        if kind == "child":
            child_entries.append(entry)
        else:
            note_entries.append(entry)
    return note_entries, child_entries


def parse_all_index_entries(
    root: Path,
    index_paths: Iterable[str],
) -> tuple[dict[str, list[IndexEntry]], dict[str, list[IndexEntry]]]:
    note_entries: dict[str, list[IndexEntry]] = {}
    child_entries: dict[str, list[IndexEntry]] = {}
    for index_rel in sorted(index_paths):
        notes, children = parse_index_entries(root, index_rel)
        for entry in notes:
            note_entries.setdefault(entry.target_rel, []).append(entry)
        for entry in children:
            child_entries.setdefault(entry.target_rel, []).append(entry)
    return note_entries, child_entries


def summary_status(summary: str) -> str:
    for marker in KNOWN_MARKERS:
        if marker in summary:
            return {
                TODO_MARKER: "todo",
                REVIEW_MARKER: "review",
                MISSING_MARKER: "missing",
                MOVED_MARKER: "moved",
                PRIVATE_MARKER: "private",
            }[marker]
    return "done" if summary.strip() else "todo"


def add_marker(marker: str, summary: str | None) -> str:
    summary = (summary or "").strip()
    for existing in KNOWN_MARKERS:
        if summary == existing:
            summary = ""
            break
        if summary.startswith(existing + "：") or summary.startswith(existing + ":"):
            summary = summary.split("：", 1)[-1] if "：" in summary else summary.split(":", 1)[-1]
            summary = summary.strip()
            break
    if not summary:
        return marker
    return f"{marker}：{summary}"


def remove_leading_marker(marker: str, summary: str | None) -> str:
    summary = (summary or "").strip()
    if summary == marker:
        return ""
    for prefix in (f"{marker}：", f"{marker}:"):
        if summary.startswith(prefix):
            return summary[len(prefix) :].strip()
    return summary


def task_time(record: FileRecord) -> str:
    return record.task_changed_at or record.first_seen_at or record.last_seen or ""


def task_time_value(record: FileRecord) -> float:
    value = task_time(record)
    if not value:
        return 0
    try:
        parsed = dt.datetime.fromisoformat(value)
    except ValueError:
        return 0
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=dt.timezone.utc)
    return parsed.timestamp()


def sort_task_records(records: list[FileRecord]) -> None:
    records.sort(key=lambda record: (record.summary_status, record.owner_index, record.rel))
    records.sort(key=task_time_value, reverse=True)


def first_entry(entries: dict[str, list[IndexEntry]], rel: str) -> IndexEntry | None:
    values = entries.get(rel)
    return values[0] if values else None


def first_entry_in_index(entries: dict[str, list[IndexEntry]], rel: str, index_rel: str) -> IndexEntry | None:
    for entry in entries.get(rel, []):
        if entry.index_rel == index_rel:
            return entry
    return first_entry(entries, rel)


def entries_in_index(entries: dict[str, list[IndexEntry]], index_rel: str) -> list[IndexEntry]:
    return [entry for values in entries.values() for entry in values if entry.index_rel == index_rel]


def detect_unique_moves(
    old_files: dict[str, Any],
    current_files: dict[str, FileRecord],
    missing: set[str],
    new: set[str],
) -> dict[str, str]:
    by_hash_missing: dict[str, list[str]] = {}
    by_hash_new: dict[str, list[str]] = {}
    for rel in missing:
        digest = old_files.get(rel, {}).get("hash")
        if digest:
            by_hash_missing.setdefault(digest, []).append(rel)
    for rel in new:
        digest = current_files[rel].hash
        by_hash_new.setdefault(digest, []).append(rel)
    moves: dict[str, str] = {}
    for digest, old_paths in by_hash_missing.items():
        new_paths = by_hash_new.get(digest, [])
        if len(old_paths) == 1 and len(new_paths) == 1:
            moves[old_paths[0]] = new_paths[0]
    return moves


def normalize_rename_events(root: Path, raw_events: Iterable[str]) -> list[tuple[str, str]]:
    events: list[tuple[str, str]] = []
    for raw in raw_events:
        try:
            event = json.loads(raw)
        except json.JSONDecodeError as exc:
            raise ValueError(f"invalid rename event JSON: {exc.msg}") from exc
        if not isinstance(event, dict):
            raise ValueError("rename event must be a JSON object")
        old_value = event.get("old_path")
        new_value = event.get("new_path")
        if not isinstance(old_value, str) or not isinstance(new_value, str):
            raise ValueError("rename event requires string old_path and new_path")
        old_rel = normalize_rel_string(old_value)
        new_rel = normalize_rel_string(new_value)
        if not old_rel or not new_rel or old_rel == new_rel:
            raise ValueError("rename event paths must be distinct non-empty vault-relative paths")
        if not old_rel.lower().endswith(".md") or not new_rel.lower().endswith(".md"):
            raise ValueError("rename event paths must reference Markdown files")
        if PurePosixPath(old_rel).name == INDEX_FILENAME or PurePosixPath(new_rel).name == INDEX_FILENAME:
            raise ValueError("rename event cannot reference an index file")
        rel_to_path(root, old_rel)
        rel_to_path(root, new_rel)
        events.append((old_rel, new_rel))
    return events


def apply_rename_events(
    old_files: dict[str, Any],
    parsed_note_entries: dict[str, list[IndexEntry]],
    rename_events: Iterable[tuple[str, str]],
) -> tuple[dict[str, Any], dict[str, list[IndexEntry]], dict[str, str]]:
    effective_old_files = {rel: dict(record) for rel, record in old_files.items()}
    effective_entries = {rel: list(entries) for rel, entries in parsed_note_entries.items()}
    applied: dict[str, str] = {}

    for old_rel, new_rel in rename_events:
        record = effective_old_files.pop(old_rel, None)
        if record is None:
            entries = effective_entries.get(old_rel, [])
            if not entries:
                continue
            entry = entries[0]
            record = {
                "rel": old_rel,
                "hash": "",
                "size": 0,
                "mtime_ns": 0,
                "owner_index": entry.index_rel,
                "file_status": "present",
                "summary_status": summary_status(entry.summary),
                "summary": entry.summary,
                "title": entry.title,
            }
        if new_rel in effective_old_files:
            raise ValueError(f"rename event conflicts with tracked target path: {new_rel}")
        record["rel"] = new_rel
        record["previous_path"] = old_rel
        effective_old_files[new_rel] = record

        entries = effective_entries.pop(old_rel, [])
        if entries:
            effective_entries.setdefault(new_rel, []).extend(
                dataclasses.replace(entry, target_rel=new_rel) for entry in entries
            )
        applied[old_rel] = new_rel

    return effective_old_files, effective_entries, applied


def build_plan(
    root: Path,
    state_path: Path,
    scope_rel: str = "",
    *,
    include_gitignored: bool = False,
    migrate: bool = False,
    create_indexes: bool = True,
    prune_missing: bool = False,
    prune_missing_paths: set[str] | None = None,
    excluded_dirs: tuple[str, ...] = (),
    rename_events: Iterable[tuple[str, str]] = (),
) -> Plan:
    old_state = load_state(state_path)
    persisted_old_files: dict[str, Any] = old_state.get("files", {})
    all_index_paths = collect_index_paths(root, "", include_gitignored)
    index_deletes = {
        index_rel
        for index_rel in all_index_paths
        if is_excluded(dir_rel_for_index(index_rel), excluded_dirs)
    }
    actual_index_paths = all_index_paths - index_deletes
    all_note_paths = {
        rel
        for rel in collect_note_paths(root, include_gitignored=include_gitignored)
        if not is_excluded(rel, excluded_dirs)
    }
    topology = build_index_topology(all_note_paths, actual_index_paths)
    all_current_files = collect_current_files(root, old_state, scope_rel, include_gitignored)
    excluded_current_files = {
        rel: record
        for rel, record in all_current_files.items()
        if is_excluded(rel, excluded_dirs)
    }
    current_files = {
        rel: record
        for rel, record in all_current_files.items()
        if not is_excluded(rel, excluded_dirs)
    }
    parsed_note_entries, parsed_child_entries = parse_all_index_entries(root, actual_index_paths)
    old_files, parsed_note_entries, event_renames = apply_rename_events(
        persisted_old_files,
        parsed_note_entries,
        rename_events,
    )
    scoped_old = {
        rel
        for rel in old_files
        if is_under_scope(rel, scope_rel) and not is_excluded(rel, excluded_dirs)
    }
    excluded_moved_old_paths = set(
        detect_unique_moves(
            old_files,
            excluded_current_files,
            scoped_old,
            set(excluded_current_files),
        )
    )
    all_parsed_note_entries, all_parsed_child_entries = parse_all_index_entries(root, all_index_paths)
    excluded_note_entries = {
        (entry.index_rel, entry.target_rel)
        for entries in all_parsed_note_entries.values()
        for entry in entries
        if entry.index_rel not in index_deletes
        and (is_excluded(entry.target_rel, excluded_dirs) or entry.target_rel in excluded_moved_old_paths)
    }
    excluded_child_entries = {
        (entry.index_rel, entry.target_rel)
        for entries in all_parsed_child_entries.values()
        for entry in entries
        if entry.index_rel not in index_deletes
        and is_excluded(dir_rel_for_index(entry.target_rel), excluded_dirs)
    }
    excluded_state_files = {
        rel
        for rel in persisted_old_files
        if is_excluded(rel, excluded_dirs) or rel in excluded_moved_old_paths
    }
    current_paths = set(current_files)
    indexed_current = set(parsed_note_entries) & current_paths

    if old_files:
        new_files = current_paths - set(old_files) - indexed_current
        missing_files = scoped_old - current_paths - excluded_moved_old_paths
        changed_files = {
            rel
            for rel in current_paths & set(old_files)
            if old_files[rel].get("hash") != current_files[rel].hash
        }
    else:
        new_files = current_paths - indexed_current
        missing_files = set()
        changed_files = set()

    # Obsidian can update an existing index link to the destination before this
    # engine runs. Such a destination is already in parsed_note_entries, so it
    # is not a "new" file even though the state still has only its old path.
    # Consider every untracked current path here; exact one-to-one hashes keep
    # the automatic move decision limited to an unambiguous pure relocation.
    # A path that remains in state only as missing is not a live identity. It
    # can be the destination of a later pure move after an interrupted or
    # previously incomplete sync, so keep it eligible for hash matching.
    tracked_present_paths = {
        rel for rel, record in old_files.items() if record.get("file_status") != "missing"
    }
    move_destinations = current_paths - tracked_present_paths
    detected_moves = detect_unique_moves(old_files, current_files, missing_files, move_destinations)
    for old_rel, new_rel in detected_moves.items():
        missing_files.discard(old_rel)
        new_files.discard(new_rel)
    moved_files = {**event_renames, **detected_moves}
    event_previous_paths = {new_rel: old_rel for old_rel, new_rel in event_renames.items()}
    requested_prune_missing = {normalize_rel_string(rel) for rel in (prune_missing_paths or set())}
    pruned_missing = set(missing_files) if prune_missing else missing_files & requested_prune_missing

    files: dict[str, FileRecord] = {}
    run_at = now_iso()
    today = today_iso()
    for rel, current in current_files.items():
        old_rel = next((old for old, new in detected_moves.items() if new == rel), None)
        old = old_files.get(old_rel or rel, {})
        old_status = old.get("summary_status")
        existing = first_entry(parsed_note_entries, rel)
        old_existing = first_entry(parsed_note_entries, old_rel) if old_rel else None
        summary = (
            existing.summary
            if existing
            else old_existing.summary
            if old_existing
            else old.get("summary")
            or TODO_MARKER
        )
        title = existing.title if existing else old_existing.title if old_existing else None
        status = summary_status(summary)
        recovered_missing = status == "missing" or old_status == "missing"
        if recovered_missing:
            summary = remove_leading_marker(MISSING_MARKER, summary)
            status = summary_status(summary)
        if rel in new_files:
            status = "todo"
            summary = TODO_MARKER
        elif old_rel:
            if old_status != "missing":
                status = old.get("summary_status", status)
        elif rel in changed_files:
            status = status if status in {"todo", "review"} else "review"
        elif existing:
            status = summary_status(summary)
        elif old.get("summary_status"):
            if old_status != "missing":
                status = old_status

        if status == "todo":
            summary = TODO_MARKER if summary_status(summary) != "done" else summary
            if summary_status(summary) == "done":
                status = "done"
        elif status == "review":
            summary = add_marker(REVIEW_MARKER, summary)
        elif status == "missing":
            summary = add_marker(MISSING_MARKER, summary)
        elif status == "moved":
            summary = add_marker(MOVED_MARKER, summary)

        first_seen_at = old.get("first_seen_at") or old.get("last_seen") or run_at
        old_task_changed_at = old.get("task_changed_at") or old.get("last_seen")
        if status in TASK_STATUSES:
            if rel in new_files or old_rel or rel in changed_files or old_status != status:
                task_changed_at = run_at
            else:
                task_changed_at = old_task_changed_at or first_seen_at
        else:
            task_changed_at = old_task_changed_at

        files[rel] = FileRecord(
            rel=rel,
            hash=current.hash,
            size=current.size,
            mtime_ns=current.mtime_ns,
            owner_index=topology.owner_by_note[rel],
            file_status="present",
            summary_status=status,
            summary=summary,
            title=title,
            previous_path=old_rel or event_previous_paths.get(rel),
            first_seen_at=first_seen_at,
            task_changed_at=task_changed_at,
            last_seen=today,
        )

    for rel in sorted(missing_files):
        if rel in pruned_missing:
            continue
        old = old_files.get(rel, {})
        old_status = old.get("summary_status")
        existing = first_entry(parsed_note_entries, rel)
        summary = existing.summary if existing else old.get("summary") or TODO_MARKER
        title = existing.title if existing else old.get("title")
        first_seen_at = old.get("first_seen_at") or old.get("last_seen")
        old_task_changed_at = old.get("task_changed_at") or old.get("last_seen")
        task_changed_at = old_task_changed_at if old_status == "missing" and old_task_changed_at else run_at
        files[rel] = FileRecord(
            rel=rel,
            hash=old.get("hash", ""),
            size=int(old.get("size", 0) or 0),
            mtime_ns=int(old.get("mtime_ns", 0) or 0),
            owner_index=existing.index_rel if existing else old.get("owner_index") or INDEX_FILENAME,
            file_status="missing",
            summary_status="missing",
            summary=add_marker(MISSING_MARKER, summary),
            title=title,
            previous_path=event_previous_paths.get(rel),
            first_seen_at=first_seen_at,
            task_changed_at=task_changed_at,
            last_seen=old.get("last_seen"),
        )

    indexes = build_index_state(files, topology)
    pruned_missing_by_index: dict[str, set[str]] = {}
    for rel in pruned_missing:
        old = old_files.get(rel, {})
        existing = first_entry(parsed_note_entries, rel)
        owner = existing.index_rel if existing else old.get("owner_index") or INDEX_FILENAME
        pruned_missing_by_index.setdefault(owner, set()).add(rel)
        if owner in indexes:
            indexes.setdefault(
                owner,
                {
                    "scope": dir_rel_for_index(owner),
                    "owner_kind": "leaf",
                    "managed_blocks": ["children", "notes"],
                    "direct_note_count": 0,
                    "child_count": 0,
                    "children": [],
                },
            )
    writable_index_paths = {
        rel for rel in actual_index_paths if index_is_under_scope(rel, scope_rel)
    }
    index_candidates = {
        rel for rel in topology.candidates if index_is_under_scope(rel, scope_rel)
    }
    if create_indexes:
        writable_index_paths |= index_candidates
    index_text_updates, index_creates, warnings = build_index_updates(
        root,
        files,
        indexes,
        writable_index_paths,
        parsed_note_entries,
        parsed_child_entries,
        migrate=migrate,
        create_indexes=create_indexes,
        pruned_missing_by_index=pruned_missing_by_index,
        selected_index_paths=topology.selected_indexes,
        excluded_note_targets={target for _owner, target in excluded_note_entries},
        excluded_child_targets={target for _owner, target in excluded_child_entries},
    )

    return Plan(
        root=root,
        state_path=state_path,
        scope_rel=scope_rel,
        old_state=old_state,
        files=files,
        indexes=indexes,
        parsed_note_entries=parsed_note_entries,
        parsed_child_entries=parsed_child_entries,
        actual_index_paths=actual_index_paths,
        index_paths=writable_index_paths,
        new_files=new_files,
        changed_files=changed_files,
        missing_files=missing_files,
        moved_files=moved_files,
        pruned_missing=pruned_missing,
        index_text_updates=index_text_updates,
        index_creates=index_creates,
        warnings=warnings,
        event_renames=event_renames,
        index_candidates=index_candidates,
        excluded_dirs=excluded_dirs,
        index_deletes=index_deletes,
        excluded_note_entries=excluded_note_entries,
        excluded_child_entries=excluded_child_entries,
        excluded_state_files=excluded_state_files,
    )


def build_index_state(
    files: dict[str, FileRecord],
    topology: IndexTopology,
) -> dict[str, dict[str, Any]]:
    indexes = {
        index_rel: dict(meta)
        for index_rel, meta in topology.meta_by_index.items()
    }
    for record in files.values():
        indexes.setdefault(
            record.owner_index,
            {
                "scope": dir_rel_for_index(record.owner_index),
                "owner_kind": "leaf",
                "managed_blocks": ["children", "notes"],
                "direct_note_count": 0,
                "child_count": 0,
                "children": [],
            },
        )
    return indexes


def build_index_updates(
    root: Path,
    files: dict[str, FileRecord],
    indexes: dict[str, dict[str, Any]],
    index_paths: set[str],
    parsed_note_entries: dict[str, list[IndexEntry]],
    parsed_child_entries: dict[str, list[IndexEntry]],
    *,
    migrate: bool,
    create_indexes: bool,
    pruned_missing_by_index: dict[str, set[str]],
    selected_index_paths: set[str],
    excluded_note_targets: set[str],
    excluded_child_targets: set[str],
) -> tuple[dict[str, str], set[str], list[str]]:
    files_by_index: dict[str, list[FileRecord]] = {}
    for record in files.values():
        files_by_index.setdefault(record.owner_index, []).append(record)

    updates: dict[str, str] = {}
    creates: set[str] = set()
    warnings: list[str] = []
    for index_rel in sorted(index_paths):
        index_meta = indexes.get(index_rel)
        if index_meta is None:
            continue
        path = rel_to_path(root, index_rel)
        exists = path.exists()
        children = [child for child in index_meta.get("children", [])]
        notes = files_by_index.get(index_rel, [])
        child_dirs = [dir_rel_for_index(child) for child in children]
        descendant_note_targets = {
            record.rel
            for record in files.values()
            if any(is_under_scope(record.rel, child_dir) for child_dir in child_dirs)
        }

        if not exists:
            text = render_new_index(index_rel)
            creates.add(index_rel)
        else:
            text = path.read_text(encoding="utf-8", errors="replace")

        original_text = text
        if migrate:
            text = migrate_index_text(text)

        for block_name, desired_text in (
            (
                "children",
                render_children_block(
                    root,
                    index_rel,
                    children,
                    parsed_child_entries,
                    selected_index_paths=selected_index_paths,
                    excluded_child_targets=excluded_child_targets,
                ),
            ),
            ("notes", render_notes_block(index_rel, notes, parsed_note_entries)),
        ):
            if has_block(text, block_name):
                text = replace_block(text, block_name, desired_text)
            elif not exists or migrate:
                text = append_managed_section(text, block_name, desired_text)
            elif desired_text.strip():
                warnings.append(f"{index_rel}: missing managed block '{block_name}'")

        text = remove_unmanaged_duplicate_entries(
            text,
            index_rel,
            note_targets={record.rel for record in notes}
            | descendant_note_targets
            | pruned_missing_by_index.get(index_rel, set())
            | excluded_note_targets,
            child_targets=set(children) | excluded_child_targets,
        )

        if text != original_text:
            updates[index_rel] = text
    return updates, creates, warnings


def has_block(text: str, name: str) -> bool:
    return BEGIN_TEMPLATE.format(name=name) in text and END_TEMPLATE.format(name=name) in text


def replace_block(text: str, name: str, body: str) -> str:
    begin = re.escape(BEGIN_TEMPLATE.format(name=name))
    end = re.escape(END_TEMPLATE.format(name=name))
    pattern = re.compile(begin + r".*?" + end, re.DOTALL)
    replacement = managed_block(name, body)
    return pattern.sub(lambda _match: replacement, text, count=1)


def managed_block(name: str, body: str) -> str:
    begin = BEGIN_TEMPLATE.format(name=name)
    end = END_TEMPLATE.format(name=name)
    body = body.rstrip()
    if body:
        return f"{begin}\n{body}\n{end}"
    return f"{begin}\n{end}"


def append_managed_section(text: str, name: str, body: str) -> str:
    section_title = "子文件夹" if name == "children" else "笔记"
    text = text.rstrip()
    return f"{text}\n\n## {section_title}\n\n{managed_block(name, body)}\n"


def remove_unmanaged_duplicate_entries(
    text: str,
    index_rel: str,
    *,
    note_targets: set[str],
    child_targets: set[str],
) -> str:
    lines = text.splitlines()
    output: list[str] = []
    inside_managed = False
    changed = False

    for line in lines:
        if "<!-- INDEX:BEGIN " in line:
            inside_managed = True
            output.append(line)
            continue
        if "<!-- INDEX:END " in line:
            inside_managed = False
            output.append(line)
            continue
        if not inside_managed:
            entry = ENTRY_RE.match(line) or BULLET_RE.match(line)
            if entry:
                target = resolve_markdown_link(index_rel, entry.group("link"))
                if target in note_targets or target in child_targets:
                    changed = True
                    continue
        output.append(line)

    if not changed:
        return text
    collapsed: list[str] = []
    blank_count = 0
    for line in output:
        if line.strip():
            blank_count = 0
            collapsed.append(line)
        else:
            blank_count += 1
            if blank_count <= 2:
                collapsed.append(line)
    return "\n".join(collapsed) + ("\n" if text.endswith("\n") else "")


def render_new_index(index_rel: str) -> str:
    dir_rel = dir_rel_for_index(index_rel)
    title = "仓库内容索引" if not dir_rel else f"{PurePosixPath(dir_rel).name} 内容索引"
    return (
        f"# {title}\n\n"
        f"{TODO_MARKER}\n\n"
        "## 子文件夹\n\n"
        f"{managed_block('children', '')}\n\n"
        "## 笔记\n\n"
        f"{managed_block('notes', '')}\n"
    )


def render_children_block(
    root: Path,
    index_rel: str,
    child_index_rels: list[str],
    parsed_child_entries: dict[str, list[IndexEntry]],
    *,
    selected_index_paths: set[str] | None = None,
    excluded_child_targets: set[str] | None = None,
) -> str:
    lines = []
    excluded_child_targets = excluded_child_targets or set()
    existing_order = order_from_entry_list(entries_in_index(parsed_child_entries, index_rel))
    existing_targets = set(child_index_rels)
    for entry in entries_in_index(parsed_child_entries, index_rel):
        if entry.target_rel in existing_targets or entry.target_rel in excluded_child_targets:
            continue
        if (
            rel_to_path(root, entry.target_rel).exists()
            and (selected_index_paths is None or entry.target_rel not in selected_index_paths)
        ):
            child_index_rels.append(entry.target_rel)
            existing_targets.add(entry.target_rel)
    child_index_rels = sort_targets_with_existing_order(child_index_rels, existing_order)
    for child_index_rel in child_index_rels:
        existing = first_entry_in_index(parsed_child_entries, child_index_rel, index_rel)
        title = existing.title if existing else PurePosixPath(dir_rel_for_index(child_index_rel)).name
        summary = existing.summary if existing else TODO_MARKER
        link_meta = existing.link_meta if existing else ""
        link = format_link(relative_link(index_rel, child_index_rel))
        lines.append(f"- [{escape_title(title)}]({link}){link_meta}：{summary}")
    return "\n".join(lines)


def render_notes_block(
    index_rel: str,
    notes: list[FileRecord],
    parsed_note_entries: dict[str, list[IndexEntry]],
) -> str:
    existing_order = order_from_entries(parsed_note_entries)
    ordered_notes = sort_records_with_existing_order(notes, existing_order)
    index_dir = dir_rel_for_index(index_rel)
    notes_by_group: dict[str, list[FileRecord]] = {}
    for record in ordered_notes:
        note_dir = parent_rel(record.rel)
        group_rel = posixpath.relpath(note_dir or ".", start=index_dir or ".")
        group_rel = "" if group_rel == "." else normalize_rel_string(group_rel)
        notes_by_group.setdefault(group_rel, []).append(record)

    group_rels = list(notes_by_group)
    if "" in group_rels:
        group_rels.remove("")
        group_rels.insert(0, "")

    lines = []
    for group_rel in group_rels:
        group_notes = notes_by_group[group_rel]
        if group_rel or len(group_rels) > 1:
            if lines:
                lines.append("")
            group_title = "本目录" if not group_rel else " / ".join(PurePosixPath(group_rel).parts)
            lines.append(f"### {group_title}")
            lines.append("")
        for number, record in enumerate(group_notes, start=1):
            existing = first_entry(parsed_note_entries, record.rel)
            title = record.title or (existing.title if existing else PurePosixPath(record.rel).stem)
            summary = record.summary
            lines.append(
                f"{number}. [{escape_title(title)}]({format_link(relative_link(index_rel, record.rel))})：{summary}"
            )
    return "\n".join(lines)


def escape_title(title: str) -> str:
    return title.replace("[", r"\[").replace("]", r"\]")


def format_link(link: str) -> str:
    if any(char in link for char in " ()#"):
        return f"<{link}>"
    return link


def relative_link(index_rel: str, target_rel: str) -> str:
    base = dir_rel_for_index(index_rel) or "."
    rel = posixpath.relpath(target_rel, start=base)
    return rel.replace("\\", "/")


def order_from_entries(entries_by_target: dict[str, list[IndexEntry]]) -> dict[str, int]:
    return order_from_entry_list([entry for entries in entries_by_target.values() for entry in entries])


def order_from_entry_list(entries: list[IndexEntry]) -> dict[str, int]:
    order: dict[str, int] = {}
    for entry in entries:
        if entry.target_rel not in order:
            order[entry.target_rel] = entry.line_no
    return order


def sort_targets_with_existing_order(targets: list[str], existing_order: dict[str, int]) -> list[str]:
    return sorted(targets, key=lambda rel: (0, existing_order[rel]) if rel in existing_order else (1, sort_key(rel)))


def sort_records_with_existing_order(records: list[FileRecord], existing_order: dict[str, int]) -> list[FileRecord]:
    return sorted(records, key=lambda record: (0, existing_order[record.rel]) if record.rel in existing_order else (1, sort_key(record.rel)))


def sort_key(rel: str) -> tuple[str, str]:
    date = parse_date_from_path(rel)
    if date:
        return (f"{9999 - date.year:04d}-{12 - date.month:02d}-{31 - date.day:02d}", rel.lower())
    return ("9999-99-99", rel.lower())


def parse_date_from_path(rel: str) -> dt.date | None:
    stem = PurePosixPath(rel).stem
    candidates = [
        re.match(r"^(?P<y>20\d{2})[.\-_](?P<m>\d{1,2})[.\-_](?P<d>\d{1,2})$", stem),
        re.match(r"^(?P<y>\d{2})-(?P<m>\d{1,2})-(?P<d>\d{1,2})$", stem),
    ]
    for match in candidates:
        if not match:
            continue
        year = int(match.group("y"))
        if year < 100:
            year += 2000
        try:
            return dt.date(year, int(match.group("m")), int(match.group("d")))
        except ValueError:
            return None
    return None


def migrate_index_text(text: str) -> str:
    lines = text.splitlines()
    insertions: list[tuple[int, str]] = []

    if not has_block(text, "children"):
        child_range = find_largest_entry_range(lines, child=True)
        if child_range:
            start, end = child_range
            insertions.append((end, END_TEMPLATE.format(name="children")))
            insertions.append((start, BEGIN_TEMPLATE.format(name="children")))

    if not has_block(text, "notes"):
        note_range = find_largest_entry_range(lines, child=False)
        if note_range:
            start, end = note_range
            insertions.append((end, END_TEMPLATE.format(name="notes")))
            insertions.append((start, BEGIN_TEMPLATE.format(name="notes")))

    for index, marker in sorted(insertions, key=lambda item: item[0], reverse=True):
        lines.insert(index, marker)
    return "\n".join(lines) + ("\n" if text.endswith("\n") else "")


def find_largest_entry_range(lines: list[str], *, child: bool) -> tuple[int, int] | None:
    matcher = BULLET_RE if child else ENTRY_RE
    ranges: list[tuple[int, int]] = []
    start: int | None = None
    last_match_end: int | None = None
    for idx, line in enumerate(lines):
        match = matcher.match(line)
        if match:
            if child:
                target = match.group("link")
                if INDEX_FILENAME not in target:
                    match = None
            if not child:
                target = match.group("link")
                if INDEX_FILENAME in target:
                    match = None
        if match:
            if start is None:
                start = idx
            last_match_end = idx + 1
        elif start is not None and not line.strip():
            continue
        else:
            if start is not None:
                ranges.append((start, last_match_end or idx))
                start = None
                last_match_end = None
    if start is not None:
        ranges.append((start, last_match_end or len(lines)))
    if not ranges:
        return None
    return max(ranges, key=lambda item: item[1] - item[0])


def state_from_plan(plan: Plan) -> dict[str, Any]:
    files = {rel: record.to_json() for rel, record in sorted(plan.files.items())}
    indexes = {
        rel: {k: v for k, v in meta.items() if k != "children"}
        for rel, meta in sorted(plan.indexes.items())
        if index_is_under_scope(rel, plan.scope_rel)
    }

    if plan.scope_rel:
        old_files = dict(plan.old_state.get("files", {}))
        for rel in list(old_files):
            if is_under_scope(rel, plan.scope_rel) or is_excluded(rel, plan.excluded_dirs):
                old_files.pop(rel, None)
        old_files.update(files)

        old_indexes = dict(plan.old_state.get("indexes", {}))
        for rel in list(old_indexes):
            if index_is_under_scope(rel, plan.scope_rel) or rel in plan.index_deletes:
                old_indexes.pop(rel, None)
        old_indexes.update(indexes)

        files = {rel: old_files[rel] for rel in sorted(old_files)}
        indexes = {rel: old_indexes[rel] for rel in sorted(old_indexes)}

    return {
        "version": 2,
        "generated_at": now_iso(),
        "state_path": path_to_rel(plan.root, plan.state_path),
        "files": files,
        "indexes": indexes,
    }


def todo_reset_count(plan: Plan) -> int:
    count = 0
    for rel, record in plan.files.items():
        existing = first_entry(plan.parsed_note_entries, rel)
        if existing and summary_status(existing.summary) == "done" and record.summary_status == "todo":
            count += 1
    return count


def child_todo_reset_count(plan: Plan) -> int:
    existing_done = {
        (entry.index_rel, entry.target_rel)
        for entries in plan.parsed_child_entries.values()
        for entry in entries
        if summary_status(entry.summary) == "done"
    }
    count = 0
    for index_rel, text in plan.index_text_updates.items():
        for line in text.splitlines():
            match = ENTRY_RE.match(line) or BULLET_RE.match(line)
            if not match:
                continue
            target_rel = resolve_markdown_link(index_rel, match.group("link"))
            if not target_rel or PurePosixPath(target_rel).name != INDEX_FILENAME:
                continue
            if (index_rel, target_rel) in existing_done and summary_status(match.group("summary").strip()) == "todo":
                count += 1
    return count


def large_todo_reset_threshold(source_count: int) -> int:
    return max(LARGE_TODO_RESET_LIMIT, int(source_count * LARGE_TODO_RESET_RATIO))


def assert_safe_to_write(plan: Plan, *, allow_large_todo_reset: bool = False) -> None:
    source_count = sum(1 for record in plan.files.values() if record.file_status == "present")
    reset_count = todo_reset_count(plan)
    child_reset_count = child_todo_reset_count(plan)
    threshold = large_todo_reset_threshold(source_count)
    if not allow_large_todo_reset and reset_count > threshold:
        raise RuntimeError(
            "large_todo_reset: refusing to reset "
            f"{reset_count} existing summaries to {TODO_MARKER} "
            f"(threshold {threshold}). Re-run with --allow-large-todo-reset only after manual review."
        )
    if not allow_large_todo_reset and child_reset_count:
        raise RuntimeError(
            "child_todo_reset: refusing to reset "
            f"{child_reset_count} existing child summaries to {TODO_MARKER}. "
            "Re-run with --allow-large-todo-reset only after manual review."
        )


def write_plan(plan: Plan, *, allow_large_todo_reset: bool = False) -> None:
    assert_safe_to_write(plan, allow_large_todo_reset=allow_large_todo_reset)
    for index_rel, text in sorted(plan.index_text_updates.items()):
        write_text_atomic(rel_to_path(plan.root, index_rel), text)
    for index_rel in sorted(plan.index_deletes):
        rel_to_path(plan.root, index_rel).unlink()
    write_json_atomic(plan.state_path, state_from_plan(plan))


def summarize_plan(plan: Plan) -> dict[str, int]:
    statuses: dict[str, int] = {
        "source_notes": sum(1 for record in plan.files.values() if record.file_status == "present"),
        "existing_indexes": len(plan.actual_index_paths),
        "planned_indexes": len(plan.index_paths),
        "new": len(plan.new_files),
        "changed": len(plan.changed_files),
        "missing": len(plan.missing_files),
        "moved": len(plan.moved_files),
        "event_renames": len(plan.event_renames),
        "pruned_missing": len(plan.pruned_missing),
        "index_updates": len(plan.index_text_updates),
        "index_creates": len(plan.index_creates),
        "index_candidates": len(plan.index_candidates),
        "index_deletes": len(plan.index_deletes),
        "excluded_note_entries": len(plan.excluded_note_entries),
        "excluded_child_entries": len(plan.excluded_child_entries),
        "excluded_state_files": len(plan.excluded_state_files),
        "warnings": len(plan.warnings),
        "todo": sum(1 for record in plan.files.values() if record.summary_status == "todo"),
        "review": sum(1 for record in plan.files.values() if record.summary_status == "review"),
        "todo_resets": todo_reset_count(plan),
        "child_todo_resets": child_todo_reset_count(plan),
    }
    return statuses


def print_plan_summary(plan: Plan, *, show_paths: bool = False) -> None:
    summary = summarize_plan(plan)
    print("content-index")
    for key, value in summary.items():
        print(f"{key}: {value}")
    if show_paths:
        print_path_group("new files", sorted(plan.new_files))
        print_path_group("changed files", sorted(plan.changed_files))
        print_path_group("missing files", sorted(plan.missing_files))
        if plan.moved_files:
            print("moved files:")
            for old, new in sorted(plan.moved_files.items()):
                print(f"  {old} -> {new}")
        print_path_group("index updates", sorted(plan.index_text_updates))
        print_path_group("index candidates", sorted(plan.index_candidates))
        print_path_group("index deletes", sorted(plan.index_deletes))
    if plan.warnings:
        print("warnings:")
        for warning in plan.warnings[:50]:
            print(f"  {warning}")
        if len(plan.warnings) > 50:
            print(f"  ... {len(plan.warnings) - 50} more")


def print_path_group(title: str, paths: list[str]) -> None:
    if not paths:
        return
    print(f"{title}:")
    for path in paths[:50]:
        print(f"  {path}")
    if len(paths) > 50:
        print(f"  ... {len(paths) - 50} more")


def exclusion_preview(plan: Plan) -> dict[str, Any]:
    return {
        "cleanup_required": bool(
            plan.index_deletes
            or plan.excluded_note_entries
            or plan.excluded_child_entries
            or plan.excluded_state_files
        ),
        "excluded_dirs": list(plan.excluded_dirs),
        "index_deletes": sorted(plan.index_deletes),
        "note_entries": [
            {"owner_index": owner, "source_note": target}
            for owner, target in sorted(plan.excluded_note_entries)
        ],
        "child_entries": [
            {"owner_index": owner, "child_index": target}
            for owner, target in sorted(plan.excluded_child_entries)
        ],
        "state_files": sorted(plan.excluded_state_files),
    }


def validate(
    root: Path,
    scope_rel: str,
    *,
    include_gitignored: bool,
    excluded_dirs: tuple[str, ...] = (),
) -> dict[str, Any]:
    old_state = load_state(root / STATE_REL)
    current_files = {
        rel: record
        for rel, record in collect_current_files(root, old_state, scope_rel, include_gitignored).items()
        if not is_excluded(rel, excluded_dirs)
    }
    all_note_paths = {
        rel
        for rel in collect_note_paths(root, include_gitignored=include_gitignored)
        if not is_excluded(rel, excluded_dirs)
    }
    index_paths = {
        rel
        for rel in collect_index_paths(root, "", include_gitignored)
        if not is_excluded(dir_rel_for_index(rel), excluded_dirs)
    }
    topology = build_index_topology(all_note_paths, index_paths)
    note_entries, child_entries = parse_all_index_entries(root, index_paths)
    current_paths = set(current_files)

    coverage_missing = sorted(rel for rel in current_paths if rel not in note_entries)
    duplicate_coverage = sorted(rel for rel in current_paths if len(note_entries.get(rel, [])) > 1)
    misplaced_coverage = sorted(
        rel
        for rel in current_paths
        if len(note_entries.get(rel, [])) == 1
        and note_entries[rel][0].index_rel != topology.owner_by_note[rel]
    )
    lift_limit_violations = sorted(
        [
            {
                "source_note": rel,
                "owner_index": entry.index_rel,
                "lift": note_lift(rel, entry.index_rel),
            }
        for rel, entries in note_entries.items()
        if rel in current_paths
        for entry in entries
        if is_under_scope(parent_rel(rel), dir_rel_for_index(entry.index_rel))
        and note_lift(rel, entry.index_rel) > MAX_NOTE_LIFT
        ],
        key=lambda item: (item["source_note"], item["owner_index"]),
    )
    broken_note_links = sorted(
        rel for rel in note_entries if rel not in current_paths and not rel_to_path(root, rel).exists()
    )
    broken_child_links = sorted(
        rel for rel in child_entries if not rel_to_path(root, rel).exists()
    )
    expected_parent_by_child = {
        child_rel: parent_index_rel
        for parent_index_rel, children in topology.children_by_index.items()
        for child_rel in children
    }
    relevant_children = {
        child_rel
        for child_rel, parent_index_rel in expected_parent_by_child.items()
        if index_is_under_scope(child_rel, scope_rel)
        or index_is_under_scope(parent_index_rel, scope_rel)
    }
    child_coverage_missing = sorted(
        child_rel for child_rel in relevant_children if child_rel not in child_entries
    )
    duplicate_child_coverage = sorted(
        child_rel for child_rel in relevant_children if len(child_entries.get(child_rel, [])) > 1
    )
    misplaced_child_coverage = sorted(
        child_rel
        for child_rel in relevant_children
        if len(child_entries.get(child_rel, [])) == 1
        and child_entries[child_rel][0].index_rel != expected_parent_by_child[child_rel]
    )
    index_candidates = sorted(
        rel for rel in topology.candidates if index_is_under_scope(rel, scope_rel)
    )
    marker_missing = []
    for index_rel in sorted(index_paths):
        if not index_is_under_scope(index_rel, scope_rel):
            continue
        text = rel_to_path(root, index_rel).read_text(encoding="utf-8", errors="replace")
        missing = [name for name in ("children", "notes") if not has_block(text, name)]
        if missing:
            marker_missing.append({"index": index_rel, "missing_blocks": missing})

    return {
        "source_notes": len(current_paths),
        "indexes": len(index_paths),
        "planned_indexes": len(topology.selected_indexes),
        "max_note_lift": MAX_NOTE_LIFT,
        "index_candidates": index_candidates,
        "coverage_missing": coverage_missing,
        "duplicate_coverage": duplicate_coverage,
        "misplaced_coverage": misplaced_coverage,
        "lift_limit_violations": lift_limit_violations,
        "child_coverage_missing": child_coverage_missing,
        "duplicate_child_coverage": duplicate_child_coverage,
        "misplaced_child_coverage": misplaced_child_coverage,
        "broken_note_links": broken_note_links,
        "broken_child_links": broken_child_links,
        "marker_missing": marker_missing,
    }


def print_validation(result: dict[str, Any], *, show_paths: bool = False) -> None:
    print("content-index validate")
    print(f"source_notes: {result['source_notes']}")
    print(f"indexes: {result['indexes']}")
    print(f"planned_indexes: {result['planned_indexes']}")
    print(f"max_note_lift: {result['max_note_lift']}")
    for key in (
        "index_candidates",
        "coverage_missing",
        "duplicate_coverage",
        "misplaced_coverage",
        "lift_limit_violations",
        "child_coverage_missing",
        "duplicate_child_coverage",
        "misplaced_child_coverage",
        "broken_note_links",
        "broken_child_links",
        "marker_missing",
    ):
        value = result[key]
        print(f"{key}: {len(value)}")
        if show_paths and value:
            for item in value[:50]:
                print(f"  {item}")
            if len(value) > 50:
                print(f"  ... {len(value) - 50} more")


def write_todo_report(root: Path, state_path: Path, todo_path: Path, *, limit: int | None) -> str:
    state = load_state(state_path)
    records = [FileRecord(**record) for record in state.get("files", {}).values()]
    records = [
        record
        for record in records
        if record.summary_status in {"todo", "review", "missing", "moved", "private"}
        or any(marker in record.summary for marker in KNOWN_MARKERS)
    ]
    sort_task_records(records)
    if limit is not None:
        records = records[:limit]

    groups: dict[str, list[FileRecord]] = {}
    for record in records:
        groups.setdefault(record.summary_status, []).append(record)

    lines = [
        "# 内容索引待整理清单",
        "",
        f"生成时间：{now_iso()}",
        "",
    ]
    if not records:
        lines.append("当前没有待整理条目。")
    for status, title in (
        ("todo", "新增待整理"),
        ("review", "内容变更待复核"),
        ("missing", "源文件缺失待确认"),
        ("moved", "疑似移动待确认"),
        ("private", "私密占位"),
    ):
        items = groups.get(status, [])
        if not items:
            continue
        lines.extend([f"## {title}", ""])
        for record in items:
            lines.append(f"- `{record.owner_index}` -> `{record.rel}`")
        lines.append("")

    text = "\n".join(lines).rstrip() + "\n"
    write_text_atomic(todo_path, text)
    return path_to_rel(root, todo_path)


def task_reason(record: FileRecord) -> str:
    if record.summary_status == "todo":
        return "new_or_unindexed_note"
    if record.summary_status == "review":
        return "source_changed"
    if record.summary_status == "missing":
        return "source_missing"
    if record.summary_status == "moved":
        return "possible_move"
    if record.summary_status == "private":
        return "private_placeholder"
    return "unknown"


def task_action_hint(record: FileRecord) -> str:
    if record.summary_status == "todo":
        return "阅读源笔记，然后在对应内容索引中把 INDEX_TODO 替换为真实摘要。"
    if record.summary_status == "review":
        return "复核旧摘要是否仍准确；准确则删除 INDEX_REVIEW 前缀，不准确则重写摘要。"
    if record.summary_status == "missing":
        return "确认源笔记是移动、误删还是确实删除；确实删除后再使用 prune-missing。"
    if record.summary_status == "moved":
        return "确认移动或改名是否正确，必要时运行同步保留原摘要。"
    if record.summary_status == "private":
        return "仅在本地私密维护场景中处理，不在公开报告中暴露标题或摘要。"
    return "检查该条目的索引状态。"


def high_confidence_move_candidates(record: FileRecord, records: list[FileRecord]) -> list[str]:
    if record.summary_status != "missing" or not record.hash:
        return []
    return sorted(
        candidate.rel
        for candidate in records
        if candidate.file_status == "present" and candidate.rel != record.rel and candidate.hash == record.hash
    )


def index_line_hints(root: Path, owner_indexes: set[str]) -> dict[tuple[str, str], int]:
    hints: dict[tuple[str, str], int] = {}
    for index_rel in owner_indexes:
        for entry in parse_index_entries(root, index_rel)[0]:
            hints[(index_rel, entry.target_rel)] = entry.line_no
    return hints


def build_tasks(root: Path, state_path: Path, *, limit: int | None = None) -> list[dict[str, Any]]:
    state = load_state(state_path)
    all_records = [FileRecord(**record) for record in state.get("files", {}).values()]
    records = [
        record
        for record in all_records
        if record.summary_status in {"todo", "review", "missing", "moved", "private"}
        or any(marker in record.summary for marker in KNOWN_MARKERS)
    ]
    sort_task_records(records)
    if limit is not None:
        records = records[:limit]

    hints = index_line_hints(root, {record.owner_index for record in records})
    tasks: list[dict[str, Any]] = []
    for number, record in enumerate(records, start=1):
        source_path = rel_to_path(root, record.rel)
        move_candidates = high_confidence_move_candidates(record, all_records)
        tasks.append(
            {
                "id": f"task-{number:05d}",
                "status": record.summary_status,
                "reason": task_reason(record),
                "source_note": record.rel,
                "missing_dir": parent_rel(record.rel) if record.summary_status == "missing" else None,
                "owner_index": record.owner_index,
                "title": record.title or PurePosixPath(record.rel).stem,
                "summary": record.summary,
                "line_hint": hints.get((record.owner_index, record.rel)),
                "source_exists": source_path.exists(),
                "previous_path": record.previous_path,
                "first_seen_at": record.first_seen_at,
                "task_changed_at": record.task_changed_at,
                "last_seen": record.last_seen,
                "task_sort_time": task_time(record),
                "high_confidence_move_candidates": move_candidates,
                "action_hint": task_action_hint(record),
            }
        )
    return tasks


def write_tasks_file(root: Path, state_path: Path, tasks_path: Path, *, limit: int | None) -> str:
    tasks = build_tasks(root, state_path, limit=limit)
    payload = {
        "version": 1,
        "generated_at": now_iso(),
        "task_count": len(tasks),
        "tasks": tasks,
    }
    write_json_atomic(tasks_path, payload)
    return path_to_rel(root, tasks_path)


def reset_index_entry_summaries(
    root: Path,
    index_rel: str,
    text: str,
    files: dict[str, dict[str, Any]],
) -> tuple[str, int]:
    active_block: str | None = None
    resets = 0
    output: list[str] = []

    for line in text.splitlines(keepends=True):
        content = line.rstrip("\r\n")
        line_ending = line[len(content) :]
        if content == BEGIN_TEMPLATE.format(name="notes"):
            active_block = "notes"
        elif content == BEGIN_TEMPLATE.format(name="children"):
            active_block = "children"
        elif content in {
            END_TEMPLATE.format(name="notes"),
            END_TEMPLATE.format(name="children"),
        }:
            active_block = None

        if active_block:
            entry = ENTRY_RE.match(content) or BULLET_RE.match(content)
            if entry:
                target_rel = resolve_markdown_link(index_rel, entry.group("link"))
                target_path = rel_to_path(root, target_rel) if target_rel else None
                is_missing_note = (
                    active_block == "notes"
                    and target_rel in files
                    and files[target_rel].get("file_status") == "missing"
                )
                if target_path and target_path.exists() and not is_missing_note:
                    if entry.group("summary").strip() != TODO_MARKER:
                        content = f"{content[:entry.start('summary')]}{TODO_MARKER}"
                        resets += 1
        output.append(content + line_ending)

    return "".join(output), resets


def write_summary_reset_backup(
    root: Path,
    backup_root: Path,
    state_path: Path,
    todo_path: Path,
    tasks_path: Path,
    index_paths: list[str],
) -> Path:
    timestamp = dt.datetime.now().strftime("%Y%m%d-%H%M%S-%f")
    backup_dir = backup_root / f"reset-summaries-{timestamp}"
    if backup_dir.exists():
        raise RuntimeError(f"backup path already exists: {path_to_rel(root, backup_dir)}")
    backup_dir.mkdir(parents=True)

    index_backup_dir = backup_dir / "indexes"
    for index_rel in index_paths:
        source = rel_to_path(root, index_rel)
        destination = index_backup_dir / Path(index_rel)
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, destination)

    for source in (state_path, todo_path, tasks_path):
        if source.exists():
            shutil.copy2(source, backup_dir / source.name)

    write_json_atomic(
        backup_dir / "manifest.json",
        {
            "created_at": now_iso(),
            "operation": "reset-summaries",
            "index_file_count": len(index_paths),
            "index_paths": index_paths,
            "state_path": path_to_rel(root, state_path),
            "todo_path": path_to_rel(root, todo_path),
            "tasks_path": path_to_rel(root, tasks_path),
        },
    )
    return backup_dir


def reset_summary_memory(
    root: Path,
    state_path: Path,
    backup_root: Path,
    *,
    write: bool,
) -> dict[str, Any]:
    state = load_state(state_path)
    files = state.get("files", {})
    reset_state = copy.deepcopy(state)
    reset_at = now_iso()
    state_resets = 0
    for record in reset_state.get("files", {}).values():
        if record.get("file_status", "present") == "missing":
            continue
        if record.get("summary_status") != "todo" or record.get("summary") != TODO_MARKER:
            record["summary_status"] = "todo"
            record["summary"] = TODO_MARKER
            record["task_changed_at"] = reset_at
            state_resets += 1

    index_paths = sorted(collect_index_paths(root, "", include_gitignored=False))
    index_updates: dict[str, str] = {}
    index_entry_resets = 0
    for index_rel in index_paths:
        path = rel_to_path(root, index_rel)
        original_text = path.read_text(encoding="utf-8", errors="replace")
        updated_text, resets = reset_index_entry_summaries(root, index_rel, original_text, files)
        if updated_text != original_text:
            index_updates[index_rel] = updated_text
            index_entry_resets += resets

    result: dict[str, Any] = {
        "present_records": sum(
            1 for record in files.values() if record.get("file_status", "present") != "missing"
        ),
        "state_resets": state_resets,
        "index_files": len(index_paths),
        "index_entry_resets": index_entry_resets,
        "backup": "",
        "todo_report": "",
        "tasks_json": "",
        "written": write,
    }
    if not write:
        return result

    todo_path = rel_to_path(root, TODO_REL)
    tasks_path = rel_to_path(root, TASKS_REL)
    backup_dir = write_summary_reset_backup(
        root,
        backup_root,
        state_path,
        todo_path,
        tasks_path,
        index_paths,
    )
    for index_rel, text in sorted(index_updates.items()):
        write_text_atomic(rel_to_path(root, index_rel), text)
    write_json_atomic(state_path, reset_state)
    result["backup"] = path_to_rel(root, backup_dir)
    result["todo_report"] = write_todo_report(root, state_path, todo_path, limit=None)
    result["tasks_json"] = write_tasks_file(root, state_path, tasks_path, limit=None)
    return result


def print_summary_reset(result: dict[str, Any]) -> None:
    print("content-index reset-summaries")
    for key in ("present_records", "state_resets", "index_files", "index_entry_resets"):
        print(f"{key}: {result[key]}")
    if result["written"]:
        print(f"backup: {result['backup']}")
        print(f"todo_report: {result['todo_report']}")
        print(f"tasks_json: {result['tasks_json']}")
    print(f"written: {'yes' if result['written'] else 'no'}")


def prune_targets_from_notes_block(text: str, index_rel: str, targets: set[str]) -> tuple[str, int]:
    lines = text.splitlines()
    output: list[str] = []
    inside_notes = False
    removed = 0
    number = 1

    for line in lines:
        if line == BEGIN_TEMPLATE.format(name="notes"):
            inside_notes = True
            number = 1
            output.append(line)
            continue
        if line == END_TEMPLATE.format(name="notes"):
            inside_notes = False
            output.append(line)
            continue
        if inside_notes:
            match = ENTRY_RE.match(line) or BULLET_RE.match(line)
            if match:
                target = resolve_markdown_link(index_rel, match.group("link"))
                if target in targets:
                    removed += 1
                    continue
                if ENTRY_RE.match(line):
                    start, end = match.span("num")
                    line = f"{line[:start]}{number}{line[end:]}"
                    number += 1
        output.append(line)

    return "\n".join(output) + ("\n" if text.endswith("\n") else ""), removed


def prune_targets_from_children_block(text: str, index_rel: str, targets: set[str]) -> tuple[str, int]:
    lines = text.splitlines()
    output: list[str] = []
    inside_children = False
    removed = 0

    for line in lines:
        if line == BEGIN_TEMPLATE.format(name="children"):
            inside_children = True
            output.append(line)
            continue
        if line == END_TEMPLATE.format(name="children"):
            inside_children = False
            output.append(line)
            continue
        if inside_children:
            match = BULLET_RE.match(line) or ENTRY_RE.match(line)
            if match:
                target = resolve_markdown_link(index_rel, match.group("link"))
                if target in targets:
                    removed += 1
                    continue
        output.append(line)

    return "\n".join(output) + ("\n" if text.endswith("\n") else ""), removed


def prune_missing_entries(root: Path, state_path: Path, paths: set[str], *, write: bool) -> dict[str, Any]:
    state = load_state(state_path)
    files = dict(state.get("files", {}))
    records = [FileRecord(**record) for record in files.values()]
    targets = {normalize_rel_string(path) for path in paths}
    invalid = sorted(
        rel
        for rel in targets
        if rel not in files
        or files[rel].get("file_status") != "missing"
        or files[rel].get("summary_status") != "missing"
    )
    if invalid:
        raise RuntimeError("prune_missing_path_not_missing: " + ", ".join(invalid))

    candidates = {
        rel: high_confidence_move_candidates(FileRecord(**files[rel]), records)
        for rel in targets
    }
    by_index: dict[str, set[str]] = {}
    for rel in targets:
        by_index.setdefault(files[rel]["owner_index"], set()).add(rel)

    updates: dict[str, str] = {}
    removed = 0
    missing_owner_indexes: set[str] = set()
    for index_rel, index_targets in sorted(by_index.items()):
        index_path = rel_to_path(root, index_rel)
        if not index_path.exists():
            missing_owner_indexes.add(index_rel)
            continue
        text = index_path.read_text(encoding="utf-8", errors="replace")
        updated, count = prune_targets_from_notes_block(text, index_rel, index_targets)
        if count != len(index_targets):
            unresolved = ", ".join(sorted(index_targets))
            raise RuntimeError(f"missing_index_entry: {index_rel}: {unresolved}")
        removed += count
        if updated != text:
            updates[index_rel] = updated

    if missing_owner_indexes:
        actual_index_paths = collect_index_paths(root, "", include_gitignored=False)
        for index_rel in sorted(actual_index_paths):
            text = updates.get(index_rel)
            if text is None:
                text = rel_to_path(root, index_rel).read_text(encoding="utf-8", errors="replace")
            updated, count = prune_targets_from_children_block(text, index_rel, missing_owner_indexes)
            removed += count
            if updated != text:
                updates[index_rel] = updated

    if write:
        for index_rel, text in updates.items():
            write_text_atomic(rel_to_path(root, index_rel), text)
        for rel in targets:
            files.pop(rel, None)
        state["files"] = {rel: files[rel] for rel in sorted(files)}
        indexes = dict(state.get("indexes", {}))
        for index_rel in missing_owner_indexes:
            if not any(record.get("owner_index") == index_rel for record in files.values()):
                indexes.pop(index_rel, None)
        state["indexes"] = {rel: indexes[rel] for rel in sorted(indexes)}
        state["generated_at"] = now_iso()
        write_json_atomic(state_path, state)

    return {
        "requested": len(targets),
        "removed": removed,
        "index_updates": len(updates),
        "missing_owner_indexes": sorted(missing_owner_indexes),
        "state_removed": len(targets),
        "paths": sorted(targets),
        "high_confidence_move_candidates": candidates,
    }


def run_migrate(root: Path, scope_rel: str, *, include_gitignored: bool, write: bool) -> int:
    index_paths = collect_index_paths(root, scope_rel, include_gitignored)
    changed: dict[str, str] = {}
    for index_rel in sorted(index_paths):
        path = rel_to_path(root, index_rel)
        text = path.read_text(encoding="utf-8", errors="replace")
        migrated = migrate_index_text(text)
        if migrated != text:
            changed[index_rel] = migrated
    print(f"indexes: {len(index_paths)}")
    print(f"migrations_needed: {len(changed)}")
    if write:
        for index_rel, text in changed.items():
            write_text_atomic(rel_to_path(root, index_rel), text)
        print("written: yes")
    else:
        print("written: no")
    return 0


def run_self_test() -> None:
    with tempfile.TemporaryDirectory(prefix="content-index-test-") as tmp:
        root = Path(tmp)
        (root / ".git").mkdir()
        (root / ".gitignore").write_text(
            "/.obsidian/plugins/content-index-sync/runtime/\n",
            encoding="utf-8",
        )

        ambiguous_current = {
            "Destination/one.md": FileRecord(
                "Destination/one.md", "same-hash", 1, 1, INDEX_FILENAME
            ),
            "Destination/two.md": FileRecord(
                "Destination/two.md", "same-hash", 1, 1, INDEX_FILENAME
            ),
        }
        assert not detect_unique_moves(
            {"Source/original.md": {"hash": "same-hash"}},
            ambiguous_current,
            {"Source/original.md"},
            set(ambiguous_current),
        )

        four_deep_notes = {f"Deep/C/n{idx}.md" for idx in range(4)}
        topology = build_index_topology(four_deep_notes, set())
        assert topology.selected_indexes == {INDEX_FILENAME}
        assert set(topology.owner_by_note.values()) == {INDEX_FILENAME}

        five_deep_notes = four_deep_notes | {"Deep/C/n4.md"}
        topology = build_index_topology(five_deep_notes, set())
        assert topology.selected_indexes == {INDEX_FILENAME, "Deep/C/内容索引.md"}
        assert "Deep/内容索引.md" not in topology.selected_indexes
        assert set(topology.owner_by_note.values()) == {"Deep/C/内容索引.md"}
        assert topology.children_by_index[INDEX_FILENAME] == ["Deep/C/内容索引.md"]

        topology = build_index_topology(
            {"Low/only.md"},
            {"Low/内容索引.md"},
        )
        assert "Low/内容索引.md" in topology.selected_indexes
        assert topology.owner_by_note["Low/only.md"] == "Low/内容索引.md"
        assert topology.meta_by_index["Low/内容索引.md"]["selection_reasons"] == ["existing"]

        lift_limited_notes = {
            "Area/Topic/Branch/a.md",
            "Area/Topic/Deep/Leaf/b.md",
        }
        topology = build_index_topology(lift_limited_notes, set())
        forced_index = "Area/Topic/内容索引.md"
        assert topology.selected_indexes == {INDEX_FILENAME, forced_index}
        assert set(topology.owner_by_note.values()) == {forced_index}
        assert topology.children_by_index[INDEX_FILENAME] == [forced_index]
        assert "lift_limit" in topology.meta_by_index[forced_index]["selection_reasons"]
        assert topology.meta_by_index[forced_index]["max_managed_note_lift"] == 2
        assert all(note_lift(note_rel, forced_index) <= MAX_NOTE_LIFT for note_rel in lift_limited_notes)

        grouped_records = [
            FileRecord(
                rel=rel,
                hash=f"hash-{idx}",
                size=1,
                mtime_ns=idx,
                owner_index=forced_index,
            )
            for idx, rel in enumerate(
                [
                    "Area/Topic/direct.md",
                    "Area/Topic/Branch/a.md",
                    "Area/Topic/Deep/Leaf/b.md",
                ]
            )
        ]
        grouped_text = render_notes_block(forced_index, grouped_records, {})
        assert "### 本目录" in grouped_text
        assert "### Branch" in grouped_text
        assert "### Deep / Leaf" in grouped_text

        parent_load_notes = {f"Parent/n{idx}.md" for idx in range(4)} | {"Parent/Child/c.md"}
        topology = build_index_topology(
            parent_load_notes,
            {"Parent/Child/内容索引.md"},
        )
        assert "Parent/内容索引.md" in topology.candidates
        assert topology.meta_by_index["Parent/内容索引.md"]["projected_entry_count"] == 5
        assert topology.children_by_index["Parent/内容索引.md"] == ["Parent/Child/内容索引.md"]
        a = root / "A"
        a.mkdir()
        (a / "old.md").write_text("first\n", encoding="utf-8")
        (a / INDEX_FILENAME).write_text(
            "# A 内容索引\n\n1. [Old](old.md)：old summary\n",
            encoding="utf-8",
        )

        state_path = root / STATE_REL
        plan = build_plan(root, state_path, migrate=True)
        write_plan(plan)
        text = (a / INDEX_FILENAME).read_text(encoding="utf-8")
        assert BEGIN_TEMPLATE.format(name="notes") in text
        assert "old summary" in text

        d = root / "D"
        d.mkdir()
        (d / "indexed.md").write_text("indexed\n", encoding="utf-8")
        (d / INDEX_FILENAME).write_text(
            "# D 内容索引\n\n1. [Indexed](indexed.md)：indexed summary\n",
            encoding="utf-8",
        )
        plan = build_plan(root, state_path, migrate=True)
        assert "D/indexed.md" not in plan.new_files
        assert plan.files["D/indexed.md"].summary == "indexed summary"
        shutil.rmtree(d)

        (a / "new.md").write_text("new\n", encoding="utf-8")
        plan = build_plan(root, state_path, migrate=True)
        write_plan(plan)
        text = (a / INDEX_FILENAME).read_text(encoding="utf-8")
        assert "new.md" in text and TODO_MARKER in text

        (a / "old.md").write_text("first changed\n", encoding="utf-8")
        plan = build_plan(root, state_path, migrate=True)
        write_plan(plan)
        text = (a / INDEX_FILENAME).read_text(encoding="utf-8")
        assert REVIEW_MARKER in text and "old summary" in text

        shutil.move(str(a / "new.md"), str(a / "renamed.md"))
        plan = build_plan(root, state_path, migrate=True)
        write_plan(plan)
        text = (a / INDEX_FILENAME).read_text(encoding="utf-8")
        assert "renamed.md" in text and "new.md" not in text

        move_source = root / "MoveSource"
        move_target = root / "MoveTarget"
        move_source.mkdir()
        move_target.mkdir()
        (move_source / "original.md").write_text("move without edits\n", encoding="utf-8")
        (move_source / INDEX_FILENAME).write_text(
            "# MoveSource 内容索引\n\n1. [Original](original.md)：preserved move summary\n",
            encoding="utf-8",
        )
        (move_target / INDEX_FILENAME).write_text("# MoveTarget 内容索引\n", encoding="utf-8")
        plan = build_plan(root, state_path, migrate=True)
        write_plan(plan)

        shutil.move(str(move_source / "original.md"), str(move_target / "moved.md"))
        source_index = move_source / INDEX_FILENAME
        source_index.write_text(
            source_index.read_text(encoding="utf-8").replace(
                "original.md", "../MoveTarget/moved.md"
            ),
            encoding="utf-8",
        )
        plan = build_plan(root, state_path, migrate=True)
        assert plan.moved_files == {"MoveSource/original.md": "MoveTarget/moved.md"}
        assert not plan.missing_files
        write_plan(plan)
        source_text = source_index.read_text(encoding="utf-8")
        target_text = (move_target / INDEX_FILENAME).read_text(encoding="utf-8")
        assert "original.md" not in source_text
        assert MISSING_MARKER not in source_text
        assert "moved.md" in target_text and "preserved move summary" in target_text

        (a / "old.md").unlink()
        plan = build_plan(root, state_path, migrate=True)
        write_plan(plan)
        text = (a / INDEX_FILENAME).read_text(encoding="utf-8")
        assert MISSING_MARKER in text

        (a / "missing-peer.md").write_text("peer\n", encoding="utf-8")
        plan = build_plan(root, state_path, migrate=True)
        write_plan(plan)
        (a / "missing-peer.md").unlink()
        plan = build_plan(root, state_path, migrate=True, prune_missing_paths={"A/old.md"})
        write_plan(plan)
        text = (a / INDEX_FILENAME).read_text(encoding="utf-8")
        assert "old.md" not in text
        assert "missing-peer.md" in text and MISSING_MARKER in text

        result = prune_missing_entries(root, state_path, {"A/missing-peer.md"}, write=True)
        text = (a / INDEX_FILENAME).read_text(encoding="utf-8")
        state = load_state(state_path)
        assert result["removed"] == 1
        assert "missing-peer.md" not in text
        assert "A/missing-peer.md" not in state["files"]

        plan = build_plan(root, state_path, migrate=True, prune_missing=True)
        write_plan(plan)
        text = (a / INDEX_FILENAME).read_text(encoding="utf-8")
        assert "old.md" not in text and "missing-peer.md" not in text

        missing_owner = root / "MissingOwner"
        missing_owner.mkdir()
        (missing_owner / "vanished.md").write_text("vanished\n", encoding="utf-8")
        (missing_owner / INDEX_FILENAME).write_text("# MissingOwner\n", encoding="utf-8")
        plan = build_plan(root, state_path, migrate=True)
        write_plan(plan)
        missing_owner_index = "MissingOwner/内容索引.md"
        assert missing_owner_index in (root / INDEX_FILENAME).read_text(encoding="utf-8")
        (missing_owner / "vanished.md").unlink()
        (missing_owner / INDEX_FILENAME).unlink()
        missing_owner_plan = build_plan(root, state_path, migrate=True)
        write_json_atomic(state_path, state_from_plan(missing_owner_plan))
        result = prune_missing_entries(root, state_path, {"MissingOwner/vanished.md"}, write=True)
        assert result["missing_owner_indexes"] == [missing_owner_index]
        assert "MissingOwner/vanished.md" not in load_state(state_path)["files"]
        assert missing_owner_index not in (root / INDEX_FILENAME).read_text(encoding="utf-8")

        c = root / "B" / "C"
        c.mkdir(parents=True)
        (c / "c.md").write_text("c\n", encoding="utf-8")
        plan = build_plan(root, state_path, migrate=True)
        write_plan(plan)
        assert not (root / "B" / INDEX_FILENAME).exists()
        assert not (c / INDEX_FILENAME).exists()
        assert plan.files["B/C/c.md"].owner_index == INDEX_FILENAME

        for idx in range(2, 6):
            (c / f"c{idx}.md").write_text(f"c{idx}\n", encoding="utf-8")
        plan = build_plan(root, state_path, migrate=True)
        write_plan(plan)
        assert not (root / "B" / INDEX_FILENAME).exists()
        assert (c / INDEX_FILENAME).exists()
        text = (c / INDEX_FILENAME).read_text(encoding="utf-8")
        assert BEGIN_TEMPLATE.format(name="children") in text
        assert BEGIN_TEMPLATE.format(name="notes") in text
        assert all(
            plan.files[f"B/C/c{suffix}.md"].owner_index == "B/C/内容索引.md"
            for suffix in ["", "2", "3", "4", "5"]
        )

        x = root / "X"
        y = root / "Y"
        x.mkdir()
        y.mkdir()
        (x / "x.md").write_text("x\n", encoding="utf-8")
        (y / "y.md").write_text("y\n", encoding="utf-8")
        plan = build_plan(root, state_path, migrate=True)
        write_plan(plan)
        full_state = load_state(state_path)
        assert "X/x.md" in full_state["files"]
        assert "Y/y.md" in full_state["files"]
        root_index_path = root / INDEX_FILENAME
        root_index_before = root_index_path.read_text(encoding="utf-8")

        (x / "x.md").write_text("x changed\n", encoding="utf-8")
        scoped_plan = build_plan(root, state_path, "X", migrate=True)
        assert "X/x.md" in scoped_plan.files
        assert "Y/y.md" not in scoped_plan.files
        write_plan(scoped_plan)
        scoped_state = load_state(state_path)
        assert "X/x.md" in scoped_state["files"]
        assert "Y/y.md" in scoped_state["files"]
        assert len(scoped_state["files"]) == len(full_state["files"])
        assert root_index_path.read_text(encoding="utf-8") == root_index_before

        fake_files: dict[str, FileRecord] = {}
        fake_entries: dict[str, list[IndexEntry]] = {}
        for idx in range(30):
            rel = f"Guard/n{idx}.md"
            fake_files[rel] = FileRecord(
                rel=rel,
                hash=f"hash-{idx}",
                size=1,
                mtime_ns=idx,
                owner_index="Guard/内容索引.md",
                summary_status="todo",
                summary=TODO_MARKER,
            )
            fake_entries[rel] = [
                IndexEntry(
                    index_rel="Guard/内容索引.md",
                    target_rel=rel,
                    title=f"n{idx}",
                    summary=f"done summary {idx}",
                    kind="note",
                    line_no=idx + 1,
                )
            ]
        fake_plan = Plan(
            root=root,
            state_path=state_path,
            scope_rel="",
            old_state={"version": 1, "files": {}, "indexes": {}},
            files=fake_files,
            indexes={},
            parsed_note_entries=fake_entries,
            parsed_child_entries={},
            actual_index_paths=set(),
            index_paths=set(),
            new_files=set(fake_files),
            changed_files=set(),
            missing_files=set(),
            moved_files={},
            pruned_missing=set(),
            index_text_updates={},
            index_creates=set(),
            warnings=[],
        )
        assert todo_reset_count(fake_plan) == 30
        try:
            assert_safe_to_write(fake_plan)
        except RuntimeError as exc:
            assert "large_todo_reset" in str(exc)
        else:
            raise AssertionError("large_todo_reset guard did not fire")
        assert_safe_to_write(fake_plan, allow_large_todo_reset=True)

        child_guard_plan = Plan(
            root=root,
            state_path=state_path,
            scope_rel="",
            old_state={},
            files={},
            indexes={},
            parsed_note_entries={},
            parsed_child_entries={
                "Child/内容索引.md": [
                    IndexEntry(
                        index_rel=INDEX_FILENAME,
                        target_rel="Child/内容索引.md",
                        title="Child",
                        summary="existing child summary",
                        kind="child",
                        line_no=1,
                    )
                ]
            },
            actual_index_paths=set(),
            index_paths={INDEX_FILENAME},
            new_files=set(),
            changed_files=set(),
            missing_files=set(),
            moved_files={},
            pruned_missing=set(),
            index_text_updates={
                INDEX_FILENAME: (
                    "# 内容索引\n\n"
                    f"{managed_block('children', f'- [Child](Child/内容索引.md)：{TODO_MARKER}')}\n"
                )
            },
            index_creates=set(),
            warnings=[],
        )
        assert child_todo_reset_count(child_guard_plan) == 1
        try:
            assert_safe_to_write(child_guard_plan)
        except RuntimeError as exc:
            assert "child_todo_reset" in str(exc)
        else:
            raise AssertionError("child_todo_reset guard did not fire")
        assert_safe_to_write(child_guard_plan, allow_large_todo_reset=True)

        child_order_entries = {
            "RootLate/内容索引.md": [
                IndexEntry(
                    index_rel=INDEX_FILENAME,
                    target_rel="RootLate/内容索引.md",
                    title="RootLate",
                    summary="root late",
                    kind="child",
                    line_no=20,
                )
            ],
            "Shared/内容索引.md": [
                IndexEntry(
                    index_rel=INDEX_FILENAME,
                    target_rel="Shared/内容索引.md",
                    title="Shared",
                    summary="root shared",
                    kind="child",
                    line_no=30,
                ),
                IndexEntry(
                    index_rel="Other/内容索引.md",
                    target_rel="Shared/内容索引.md",
                    title="Shared",
                    summary="other shared",
                    kind="child",
                    line_no=1,
                ),
            ],
        }
        child_order_block = render_children_block(
            root,
            INDEX_FILENAME,
            ["Shared/内容索引.md", "RootLate/内容索引.md"],
            child_order_entries,
        )
        assert child_order_block.splitlines()[0].startswith("- [RootLate]")

        event_root = root / "RenameEvent"
        event_root.mkdir()
        event_source = event_root / "today.md"
        event_target = event_root / "renamed.md"
        event_source.write_text("original diary\n", encoding="utf-8")
        event_state_path = event_root / STATE_REL
        plan = build_plan(event_root, event_state_path, migrate=True)
        write_plan(plan)
        event_index_path = event_root / INDEX_FILENAME
        event_index_path.write_text(
            event_index_path.read_text(encoding="utf-8").replace(TODO_MARKER, "preserved diary summary"),
            encoding="utf-8",
        )
        shutil.move(str(event_source), str(event_target))
        event_source.write_text("blank daily template\n", encoding="utf-8")
        event_target.unlink()
        event_plan = build_plan(
            event_root,
            event_state_path,
            migrate=True,
            rename_events=[("today.md", "renamed.md")],
        )
        assert event_plan.event_renames == {"today.md": "renamed.md"}
        assert event_plan.new_files == {"today.md"}
        assert event_plan.missing_files == {"renamed.md"}
        assert event_plan.files["today.md"].summary_status == "todo"
        assert event_plan.files["today.md"].summary == TODO_MARKER
        assert event_plan.files["renamed.md"].summary_status == "missing"
        assert "preserved diary summary" in event_plan.files["renamed.md"].summary
        assert event_plan.files["renamed.md"].previous_path == "today.md"
        write_plan(event_plan)
        event_state = load_state(event_state_path)
        assert event_state["files"]["today.md"]["summary_status"] == "todo"
        assert event_state["files"]["renamed.md"]["summary_status"] == "missing"
        event_index_text = event_index_path.read_text(encoding="utf-8")
        assert "[today](today.md)：INDEX_TODO" in event_index_text
        assert "[today](renamed.md)：INDEX_MISSING：preserved diary summary" in event_index_text

        index_only_root = root / "IndexOnlyRenameEvent"
        index_only_root.mkdir()
        index_only_source = index_only_root / "today.md"
        index_only_target = index_only_root / "renamed.md"
        index_only_source.write_text("original diary\n", encoding="utf-8")
        index_only_state_path = index_only_root / STATE_REL
        plan = build_plan(index_only_root, index_only_state_path, migrate=True)
        write_plan(plan)
        index_only_index_path = index_only_root / INDEX_FILENAME
        index_only_index_path.write_text(
            index_only_index_path.read_text(encoding="utf-8").replace(TODO_MARKER, "index-only summary"),
            encoding="utf-8",
        )
        index_only_state_path.unlink()
        shutil.move(str(index_only_source), str(index_only_target))
        index_only_source.write_text("blank daily template\n", encoding="utf-8")
        index_only_target.unlink()
        index_only_plan = build_plan(
            index_only_root,
            index_only_state_path,
            migrate=True,
            rename_events=[("today.md", "renamed.md")],
        )
        assert index_only_plan.event_renames == {"today.md": "renamed.md"}
        assert index_only_plan.files["today.md"].summary_status == "todo"
        assert index_only_plan.files["renamed.md"].summary_status == "missing"
        assert "index-only summary" in index_only_plan.files["renamed.md"].summary

        normal_rename_root = root / "NormalRenameEvent"
        normal_rename_root.mkdir()
        normal_source = normal_rename_root / "old.md"
        normal_target = normal_rename_root / "new.md"
        normal_source.write_text("original note\n", encoding="utf-8")
        normal_state_path = normal_rename_root / STATE_REL
        plan = build_plan(normal_rename_root, normal_state_path, migrate=True)
        write_plan(plan)
        normal_index_path = normal_rename_root / INDEX_FILENAME
        normal_index_path.write_text(
            normal_index_path.read_text(encoding="utf-8").replace(TODO_MARKER, "preserved normal summary"),
            encoding="utf-8",
        )
        shutil.move(str(normal_source), str(normal_target))
        normal_plan = build_plan(
            normal_rename_root,
            normal_state_path,
            migrate=True,
            rename_events=[("old.md", "new.md")],
        )
        assert normal_plan.event_renames == {"old.md": "new.md"}
        assert not normal_plan.new_files
        assert not normal_plan.missing_files
        assert normal_plan.files["new.md"].summary_status == "done"
        assert normal_plan.files["new.md"].summary == "preserved normal summary"
        assert normal_plan.files["new.md"].previous_path == "old.md"
        write_plan(normal_plan)
        normal_state = load_state(normal_state_path)
        assert "old.md" not in normal_state["files"]
        assert normal_state["files"]["new.md"]["summary"] == "preserved normal summary"
        assert "[old](new.md)：preserved normal summary" in normal_index_path.read_text(encoding="utf-8")

        stale_missing_root = root / "StaleMissingRecovery"
        stale_missing_root.mkdir()
        stale_missing_target = stale_missing_root / "destination.md"
        stale_missing_target.write_text("preserved note\n", encoding="utf-8")
        stale_missing_state_path = stale_missing_root / STATE_REL
        stale_missing_current = collect_current_files(
            stale_missing_root,
            {"files": {}},
            "",
            include_gitignored=False,
        )["destination.md"]
        stale_missing_summary = add_marker(MISSING_MARKER, "preserved recovery summary")
        write_json_atomic(
            stale_missing_state_path,
            {
                "version": 1,
                "files": {
                    "old.md": FileRecord(
                        rel="old.md",
                        hash=stale_missing_current.hash,
                        size=stale_missing_current.size,
                        mtime_ns=stale_missing_current.mtime_ns,
                        owner_index=INDEX_FILENAME,
                        file_status="missing",
                        summary_status="missing",
                        summary=stale_missing_summary,
                    ).to_json(),
                    "destination.md": FileRecord(
                        rel="destination.md",
                        hash=stale_missing_current.hash,
                        size=stale_missing_current.size,
                        mtime_ns=stale_missing_current.mtime_ns,
                        owner_index=INDEX_FILENAME,
                        file_status="missing",
                        summary_status="missing",
                        summary=stale_missing_summary,
                    ).to_json(),
                },
                "indexes": {},
            },
        )
        stale_missing_index_path = stale_missing_root / INDEX_FILENAME
        stale_missing_index_path.write_text(
            "# StaleMissingRecovery\n\n"
            f"{managed_block('children', '')}\n\n"
            "## 笔记\n\n"
            f"{managed_block('notes', '1. [destination](destination.md)：' + stale_missing_summary)}\n",
            encoding="utf-8",
        )
        stale_missing_plan = build_plan(stale_missing_root, stale_missing_state_path, migrate=True)
        assert stale_missing_plan.moved_files == {"old.md": "destination.md"}
        assert not stale_missing_plan.missing_files
        assert stale_missing_plan.files["destination.md"].summary_status == "done"
        assert stale_missing_plan.files["destination.md"].summary == "preserved recovery summary"
        write_plan(stale_missing_plan)
        stale_missing_state = load_state(stale_missing_state_path)
        assert "old.md" not in stale_missing_state["files"]
        assert stale_missing_state["files"]["destination.md"]["summary_status"] == "done"
        stale_missing_text = stale_missing_index_path.read_text(encoding="utf-8")
        assert "INDEX_MISSING" not in stale_missing_text
        assert "[destination](destination.md)：preserved recovery summary" in stale_missing_text

        task_order = root / "TaskOrder"
        task_order.mkdir()
        (task_order / "old.md").write_text("old task\n", encoding="utf-8")
        (task_order / "new.md").write_text("new task\n", encoding="utf-8")
        (task_order / "same-day.md").write_text("same day task\n", encoding="utf-8")
        (task_order / "candidate.md").write_text("candidate task\n", encoding="utf-8")
        task_order_state = state_path.parent / "task-order-state.json"
        write_json_atomic(
            task_order_state,
            {
                "version": 1,
                "files": {
                    "TaskOrder/old.md": FileRecord(
                        rel="TaskOrder/old.md",
                        hash="old",
                        size=1,
                        mtime_ns=1,
                        owner_index="TaskOrder/内容索引.md",
                        summary_status="todo",
                        summary=TODO_MARKER,
                        first_seen_at="2026-01-01T00:00:00+00:00",
                        task_changed_at="2026-01-01T00:00:00+00:00",
                    ).to_json(),
                    "TaskOrder/new.md": FileRecord(
                        rel="TaskOrder/new.md",
                        hash="new",
                        size=1,
                        mtime_ns=1,
                        owner_index="TaskOrder/内容索引.md",
                        summary_status="todo",
                        summary=TODO_MARKER,
                        first_seen_at="2026-01-02T00:00:00+00:00",
                        task_changed_at="2026-01-02T00:00:00+00:00",
                    ).to_json(),
                    "TaskOrder/same-day.md": FileRecord(
                        rel="TaskOrder/same-day.md",
                        hash="same-day",
                        size=1,
                        mtime_ns=1,
                        owner_index="TaskOrder/内容索引.md",
                        summary_status="todo",
                        summary=TODO_MARKER,
                        first_seen_at="2026-01-02",
                        task_changed_at="2026-01-02T12:00:00+00:00",
                    ).to_json(),
                    "TaskOrder/missing.md": FileRecord(
                        rel="TaskOrder/missing.md",
                        hash="same-hash",
                        size=1,
                        mtime_ns=1,
                        owner_index="TaskOrder/内容索引.md",
                        file_status="missing",
                        summary_status="missing",
                        summary=add_marker(MISSING_MARKER, "missing summary"),
                        first_seen_at="2026-01-01T00:00:00+00:00",
                        task_changed_at="2026-01-01T00:00:00+00:00",
                    ).to_json(),
                    "TaskOrder/candidate.md": FileRecord(
                        rel="TaskOrder/candidate.md",
                        hash="same-hash",
                        size=1,
                        mtime_ns=1,
                        owner_index="TaskOrder/内容索引.md",
                        summary_status="done",
                        summary="candidate summary",
                    ).to_json(),
                },
                "indexes": {},
            },
        )
        tasks = build_tasks(root, task_order_state, limit=None)
        assert tasks[0]["source_note"] == "TaskOrder/same-day.md"
        missing_task = next(task for task in tasks if task["source_note"] == "TaskOrder/missing.md")
        assert missing_task["missing_dir"] == "TaskOrder"
        assert missing_task["high_confidence_move_candidates"] == ["TaskOrder/candidate.md"]

        odd_link = "- [Odd](<Odd)/内容索引.md>)（1 篇）：odd summary"
        odd_match = BULLET_RE.match(odd_link)
        assert odd_match
        assert odd_match.group("link") == "<Odd)/内容索引.md>"
        assert odd_match.group("link_meta") == "（1 篇）"
        assert odd_match.group("summary") == "odd summary"

        with (root / ".gitignore").open("a", encoding="utf-8") as gitignore:
            gitignore.write("/ManualParent/IgnoredChild\n")
        manual_parent = root / "ManualParent"
        ignored_child = manual_parent / "IgnoredChild"
        ignored_child.mkdir(parents=True)
        (manual_parent / "parent.md").write_text("parent\n", encoding="utf-8")
        (ignored_child / INDEX_FILENAME).write_text("# ignored child\n", encoding="utf-8")
        (manual_parent / INDEX_FILENAME).write_text(
            "# ManualParent 内容索引\n\n"
            "## 子文件夹\n\n"
            "<!-- INDEX:BEGIN children -->\n"
            "- [IgnoredChild](IgnoredChild/内容索引.md)（2 篇）：manual child summary\n"
            "<!-- INDEX:END children -->\n\n"
            "## 笔记\n\n"
            "<!-- INDEX:BEGIN notes -->\n"
            "<!-- INDEX:END notes -->\n",
            encoding="utf-8",
        )
        plan = build_plan(root, state_path, migrate=True)
        write_plan(plan)
        text = (manual_parent / INDEX_FILENAME).read_text(encoding="utf-8")
        assert "- [IgnoredChild](IgnoredChild/内容索引.md)（2 篇）：manual child summary" in text

        excluded = root / "Excluded"
        excluded.mkdir()
        for idx in range(5):
            (excluded / f"n{idx}.md").write_text(f"excluded {idx}\n", encoding="utf-8")
        plan = build_plan(root, state_path, migrate=True)
        write_plan(plan)
        excluded_index = "Excluded/内容索引.md"
        assert (excluded / INDEX_FILENAME).exists()

        excluded_dirs = normalize_excluded_dirs(root, ["Excluded"])
        excluded_plan = build_plan(root, state_path, migrate=True, excluded_dirs=excluded_dirs)
        preview = exclusion_preview(excluded_plan)
        assert preview["cleanup_required"]
        assert preview["index_deletes"] == [excluded_index]
        assert any(entry["child_index"] == excluded_index for entry in preview["child_entries"])
        assert {entry["source_note"] for entry in preview["note_entries"]} == set()
        assert excluded_index not in excluded_plan.actual_index_paths
        assert INDEX_FILENAME in excluded_plan.index_paths
        assert excluded_index not in excluded_plan.indexes[INDEX_FILENAME]["children"]
        assert INDEX_FILENAME in excluded_plan.index_text_updates
        write_plan(excluded_plan)
        assert not (excluded / INDEX_FILENAME).exists()
        root_text = root_index_path.read_text(encoding="utf-8")
        assert excluded_index not in root_text
        excluded_state = load_state(state_path)
        assert not any(rel.startswith("Excluded/") for rel in excluded_state["files"])

        excluded_small = root / "ExcludedSmall"
        excluded_small.mkdir()
        (excluded_small / "small.md").write_text("excluded small\n", encoding="utf-8")
        plan = build_plan(root, state_path, migrate=True, excluded_dirs=excluded_dirs)
        write_plan(plan)
        assert "ExcludedSmall/small.md" in root_index_path.read_text(encoding="utf-8")
        excluded_dirs = normalize_excluded_dirs(root, ["Excluded", "ExcludedSmall"])
        excluded_plan = build_plan(root, state_path, migrate=True, excluded_dirs=excluded_dirs)
        preview = exclusion_preview(excluded_plan)
        assert any(entry["source_note"] == "ExcludedSmall/small.md" for entry in preview["note_entries"])
        write_plan(excluded_plan)
        assert "ExcludedSmall/small.md" not in root_index_path.read_text(encoding="utf-8")

        move_source = root / "IncludedMove"
        move_source.mkdir()
        (move_source / "old.md").write_text("move into excluded\n", encoding="utf-8")
        plan = build_plan(root, state_path, migrate=True, excluded_dirs=excluded_dirs)
        write_plan(plan)
        assert "IncludedMove/old.md" in load_state(state_path)["files"]
        shutil.move(str(move_source / "old.md"), str(excluded_small / "moved.md"))
        excluded_plan = build_plan(root, state_path, migrate=True, excluded_dirs=excluded_dirs)
        preview = exclusion_preview(excluded_plan)
        assert any(entry["source_note"] == "IncludedMove/old.md" for entry in preview["note_entries"])
        write_plan(excluded_plan)
        assert "IncludedMove/old.md" not in load_state(state_path)["files"]
        assert "IncludedMove/old.md" not in root_index_path.read_text(encoding="utf-8")

        validation = validate(root, "", include_gitignored=False, excluded_dirs=excluded_dirs)
        assert not validation["index_candidates"]
        assert not validation["coverage_missing"]
        assert not validation["duplicate_coverage"]
        assert not validation["misplaced_coverage"]
        assert not validation["child_coverage_missing"]
        assert not validation["duplicate_child_coverage"]
        assert not validation["misplaced_child_coverage"]

        reset_root = root / "ResetSummary"
        reset_root.mkdir()
        (reset_root / "live.md").write_text("live\n", encoding="utf-8")
        (reset_root / "Child").mkdir()
        (reset_root / "Child" / INDEX_FILENAME).write_text("# Child\n", encoding="utf-8")
        (reset_root / INDEX_FILENAME).write_text(
            "# ResetSummary\n\n"
            "## 子文件夹\n\n"
            "<!-- INDEX:BEGIN children -->\n"
            "- [Child](Child/内容索引.md)：child summary\n"
            "<!-- INDEX:END children -->\n\n"
            "## 笔记\n\n"
            "<!-- INDEX:BEGIN notes -->\n"
            "1. [live](live.md)：live summary\n"
            "2. [missing](missing.md)：INDEX_MISSING missing summary\n"
            "<!-- INDEX:END notes -->\n",
            encoding="utf-8",
        )
        reset_state_path = reset_root / STATE_REL
        write_json_atomic(
            reset_state_path,
            {
                "version": 2,
                "files": {
                    "live.md": FileRecord(
                        rel="live.md",
                        hash="live",
                        size=4,
                        mtime_ns=1,
                        owner_index=INDEX_FILENAME,
                        summary_status="done",
                        summary="live summary",
                    ).to_json(),
                    "missing.md": FileRecord(
                        rel="missing.md",
                        hash="missing",
                        size=0,
                        mtime_ns=0,
                        owner_index=INDEX_FILENAME,
                        file_status="missing",
                        summary_status="missing",
                        summary="INDEX_MISSING missing summary",
                    ).to_json(),
                },
                "indexes": {},
            },
        )
        preview = reset_summary_memory(
            reset_root,
            reset_state_path,
            reset_root / BACKUPS_REL,
            write=False,
        )
        assert preview["state_resets"] == 1
        assert preview["index_entry_resets"] == 2
        assert "live summary" in (reset_root / INDEX_FILENAME).read_text(encoding="utf-8")
        reset_result = reset_summary_memory(
            reset_root,
            reset_state_path,
            reset_root / BACKUPS_REL,
            write=True,
        )
        reset_text = (reset_root / INDEX_FILENAME).read_text(encoding="utf-8")
        assert "- [Child](Child/内容索引.md)：INDEX_TODO" in reset_text
        assert "1. [live](live.md)：INDEX_TODO" in reset_text
        assert "2. [missing](missing.md)：INDEX_MISSING missing summary" in reset_text
        reset_state = load_state(reset_state_path)
        assert reset_state["files"]["live.md"]["summary_status"] == "todo"
        assert reset_state["files"]["live.md"]["summary"] == TODO_MARKER
        assert reset_state["files"]["missing.md"]["summary_status"] == "missing"
        assert (reset_root / reset_result["backup"] / "indexes" / INDEX_FILENAME).exists()
        reset_tasks = json.loads((reset_root / TASKS_REL).read_text(encoding="utf-8"))
        assert reset_tasks["task_count"] == 2
    print("self-test: ok")


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Incrementally maintain Obsidian 内容索引.md files.")
    parser.add_argument("--root", default=".", help="Vault root. Defaults to current directory or nearest Git vault.")
    parser.add_argument("--state", default=STATE_REL, help="State JSON path, relative to root by default.")
    parser.add_argument("--scope", default="", help="Optional relative folder scope.")
    parser.add_argument(
        "--exclude",
        action="append",
        default=[],
        help="Relative folder to exclude from all content indexes. May be repeated.",
    )
    parser.add_argument(
        "--include-gitignored",
        action="store_true",
        help="Include gitignored notes. Use only for local/private maintenance.",
    )
    parser.add_argument(
        "--rename-event",
        action="append",
        default=[],
        help="Recorded Markdown rename as JSON with old_path and new_path. May be repeated.",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    for name in ("scan", "sync"):
        cmd = sub.add_parser(name)
        cmd.add_argument("--show-paths", action="store_true")
        cmd.add_argument("--migrate", action="store_true", help="Add managed blocks to legacy indexes.")
        cmd.add_argument("--no-create-indexes", action="store_true", help="Do not create missing 内容索引.md files.")
        cmd.add_argument(
            "--prune-missing",
            action="store_true",
            help="Remove already-missing source-note entries from indexes and state.",
        )
        if name == "sync":
            cmd.add_argument("--write", action="store_true", help="Write index and state changes.")
            cmd.add_argument("--todo-report", action="store_true", help="Write runtime/TODO.md after sync.")
            cmd.add_argument(
                "--only-if-index-candidate",
                action="store_true",
                help="Write only when the sparse topology requires a new 内容索引.md.",
            )
            cmd.add_argument(
                "--allow-large-todo-reset",
                action="store_true",
                help="Allow many existing summaries to be reset to INDEX_TODO after manual review.",
            )

    validate_cmd = sub.add_parser("validate")
    validate_cmd.add_argument("--show-paths", action="store_true")

    check_cmd = sub.add_parser("check-indexes")
    check_cmd.add_argument("--show-paths", action="store_true")
    check_cmd.add_argument("--json", action="store_true")

    preview_cmd = sub.add_parser("preview-exclusions")
    preview_cmd.add_argument("--json", action="store_true")

    todo_cmd = sub.add_parser("todo")
    todo_cmd.add_argument("--write", action="store_true")
    todo_cmd.add_argument("--limit", type=int, default=None)

    reset_cmd = sub.add_parser(
        "reset-summaries",
        help="Reset all existing-note and child-index summaries to INDEX_TODO.",
    )
    reset_cmd.add_argument("--write", action="store_true", help="Write reset state, indexes, tasks, and backup.")
    reset_cmd.add_argument(
        "--backup-dir",
        default=BACKUPS_REL,
        help="Backup directory relative to the vault root.",
    )

    prune_cmd = sub.add_parser("prune-missing")
    prune_cmd.add_argument("--path", action="append", required=True, help="Confirmed deleted source-note path.")
    prune_cmd.add_argument("--write", action="store_true")
    prune_cmd.add_argument("--todo-report", action="store_true")

    migrate_cmd = sub.add_parser("migrate")
    migrate_cmd.add_argument("--write", action="store_true")

    sub.add_parser("self-test")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv or sys.argv[1:])
    root = find_vault_root(Path(args.root))
    state_path = rel_to_path(root, args.state) if not Path(args.state).is_absolute() else Path(args.state)
    if args.state == STATE_REL and not state_path.exists():
        legacy_state_path = rel_to_path(root, LEGACY_STATE_REL)
        if legacy_state_path.exists():
            state_path.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(legacy_state_path, state_path)
    scope_rel = normalize_rel_string(args.scope)
    try:
        excluded_dirs = normalize_excluded_dirs(root, args.exclude)
        rename_events = normalize_rename_events(root, args.rename_event)
    except ValueError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2

    if args.command == "self-test":
        run_self_test()
        return 0

    if args.command == "check-indexes":
        note_paths = {
            rel
            for rel in collect_note_paths(root, include_gitignored=args.include_gitignored)
            if not is_excluded(rel, excluded_dirs)
        }
        actual_index_paths = {
            rel
            for rel in collect_index_paths(root, "", args.include_gitignored)
            if not is_excluded(dir_rel_for_index(rel), excluded_dirs)
        }
        topology = build_index_topology(note_paths, actual_index_paths)
        candidates = sorted(
            rel for rel in topology.candidates if index_is_under_scope(rel, scope_rel)
        )
        if args.json:
            print(
                json.dumps(
                    {
                        "max_index_entries": MAX_INDEX_ENTRIES,
                        "max_note_lift": MAX_NOTE_LIFT,
                        "index_candidates": [
                            {
                                "index": rel,
                                **{
                                    key: value
                                    for key, value in topology.meta_by_index[rel].items()
                                    if key != "children"
                                },
                            }
                            for rel in candidates
                        ],
                    },
                    ensure_ascii=False,
                    indent=2,
                )
            )
        else:
            print("content-index check-indexes")
            print(f"max_index_entries: {MAX_INDEX_ENTRIES}")
            print(f"max_note_lift: {MAX_NOTE_LIFT}")
            print(f"index_candidates: {len(candidates)}")
            if args.show_paths:
                print_path_group("index candidates", candidates)
        return 0

    if args.command == "preview-exclusions":
        plan = build_plan(
            root,
            state_path,
            scope_rel,
            include_gitignored=args.include_gitignored,
            excluded_dirs=excluded_dirs,
        )
        preview = exclusion_preview(plan)
        if args.json:
            print(json.dumps(preview, ensure_ascii=False, indent=2))
        else:
            print("content-index exclusion preview")
            print(f"cleanup_required: {'yes' if preview['cleanup_required'] else 'no'}")
            print_path_group("index deletes", preview["index_deletes"])
            print_path_group(
                "note entry removals",
                [f"{entry['owner_index']} -> {entry['source_note']}" for entry in preview["note_entries"]],
            )
            print_path_group(
                "child entry removals",
                [f"{entry['owner_index']} -> {entry['child_index']}" for entry in preview["child_entries"]],
            )
        return 0

    if args.command in {"scan", "sync"}:
        plan = build_plan(
            root,
            state_path,
            scope_rel,
            include_gitignored=args.include_gitignored,
            migrate=args.migrate,
            create_indexes=not args.no_create_indexes,
            prune_missing=args.prune_missing,
            excluded_dirs=excluded_dirs,
            rename_events=rename_events,
        )
        print_plan_summary(plan, show_paths=args.show_paths)
        if args.command == "sync":
            if args.write:
                if (
                    args.only_if_index_candidate
                    and not plan.index_candidates
                    and not plan.event_renames
                    and not exclusion_preview(plan)["cleanup_required"]
                ):
                    print("written: no")
                    print("skipped: no_index_candidate")
                    return 0
                if scope_rel and exclusion_preview(plan)["cleanup_required"]:
                    print(
                        "error: exclusion_cleanup_requires_full_sync: rerun without --scope",
                        file=sys.stderr,
                    )
                    return 2
                try:
                    write_plan(plan, allow_large_todo_reset=args.allow_large_todo_reset)
                except RuntimeError as exc:
                    print(f"error: {exc}", file=sys.stderr)
                    return 2
                print("written: yes")
                if args.todo_report:
                    todo_path = rel_to_path(root, TODO_REL)
                    tasks_path = rel_to_path(root, TASKS_REL)
                    report_rel = write_todo_report(root, state_path, todo_path, limit=None)
                    tasks_rel = write_tasks_file(root, state_path, tasks_path, limit=None)
                    print(f"todo_report: {report_rel}")
                    print(f"tasks_json: {tasks_rel}")
            else:
                print("written: no")
        return 0

    if args.command == "validate":
        result = validate(
            root,
            scope_rel,
            include_gitignored=args.include_gitignored,
            excluded_dirs=excluded_dirs,
        )
        print_validation(result, show_paths=args.show_paths)
        failures = (
            len(result["index_candidates"])
            + len(result["coverage_missing"])
            + len(result["duplicate_coverage"])
            + len(result["misplaced_coverage"])
            + len(result["lift_limit_violations"])
            + len(result["child_coverage_missing"])
            + len(result["duplicate_child_coverage"])
            + len(result["misplaced_child_coverage"])
            + len(result["broken_note_links"])
            + len(result["broken_child_links"])
        )
        return 1 if failures else 0

    if args.command == "todo":
        todo_path = rel_to_path(root, TODO_REL)
        if not args.write:
            state = load_state(state_path)
            counts: dict[str, int] = {}
            for record in state.get("files", {}).values():
                status = record.get("summary_status", "unknown")
                if status in {"todo", "review", "missing", "moved", "private"}:
                    counts[status] = counts.get(status, 0) + 1
            print("content-index todo")
            for status in ("todo", "review", "missing", "moved", "private"):
                print(f"{status}: {counts.get(status, 0)}")
            print("written: no")
        else:
            report_rel = write_todo_report(root, state_path, todo_path, limit=args.limit)
            tasks_path = rel_to_path(root, TASKS_REL)
            tasks_rel = write_tasks_file(root, state_path, tasks_path, limit=args.limit)
            print(f"written: {report_rel}")
            print(f"tasks_json: {tasks_rel}")
        return 0

    if args.command == "reset-summaries":
        backup_root = (
            rel_to_path(root, args.backup_dir)
            if not Path(args.backup_dir).is_absolute()
            else Path(args.backup_dir)
        )
        result = reset_summary_memory(root, state_path, backup_root, write=args.write)
        print_summary_reset(result)
        return 0

    if args.command == "prune-missing":
        try:
            result = prune_missing_entries(root, state_path, set(args.path), write=args.write)
        except RuntimeError as exc:
            print(f"error: {exc}", file=sys.stderr)
            return 2
        print("content-index prune-missing")
        print(f"requested: {result['requested']}")
        print(f"removed: {result['removed']}")
        print(f"index_updates: {result['index_updates']}")
        for rel in result["paths"]:
            print(f"path: {rel}")
            candidates = result["high_confidence_move_candidates"].get(rel, [])
            for candidate in candidates:
                print(f"high_confidence_move_candidate: {rel} -> {candidate}")
        print(f"written: {'yes' if args.write else 'no'}")
        if args.write and args.todo_report:
            todo_path = rel_to_path(root, TODO_REL)
            tasks_path = rel_to_path(root, TASKS_REL)
            report_rel = write_todo_report(root, state_path, todo_path, limit=None)
            tasks_rel = write_tasks_file(root, state_path, tasks_path, limit=None)
            print(f"todo_report: {report_rel}")
            print(f"tasks_json: {tasks_rel}")
        return 0

    if args.command == "migrate":
        return run_migrate(root, scope_rel, include_gitignored=args.include_gitignored, write=args.write)

    raise AssertionError(args.command)


if __name__ == "__main__":
    raise SystemExit(main())
