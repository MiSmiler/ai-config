#!/usr/bin/env python3
"""Manage cross-device ext:// external directory aliases (ext-paths.yaml & ext-paths.local.yaml)."""

from __future__ import annotations

import argparse
import fnmatch
import json
import os
import re
import sys
from pathlib import Path
from typing import Any

REGISTRY_FILE = "ext-paths.yaml"
LOCAL_FILE = "ext-paths.local.yaml"
GITIGNORE_FILE = ".gitignore"
EXCLUDED_DIRS = {".git", ".agents", ".pi", ".vscode", "temp", "node_modules"}

NAME_RE = re.compile(r"^[a-zA-Z0-9](?:[a-zA-Z0-9._-]*[a-zA-Z0-9])?$")
EXT_URI_RE = re.compile(r"ext://([a-zA-Z0-9][a-zA-Z0-9._-]*)(/[^\s`'\"\)\]>，。；：、）】》”’]*)?")
TRAILING_PUNCT = ".,;:!?"
_UNESCAPE_MAP = {"\\": "\\", "n": "\n", "t": "\t", '"': '"'}


def configure_utf8_stdio() -> None:
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8")
            except Exception:
                pass


def emit(data: Any) -> None:
    print(json.dumps(data, ensure_ascii=False, indent=2))


def find_repo_root(explicit_root: str | None = None) -> Path:
    if explicit_root is not None:
        root = Path(os.path.expanduser(explicit_root)).resolve()
        if not root.is_dir():
            raise ValueError(f"Specified --repo-root does not exist or is not a directory: '{explicit_root}'")
        return root
    cwd = Path.cwd().resolve()
    for parent in (cwd, *cwd.parents):
        if (parent / ".git").exists() or (parent / "AGENTS.md").exists():
            return parent
    return cwd


def validate_name(name: str) -> str:
    if not NAME_RE.match(name):
        raise ValueError(
            f"Invalid project name '{name}'. Start and end with a letter or digit; only letters, digits, '.', '_', '-' allowed."
        )
    return name


def validate_single_line(value: str, label: str) -> str:
    if "\n" in value or "\r" in value:
        raise ValueError(f"{label} must be a single line.")
    cleaned = value.strip()
    if not cleaned:
        raise ValueError(f"{label} cannot be empty.")
    return cleaned


def validate_local_path(raw_path: str) -> str:
    cleaned = validate_single_line(raw_path, "Local path")
    expanded = Path(os.path.expanduser(cleaned))
    if not expanded.is_absolute():
        raise ValueError(f"Local path must be absolute: '{cleaned}'")
    return cleaned


def _parse_scalar(raw: str, lineno: int, filename: str) -> str | None:
    s = raw.strip()
    if not s or s.startswith("#") or s in ("null", "Null", "NULL", "~"):
        return None

    if s[0] == "'":
        i = 1
        chars: list[str] = []
        while i < len(s):
            if s[i] == "'":
                if i + 1 < len(s) and s[i + 1] == "'":
                    chars.append("'")
                    i += 2
                    continue
                rest = s[i + 1:].strip()
                if rest and not rest.startswith("#"):
                    raise ValueError(f"{filename}:{lineno}: unexpected trailing content after closing quote")
                return "".join(chars)
            chars.append(s[i])
            i += 1
        raise ValueError(f"{filename}:{lineno}: unclosed single quote")

    if s[0] == '"':
        i = 1
        chars = []
        while i < len(s):
            if s[i] == "\\" and i + 1 < len(s):
                nxt = s[i + 1]
                chars.append(_UNESCAPE_MAP.get(nxt, "\\" + nxt))
                i += 2
                continue
            if s[i] == '"':
                rest = s[i + 1:].strip()
                if rest and not rest.startswith("#"):
                    raise ValueError(f"{filename}:{lineno}: unexpected trailing content after closing quote")
                return "".join(chars)
            chars.append(s[i])
            i += 1
        raise ValueError(f"{filename}:{lineno}: unclosed double quote")

    comment_idx = s.find(" #")
    if comment_idx != -1:
        s = s[:comment_idx].rstrip()
    if not s or s in ("null", "Null", "NULL", "~"):
        return None
    return s


def _format_scalar(value: str, always_quote: bool = False) -> str:
    if "\n" in value or "\r" in value:
        raise ValueError("Multiline values are not supported.")
    needs_quote = (
        always_quote
        or value == ""
        or value.strip() != value
        or value in ("null", "Null", "NULL", "~", "true", "false", "True", "False")
        or any(ch in value for ch in (":", "#", "'", '"', "\\", "{", "}", "[", "]", "&", "*", "!", "|", ">", "%", "@", "`"))
    )
    if needs_quote:
        return "'" + value.replace("'", "''") + "'"
    return value


def load_kv(path: Path) -> dict[str, str | None]:
    if not path.exists():
        return {}
    data: dict[str, str | None] = {}
    for lineno, raw_line in enumerate(path.read_text(encoding="utf-8").splitlines(), start=1):
        stripped = raw_line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if raw_line[0] in (" ", "\t"):
            raise ValueError(f"{path.name}:{lineno}: unexpected indentation (expected flat 'name: value')")
        if ":" not in stripped:
            raise ValueError(f"{path.name}:{lineno}: expected '<name>: <value>'")
        key, val = stripped.split(":", 1)
        name = validate_name(key.strip().strip("'\""))
        parsed = _parse_scalar(val, lineno, path.name)
        data[name] = parsed if parsed != "" else None
    return data


def save_kv(path: Path, data: dict[str, str | None], header: list[str], quote_values: bool) -> None:
    lines = [*header, ""]
    for name, val in data.items():
        validate_name(name)
        if val is None:
            lines.append(f"{name}: null")
        else:
            lines.append(f"{name}: {_format_scalar(val, always_quote=quote_values)}")
    content = "\n".join(lines).rstrip() + "\n"
    path.write_text(content, encoding="utf-8", newline="\n")


def load_registry(repo_root: Path) -> dict[str, str]:
    raw = load_kv(repo_root / REGISTRY_FILE)
    return {k: (v or "") for k, v in raw.items()}


def save_registry(repo_root: Path, registry: dict[str, str]) -> None:
    save_kv(
        repo_root / REGISTRY_FILE,
        {k: v for k, v in registry.items()},
        header=[
            "# 外部项目路径注册表（git 追踪）",
            "# 文档中通过 ext://<name> 或 ext://<name>/<相对路径> 引用",
        ],
        quote_values=False,
    )


def load_local_map(repo_root: Path) -> dict[str, str | None]:
    return load_kv(repo_root / LOCAL_FILE)


def save_local_map(repo_root: Path, local_map: dict[str, str | None]) -> None:
    save_kv(
        repo_root / LOCAL_FILE,
        local_map,
        header=[
            "# 本机外部路径映射（git 忽略，各设备独立维护）",
            "# 某项目暂不在本机时记为 null",
        ],
        quote_values=True,
    )


def parse_ext_uri(raw_uri: str) -> tuple[str, str | None]:
    uri = raw_uri.strip().strip("`")
    body = uri[len("ext://"):] if uri.startswith("ext://") else uri
    body = body.replace("\\", "/").strip("/")
    if not body:
        raise ValueError(f"Empty ext URI: '{raw_uri}'")
    parts = body.split("/", 1)
    name = validate_name(parts[0])
    subpath: str | None = None
    if len(parts) == 2 and parts[1]:
        sub_parts = [p for p in parts[1].split("/") if p and p != "."]
        if any(p == ".." for p in sub_parts):
            raise ValueError(f"Path traversal ('..') is not allowed: '{raw_uri}'")
        if sub_parts:
            subpath = "/".join(sub_parts)
    return name, subpath


def evaluate_entry(
    name: str,
    registry: dict[str, str],
    local_map: dict[str, str | None],
    subpath: str | None = None,
) -> dict[str, Any]:
    canonical_uri = f"ext://{name}" + (f"/{subpath}" if subpath else "")
    if name not in registry:
        return {
            "uri": canonical_uri,
            "name": name,
            "subpath": subpath,
            "status": "unregistered",
            "description": None,
            "root_path": None,
            "resolved_path": None,
        }

    desc = registry[name]
    if name not in local_map:
        return {
            "uri": canonical_uri,
            "name": name,
            "subpath": subpath,
            "status": "unmapped",
            "description": desc,
            "root_path": None,
            "resolved_path": None,
        }

    mapped = local_map[name]
    if mapped is None or not mapped.strip():
        return {
            "uri": canonical_uri,
            "name": name,
            "subpath": subpath,
            "status": "unavailable",
            "description": desc,
            "root_path": None,
            "resolved_path": None,
        }

    root_path = Path(os.path.expanduser(mapped))
    target_path = root_path.joinpath(*subpath.split("/")) if subpath else root_path
    if not root_path.exists():
        status = "missing_root"
    elif subpath and not target_path.exists():
        status = "missing_subpath"
    else:
        status = "ok"

    return {
        "uri": canonical_uri,
        "name": name,
        "subpath": subpath,
        "status": status,
        "description": desc,
        "root_path": str(root_path),
        "resolved_path": str(target_path),
    }


def check_gitignore(repo_root: Path) -> bool:
    gitignore = repo_root / GITIGNORE_FILE
    if not gitignore.exists():
        return False
    for raw_line in gitignore.read_text(encoding="utf-8", errors="replace").splitlines():
        line = raw_line.split("#", 1)[0].strip()
        if not line or line.startswith("!"):
            continue
        pattern = line.lstrip("/")
        if pattern == LOCAL_FILE or fnmatch.fnmatch(LOCAL_FILE, pattern):
            return True
    return False


def scan_markdown_refs(repo_root: Path) -> list[dict[str, Any]]:
    refs: list[dict[str, Any]] = []
    for root, dirs, files in os.walk(repo_root):
        dirs[:] = [d for d in dirs if d not in EXCLUDED_DIRS]
        for filename in sorted(files):
            if not filename.endswith(".md"):
                continue
            file_path = Path(root) / filename
            rel_file = file_path.relative_to(repo_root).as_posix()
            text = file_path.read_text(encoding="utf-8", errors="replace")
            for lineno, line in enumerate(text.splitlines(), start=1):
                for match in EXT_URI_RE.finditer(line):
                    raw = match.group(0).rstrip(TRAILING_PUNCT)
                    body = raw[len("ext://"):]
                    name = body.split("/", 1)[0].rstrip(TRAILING_PUNCT)
                    if not name:
                        continue
                    refs.append({"name": name, "uri": raw, "file": rel_file, "line": lineno})
    return refs


def cmd_resolve(args: argparse.Namespace, repo_root: Path) -> int:
    name, subpath = parse_ext_uri(args.uri)
    result = evaluate_entry(name, load_registry(repo_root), load_local_map(repo_root), subpath)
    emit(result)
    return 0 if result["status"] == "ok" else 1


def cmd_register(args: argparse.Namespace, repo_root: Path) -> int:
    name = validate_name(args.name)
    desc = validate_single_line(args.desc, "Description")
    local_path: str | None = None
    if args.path is not None:
        local_path = validate_local_path(args.path)

    registry = load_registry(repo_root)
    existed = name in registry
    registry[name] = desc
    save_registry(repo_root, registry)

    result: dict[str, Any] = {
        "action": "updated" if existed else "registered",
        "name": name,
        "description": desc,
    }
    if args.null or local_path is not None:
        local_map = load_local_map(repo_root)
        if args.null:
            local_map[name] = None
            result["local_path"] = None
        else:
            local_map[name] = local_path
            result["local_path"] = local_path
            result["exists"] = Path(os.path.expanduser(local_path)).exists()
        save_local_map(repo_root, local_map)

    emit(result)
    return 0


def cmd_map(args: argparse.Namespace, repo_root: Path) -> int:
    name = validate_name(args.name)
    if args.null and args.path is not None:
        raise ValueError("Cannot specify both a local path and --null.")
    if not args.null and args.path is None:
        raise ValueError("Provide a local absolute path or pass --null.")

    registry = load_registry(repo_root)
    if name not in registry:
        raise ValueError(f"'{name}' is not registered in {REGISTRY_FILE}. Run 'register' first.")

    local_map = load_local_map(repo_root)
    if args.null:
        local_map[name] = None
        save_local_map(repo_root, local_map)
        emit({"action": "mapped", "name": name, "local_path": None})
        return 0

    local_path = validate_local_path(args.path)
    local_map[name] = local_path
    save_local_map(repo_root, local_map)
    emit({
        "action": "mapped",
        "name": name,
        "local_path": local_path,
        "exists": Path(os.path.expanduser(local_path)).exists(),
    })
    return 0


def cmd_unmap(args: argparse.Namespace, repo_root: Path) -> int:
    name = validate_name(args.name)
    local_map = load_local_map(repo_root)
    removed = local_map.pop(name, "__missing__") != "__missing__"
    if removed:
        save_local_map(repo_root, local_map)
    emit({"action": "unmapped", "name": name, "removed": removed})
    return 0


def cmd_remove(args: argparse.Namespace, repo_root: Path) -> int:
    name = validate_name(args.name)
    registry = load_registry(repo_root)
    removed_reg = registry.pop(name, None) is not None
    if removed_reg:
        save_registry(repo_root, registry)

    local_map = load_local_map(repo_root)
    removed_local = local_map.pop(name, "__missing__") != "__missing__"
    if removed_local:
        save_local_map(repo_root, local_map)

    emit({
        "action": "removed",
        "name": name,
        "removed_from_registry": removed_reg,
        "removed_from_local": removed_local,
    })
    return 0


def cmd_check(_args: argparse.Namespace, repo_root: Path) -> int:
    registry = load_registry(repo_root)
    local_map = load_local_map(repo_root)
    gitignore_ok = check_gitignore(repo_root)

    entries = []
    counts = {"ok": 0, "unmapped": 0, "unavailable": 0, "missing_root": 0}
    for name in registry:
        ev = evaluate_entry(name, registry, local_map)
        counts[ev["status"]] += 1
        entries.append({
            "name": name,
            "description": ev["description"],
            "status": ev["status"],
            "local_path": ev["root_path"],
        })

    stale_local = [{"name": k, "local_path": v} for k, v in local_map.items() if k not in registry]
    refs = scan_markdown_refs(repo_root)
    referenced = {r["name"] for r in refs}
    unregistered_refs = [r for r in refs if r["name"] not in registry]
    unused_entries = [name for name in registry if name not in referenced]

    has_issues = (
        not gitignore_ok
        or counts["unmapped"] > 0
        or counts["missing_root"] > 0
        or bool(stale_local)
        or bool(unregistered_refs)
    )

    emit({
        "repo_root": str(repo_root),
        "gitignore_ok": gitignore_ok,
        "summary": {
            "total_registered": len(registry),
            **counts,
            "stale_local": len(stale_local),
            "unregistered_refs": len(unregistered_refs),
            "unused_entries": len(unused_entries),
        },
        "entries": entries,
        "stale_local": stale_local,
        "unregistered_refs": unregistered_refs,
        "unused_entries": unused_entries,
    })
    return 1 if has_issues else 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Manage ext:// external directory aliases.")
    parser.add_argument(
        "--repo-root",
        default=None,
        help="Target repository root (defaults to auto-detect from current working directory)",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_res = sub.add_parser("resolve", help="Resolve an ext://<name>[/<subpath>] URI")
    p_res.add_argument("uri", help="Target ext:// URI")

    p_reg = sub.add_parser("register", help="Add or update a project in ext-paths.yaml")
    p_reg.add_argument("name", help="Project alias")
    p_reg.add_argument("--desc", required=True, help="Short project description")
    g_reg = p_reg.add_mutually_exclusive_group()
    g_reg.add_argument("--path", help="Local absolute path")
    g_reg.add_argument("--null", action="store_true", help="Mark as unavailable on this machine")

    p_map = sub.add_parser("map", help="Set local path mapping in ext-paths.local.yaml")
    p_map.add_argument("name", help="Registered project alias")
    p_map.add_argument("path", nargs="?", help="Local absolute path")
    p_map.add_argument("--null", action="store_true", help="Mark as unavailable on this machine")

    p_unmap = sub.add_parser("unmap", help="Remove an entry from ext-paths.local.yaml")
    p_unmap.add_argument("name", help="Project alias")

    p_rm = sub.add_parser("remove", help="Remove a project from both registry and local map")
    p_rm.add_argument("name", help="Project alias")

    sub.add_parser("check", help="Audit registry, local mappings, .gitignore, and Markdown refs")
    return parser


def main() -> int:
    configure_utf8_stdio()
    args = build_parser().parse_args()
    handlers = {
        "resolve": cmd_resolve,
        "register": cmd_register,
        "map": cmd_map,
        "unmap": cmd_unmap,
        "remove": cmd_remove,
        "check": cmd_check,
    }
    try:
        repo_root = find_repo_root(args.repo_root)
        return handlers[args.command](args, repo_root)
    except ValueError as exc:
        emit({"error": str(exc)})
        return 1


if __name__ == "__main__":
    sys.exit(main())
