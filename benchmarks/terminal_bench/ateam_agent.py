#!/usr/bin/env python3
"""
Terminal-Bench / Harbor adapter for ATeam-TUI (`ateam run`).

Usage with Terminal-Bench:
    PYTHONPATH=. tb run \\
      --dataset terminal-bench-core==0.1.1 \\
      --agent-import-path benchmarks.terminal_bench.ateam_agent:ATeamTerminalBenchAgent \\
      --agent-kwarg planner=codex \\
      --agent-kwarg worker=codex \\
      --agent-kwarg reviewer=codex \\
      --agent-kwarg timeout_seconds=600

Standalone smoke test (no Docker required):
    python3 benchmarks/terminal_bench/ateam_agent.py \\
      --instruction "Create hello.txt containing hello world" \\
      --workdir /tmp/tb-smoke \\
      --log-dir /tmp/tb-smoke-logs \\
      --dry-run
"""

from __future__ import annotations

import argparse
import base64
import fcntl
import io
import json
import os
import re
import shlex
import shutil
import subprocess
import tarfile
import tempfile
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Mapping, Sequence
from urllib.parse import urlsplit, urlunsplit

# Optional Terminal-Bench imports so this module works both inside `tb run`
# and standalone without installing `terminal-bench`.
try:
    from terminal_bench.agents.base_agent import AgentResult, BaseAgent  # type: ignore
    from terminal_bench.agents.failure_mode import FailureMode  # type: ignore
except ImportError:
    class FailureMode:  # type: ignore
        NONE = "none"
        AGENT_TIMEOUT = "agent_timeout"
        UNKNOWN_AGENT_ERROR = "unknown_agent_error"

    @dataclass
    class AgentResult:  # type: ignore
        total_input_tokens: int = 0
        total_output_tokens: int = 0
        failure_mode: Any = FailureMode.NONE
        timestamped_markers: list[tuple[float, str]] = field(default_factory=list)

    class BaseAgent:  # type: ignore
        def __init__(self, **kwargs: Any) -> None:
            pass


DEFAULT_PASSTHROUGH_ENV_VARS: tuple[str, ...] = (
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_BASE_URL",
    "OPENAI_API_KEY",
    "OPENAI_BASE_URL",
    "CODEX_API_KEY",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "OPENROUTER_API_KEY",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
)

PROXY_ENV_KEYS: frozenset[str] = frozenset(
    {"HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"}
)

DEFAULT_DOCKER_BRIDGE_HOST = "172.17.0.1"

DEFAULT_NO_PROXY_ENTRIES: tuple[str, ...] = (
    "localhost",
    "127.0.0.1",
    "::1",
    ".local",
)

LLM_BASE_URL_ENV_KEYS: tuple[str, ...] = (
    "OPENAI_BASE_URL",
    "ANTHROPIC_BASE_URL",
    "CODEX_BASE_URL",
    "GEMINI_BASE_URL",
    "OPENROUTER_BASE_URL",
)

SEARCH_ENGINE_SINKHOLE_HOSTS: tuple[str, ...] = (
    "www.google.com",
    "google.com",
    "www.bing.com",
    "bing.com",
    "duckduckgo.com",
    "api.duckduckgo.com",
    "search.brave.com",
    "stackoverflow.com",
    "www.stackoverflow.com",
)

_LOCALHOST_HOSTNAMES: frozenset[str] = frozenset(
    {"127.0.0.1", "localhost", "::1", "0.0.0.0"}
)
_VALID_HOSTNAME_RE = re.compile(r"^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$")
_MAX_AGENT_TIMEOUT_RE = re.compile(
    r"^\s*max_agent_timeout_sec\s*:\s*([0-9]+(?:\.[0-9]+)?)\s*(?:#.*)?$",
    re.MULTILINE,
)

CONTAINER_RUNTIME_DIR = "/opt/ateam-runtime"
CONTAINER_ATEAM_HOME = "/opt/ateam-home"
CONTAINER_CODEX_HOME = "/opt/ateam-codex-home"
SHORT_TIME_BUDGET_THRESHOLD_SECONDS = 360

_BUNDLE_THREAD_LOCK = threading.Lock()


def _parse_bool(value: Any, default: bool = False) -> bool:
    if isinstance(value, bool):
        return value
    if value is None:
        return default
    text = str(value).strip().lower()
    if text in {"1", "true", "yes", "y", "on"}:
        return True
    if text in {"0", "false", "no", "n", "off", ""}:
        return False
    return default


def _parse_optional_int(value: Any) -> int | None:
    if value is None or value == "":
        return None
    return int(value)


def _extract_url_hostname(raw_url: str) -> str | None:
    text = raw_url.strip()
    if not text:
        return None
    candidate = text if "://" in text else f"http://{text}"
    try:
        parsed = urlsplit(candidate)
    except ValueError:
        return None
    return parsed.hostname


def _parse_host_list(value: Sequence[str] | str | None) -> tuple[str, ...]:
    if value is None:
        return ()
    if isinstance(value, str):
        items = [part.strip() for part in value.split(",")]
    else:
        items = [str(part).strip() for part in value]
    seen: set[str] = set()
    result: list[str] = []
    for item in items:
        host = item.lower()
        if not host or host in seen or not _VALID_HOSTNAME_RE.match(host):
            continue
        seen.add(host)
        result.append(host)
    return tuple(result)


def resolve_container_proxy_url(
    host_proxy: str | None,
    explicit_proxy: str | None = None,
    bridge_host: str = DEFAULT_DOCKER_BRIDGE_HOST,
) -> str | None:
    """
    Resolve a proxy URL reachable from inside a Docker container.

    - If `explicit_proxy` is provided (and not `"auto"`), return it directly.
    - Otherwise inspect `host_proxy`: rewrite loopback hosts (`127.0.0.1`,
      `localhost`, `[::1]`, `0.0.0.0`) to `bridge_host` while preserving
      scheme, credentials, port, and path. Non-loopback proxies are returned
      unchanged.
    """
    if explicit_proxy is not None:
        cleaned_explicit = explicit_proxy.strip()
        if cleaned_explicit and cleaned_explicit.lower() != "auto":
            return cleaned_explicit

    if host_proxy is None:
        return None
    cleaned_host = host_proxy.strip()
    if not cleaned_host:
        return None

    has_scheme = "://" in cleaned_host
    candidate = cleaned_host if has_scheme else f"http://{cleaned_host}"
    try:
        parsed = urlsplit(candidate)
    except ValueError:
        return cleaned_host

    hostname = (parsed.hostname or "").lower()
    if hostname not in _LOCALHOST_HOSTNAMES:
        return cleaned_host

    target_host = bridge_host.strip()
    if ":" in target_host and not target_host.startswith("["):
        formatted_host = f"[{target_host}]"
    else:
        formatted_host = target_host

    userinfo = ""
    if parsed.username is not None:
        userinfo = parsed.username
        if parsed.password is not None:
            userinfo += f":{parsed.password}"
        userinfo += "@"

    port_part = f":{parsed.port}" if parsed.port is not None else ""
    new_netloc = f"{userinfo}{formatted_host}{port_part}"
    return urlunsplit((parsed.scheme, new_netloc, parsed.path, parsed.query, parsed.fragment))


def build_container_env_setup(
    *,
    env: Mapping[str, str] | None = None,
    env_vars: Sequence[str] = DEFAULT_PASSTHROUGH_ENV_VARS,
    allow_package_proxy: bool = False,
    package_proxy: str | None = None,
    bridge_host: str = DEFAULT_DOCKER_BRIDGE_HOST,
    pip_index_url: str | None = None,
    hf_endpoint: str | None = None,
    runtime_dir: str = CONTAINER_RUNTIME_DIR,
    ateam_home: str = CONTAINER_ATEAM_HOME,
    codex_home: str | None = None,
    codex_agent_mode: str | None = "agent-full-access",
    extra_no_proxy: Sequence[str] = (),
) -> list[str]:
    """
    Build container shell environment setup statements (`unset` / `export`).

    - When `allow_package_proxy=False` (default), all proxy env vars are unset
      and host proxy variables are not forwarded.
    - When `allow_package_proxy=True`, resolves a container-reachable proxy URL
      (honoring `package_proxy`, `HOST_CONTAINER_PROXY`, or rewritten host
      `HTTP_PROXY`/`HTTPS_PROXY`) and exports `HTTP_PROXY`/`HTTPS_PROXY` (plus
      lowercase variants) along with `NO_PROXY`/`no_proxy` preserving localhost
      and any configured LLM API hosts.
    - When `codex_agent_mode` is set (default `"agent-full-access"`), exports
      `INITIAL_AGENT_MODE` so `@agentclientprotocol/codex-acp` inside an already
      isolated Docker container skips failing nested `bwrap` sandboxes and
      redundant LLM `Guardian Review` round-trips.
    - Optionally exports `PIP_INDEX_URL` and `HF_ENDPOINT` when specified.
    """
    source_env: Mapping[str, str] = env if env is not None else {}
    lines: list[str] = [
        "unset HTTP_PROXY HTTPS_PROXY ALL_PROXY http_proxy https_proxy all_proxy",
        f'export PATH="{runtime_dir}/bin:$PATH"',
        f'export ATEAM_HOME="{ateam_home}"',
    ]
    if codex_home:
        lines.append(f'export CODEX_HOME="{codex_home}"')
    resolved_agent_mode = (codex_agent_mode or "").strip() or None
    if resolved_agent_mode:
        lines.append(f"export INITIAL_AGENT_MODE={shlex.quote(resolved_agent_mode)}")

    explicit_pip = (pip_index_url or "").strip() or None
    explicit_hf = (hf_endpoint or "").strip() or None

    if allow_package_proxy:
        host_container_proxy = (source_env.get("HOST_CONTAINER_PROXY") or "").strip() or None
        raw_http = (
            host_container_proxy
            or source_env.get("HTTP_PROXY")
            or source_env.get("http_proxy")
            or source_env.get("HTTPS_PROXY")
            or source_env.get("https_proxy")
        )
        raw_https = (
            host_container_proxy
            or source_env.get("HTTPS_PROXY")
            or source_env.get("https_proxy")
            or source_env.get("HTTP_PROXY")
            or source_env.get("http_proxy")
        )
        resolved_http = resolve_container_proxy_url(
            raw_http,
            explicit_proxy=package_proxy,
            bridge_host=bridge_host,
        )
        resolved_https = resolve_container_proxy_url(
            raw_https,
            explicit_proxy=package_proxy,
            bridge_host=bridge_host,
        )
        if resolved_http:
            lines.append(f"export HTTP_PROXY={shlex.quote(resolved_http)}")
            lines.append(f"export http_proxy={shlex.quote(resolved_http)}")
        if resolved_https:
            lines.append(f"export HTTPS_PROXY={shlex.quote(resolved_https)}")
            lines.append(f"export https_proxy={shlex.quote(resolved_https)}")

        if resolved_http or resolved_https:
            no_proxy_entries: list[str] = []
            seen_lower: set[str] = set()

            def _add_no_proxy(entry: str | None) -> None:
                if not entry:
                    return
                cleaned = entry.strip()
                key = cleaned.lower()
                if cleaned and key not in seen_lower:
                    seen_lower.add(key)
                    no_proxy_entries.append(cleaned)

            for default_entry in DEFAULT_NO_PROXY_ENTRIES:
                _add_no_proxy(default_entry)
            for raw_no_proxy in (source_env.get("NO_PROXY"), source_env.get("no_proxy")):
                if raw_no_proxy:
                    for token in raw_no_proxy.split(","):
                        _add_no_proxy(token)

            base_url_keys = list(LLM_BASE_URL_ENV_KEYS)
            for var in env_vars:
                if var.endswith("_BASE_URL") and var not in base_url_keys:
                    base_url_keys.append(var)
            for key in base_url_keys:
                raw_url = source_env.get(key)
                if raw_url:
                    _add_no_proxy(_extract_url_hostname(raw_url))

            for extra in extra_no_proxy:
                _add_no_proxy(extra)

            no_proxy_value = ",".join(no_proxy_entries)
            lines.append(f"export NO_PROXY={shlex.quote(no_proxy_value)}")
            lines.append(f"export no_proxy={shlex.quote(no_proxy_value)}")

    if explicit_pip:
        lines.append(f"export PIP_INDEX_URL={shlex.quote(explicit_pip)}")
    if explicit_hf:
        lines.append(f"export HF_ENDPOINT={shlex.quote(explicit_hf)}")

    skip_passthrough = set(PROXY_ENV_KEYS) | {"NO_PROXY", "no_proxy"}
    if explicit_pip:
        skip_passthrough.add("PIP_INDEX_URL")
    if explicit_hf:
        skip_passthrough.add("HF_ENDPOINT")

    for var in env_vars:
        if var in skip_passthrough:
            continue
        val = source_env.get(var)
        if not val:
            continue
        lines.append(f"export {var}={shlex.quote(val)}")

    return lines


def _extract_task_id_from_context(
    session: Any,
    logging_dir: Path | None = None,
) -> str | None:
    if logging_dir is not None:
        resolved = Path(logging_dir)
        # Terminal-Bench layout: .../<task_id>/<task_id>.<attempt>.<run_id>/agent-logs
        if resolved.name == "agent-logs" and len(resolved.parents) >= 2:
            candidate = resolved.parents[1].name.strip()
            if candidate:
                return candidate
        # Fallback: inspect trial folder name `<task_id>.<n>-of-<m>.<run_id>`
        parent_name = resolved.parent.name if resolved.name == "agent-logs" else resolved.name
        match = re.match(r"^(.+?)\.\d+-of-\d+\.", parent_name)
        if match:
            return match.group(1)

    container = getattr(session, "container", None)
    cname = getattr(container, "name", None)
    if isinstance(cname, str) and cname.strip():
        cleaned = cname.strip().lstrip("/")
        match = re.match(r"^(.+?)-\d+-of-\d+-", cleaned)
        if match:
            return match.group(1)
    return None


def _parse_task_yaml_agent_timeout(task_yaml_path: Path) -> float | None:
    try:
        content = task_yaml_path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None
    match = _MAX_AGENT_TIMEOUT_RE.search(content)
    if not match:
        return None
    try:
        val = float(match.group(1))
    except ValueError:
        return None
    return val if val > 0 else None


def detect_tb_task_timeout_seconds(
    session: Any,
    logging_dir: Path | None = None,
    dataset_cache_dirs: Sequence[Path] | None = None,
) -> float | None:
    """
    Detect Terminal-Bench's per-task `max_agent_timeout_sec` from session
    attributes or (when `TmuxSession` omits task config) from the cached
    `<task_id>/task.yaml` file.
    """
    for attr in ("max_agent_timeout_sec", "agent_timeout_sec", "timeout_sec"):
        val = getattr(session, attr, None)
        if isinstance(val, (int, float)) and val > 0:
            return float(val)
    task_cfg = getattr(session, "task_config", None) or getattr(session, "_task_config", None)
    if task_cfg is not None:
        val = getattr(task_cfg, "max_agent_timeout_sec", None)
        if isinstance(val, (int, float)) and val > 0:
            return float(val)

    task_id = _extract_task_id_from_context(session, logging_dir)
    if not task_id:
        return None

    roots = (
        tuple(Path(p).expanduser() for p in dataset_cache_dirs)
        if dataset_cache_dirs is not None
        else (Path.home() / ".cache" / "terminal-bench",)
    )
    # Match exact task_id or dot/dash normalized container-name variant
    normalized_task_id = task_id.replace(".", "-")
    for root in roots:
        if not root.exists() or not root.is_dir():
            continue
        direct = root / task_id / "task.yaml"
        if direct.is_file():
            parsed = _parse_task_yaml_agent_timeout(direct)
            if parsed is not None:
                return parsed
        for pattern in (f"*/*/{task_id}/task.yaml", f"*/{task_id}/task.yaml"):
            for found in root.glob(pattern):
                if found.is_file():
                    parsed = _parse_task_yaml_agent_timeout(found)
                    if parsed is not None:
                        return parsed
        # Fallback: match dot/dash normalized container-name variant (e.g. sanitize-git-repo-hard -> sanitize-git-repo.hard)
        for pattern in ("*/*/*/task.yaml", "*/*/task.yaml", "*/task.yaml"):
            for found in root.glob(pattern):
                if found.is_file() and found.parent.name.replace(".", "-") == normalized_task_id:
                    parsed = _parse_task_yaml_agent_timeout(found)
                    if parsed is not None:
                        return parsed
    return None


def build_time_budget_prompt(
    instruction: str,
    effective_timeout: int,
    threshold_seconds: int = SHORT_TIME_BUDGET_THRESHOLD_SECONDS,
) -> str:
    """
    Append a concise time-budget pacing note for short-deadline tasks so the
    worker converges on a verified end-to-end solution before TB's cutoff.
    """
    if effective_timeout <= 0 or effective_timeout > threshold_seconds:
        return instruction
    note = (
        f"\n\n[Time Budget Notice: You have ~{effective_timeout}s before this task times out. "
        "Prioritize a working end-to-end solution and verify all explicit deliverables early "
        "rather than over-exploring or running slow redundant builds.]"
    )
    return instruction.rstrip() + note


def wrap_command_with_hard_timeout(cmd: str, hard_timeout_seconds: int) -> str:
    """
    Wrap a shell command with `timeout -k 10` (or plain `timeout` on minimal
    busybox) when available so container processes cannot outlive TB's agent
    timeout and leak into subsequent test commands.
    """
    cap = max(30, int(hard_timeout_seconds))
    return (
        f"if timeout -k 1 1 true >/dev/null 2>&1; then "
        f"timeout -k 10 {cap} {cmd}; "
        f"elif command -v timeout >/dev/null 2>&1; then "
        f"timeout {cap} {cmd}; "
        f"else {cmd}; fi"
    )


def build_container_cleanup_command(runtime_dir: str = CONTAINER_RUNTIME_DIR) -> str:
    """
    Clean up any orphaned ATeam / codex-acp / interrupted apt/dpkg processes
    without disturbing completed user daemons (nginx, flask, jupyter, qemu, etc.),
    and repair any interrupted dpkg state so `run-tests.sh` never hits dpkg locks.

    Uses a bracketed first character in the `pkill -f` regex so `sh -c "..."`
    never matches its own command line and terminates itself prematurely.
    """
    if runtime_dir:
        first_char = runtime_dir[0]
        rest = re.sub(r"([.^$*+?()\[\]{}|\\])", r"\\\1", runtime_dir[1:])
        pkill_pattern = f"[{first_char}]{rest}"
    else:
        pkill_pattern = "[/]opt/ateam-runtime"
    quoted_pattern = shlex.quote(pkill_pattern)
    return (
        f"if command -v pkill >/dev/null 2>&1; then "
        f"pkill -TERM -f {quoted_pattern} 2>/dev/null || true; "
        f"pkill -TERM -x apt-get 2>/dev/null || true; "
        f"pkill -TERM -x apt 2>/dev/null || true; "
        f"pkill -TERM -x dpkg 2>/dev/null || true; "
        f"sleep 1; "
        f"pkill -KILL -f {quoted_pattern} 2>/dev/null || true; "
        f"pkill -KILL -x apt-get 2>/dev/null || true; "
        f"pkill -KILL -x apt 2>/dev/null || true; "
        f"pkill -KILL -x dpkg 2>/dev/null || true; "
        f"fi; "
        f"if command -v dpkg >/dev/null 2>&1 && [ -d /var/lib/dpkg/updates ] && "
        f"[ -n \"$(ls -A /var/lib/dpkg/updates 2>/dev/null)\" ]; then "
        f"DEBIAN_FRONTEND=noninteractive dpkg --configure -a >/dev/null 2>&1 || true; "
        f"fi"
    )


def build_hosts_sinkhole_command(
    hosts: Sequence[str] = SEARCH_ENGINE_SINKHOLE_HOSTS,
    hosts_file: str = "/etc/hosts",
) -> str:
    """
    Build an idempotent, non-fatal POSIX shell command that appends
    `127.0.0.1 <host>` entries to `hosts_file` when writable.
    """
    cleaned_hosts = _parse_host_list(hosts)
    if not cleaned_hosts:
        return ""
    quoted_file = shlex.quote(hosts_file)
    quoted_hosts = " ".join(shlex.quote(host) for host in cleaned_hosts)
    return (
        f"if [ -w {quoted_file} ]; then "
        f"if [ -s {quoted_file} ] && [ -n \"$(tail -c 1 {quoted_file} 2>/dev/null)\" ]; then "
        f"printf '\\n' >> {quoted_file} 2>/dev/null || true; "
        f"fi; "
        f"for h in {quoted_hosts}; do "
        f"grep -Fxq \"127.0.0.1 $h\" {quoted_file} 2>/dev/null "
        f"|| printf '127.0.0.1 %s\\n' \"$h\" >> {quoted_file} 2>/dev/null "
        f"|| true; "
        f"done; "
        f"fi"
    )


def _resolve_repo_root() -> Path:
    return Path(__file__).resolve().parents[2]


def _resolve_host_node() -> Path:
    found = shutil.which("node")
    if found:
        return Path(found).resolve()
    raise FileNotFoundError("Could not locate host `node` binary on PATH")


def _resolve_host_codex_acp_dir() -> Path | None:
    found = shutil.which("codex-acp")
    if not found:
        return None
    resolved = Path(found).resolve()
    # Expected layout: .../@agentclientprotocol/codex-acp/dist/index.js
    candidate = resolved.parent.parent
    if (candidate / "package.json").exists() and (candidate / "dist" / "index.js").exists():
        return candidate
    return None


def _resolve_host_libatomic() -> Path | None:
    for candidate in (
        Path("/lib/x86_64-linux-gnu/libatomic.so.1"),
        Path("/usr/lib/x86_64-linux-gnu/libatomic.so.1"),
        Path("/lib/aarch64-linux-gnu/libatomic.so.1"),
        Path("/usr/lib/aarch64-linux-gnu/libatomic.so.1"),
    ):
        if candidate.exists():
            return candidate.resolve()
    return None


def _tar_add_bytes(
    tf: tarfile.TarFile,
    arcname: str,
    data: bytes,
    mode: int = 0o644,
) -> None:
    info = tarfile.TarInfo(name=arcname)
    info.size = len(data)
    info.mode = mode
    info.mtime = int(time.time())
    tf.addfile(info, io.BytesIO(data))


def _tar_add_file_deref(
    tf: tarfile.TarFile,
    src: Path,
    arcname: str,
    mode: int | None = None,
) -> None:
    real = src.resolve()
    st = real.stat()
    info = tarfile.TarInfo(name=arcname)
    info.size = st.st_size
    info.mode = mode if mode is not None else (st.st_mode & 0o777)
    info.mtime = int(st.st_mtime)
    with real.open("rb") as fp:
        tf.addfile(info, fp)


def _tar_add_tree_preserve_symlinks(
    tf: tarfile.TarFile,
    src_root: Path,
    arc_prefix: str,
    exclude_names: frozenset[str] = frozenset({".cache", "__pycache__"}),
) -> None:
    for root, dirs, files in os.walk(src_root, followlinks=False):
        dirs[:] = [d for d in dirs if d not in exclude_names]
        rel_root = Path(root).relative_to(src_root)
        arc_dir = arc_prefix if str(rel_root) == "." else f"{arc_prefix}/{rel_root.as_posix()}"

        # Add symlinked directories as symlink entries instead of descending.
        non_link_dirs: list[str] = []
        for d in dirs:
            dpath = Path(root) / d
            if dpath.is_symlink():
                info = tf.gettarinfo(str(dpath), arcname=f"{arc_dir}/{d}")
                tf.addfile(info)
            else:
                non_link_dirs.append(d)
        dirs[:] = non_link_dirs

        for fname in files:
            if fname in exclude_names:
                continue
            fpath = Path(root) / fname
            arcname = f"{arc_dir}/{fname}"
            if fpath.is_symlink():
                info = tf.gettarinfo(str(fpath), arcname=arcname)
                tf.addfile(info)
            elif fpath.is_file():
                info = tf.gettarinfo(str(fpath), arcname=arcname)
                with fpath.open("rb") as fp:
                    tf.addfile(info, fp)


def _runtime_bundle_fingerprint(
    repo_root: Path,
    node_bin: Path,
    codex_acp_dir: Path | None,
) -> dict[str, Any]:
    ateam_entry = repo_root / "dist" / "cli" / "index.js"
    fp: dict[str, Any] = {
        "schema": 2,
        "node_path": str(node_bin),
        "node_size": node_bin.stat().st_size,
        "node_mtime": int(node_bin.stat().st_mtime),
        "ateam_entry_size": ateam_entry.stat().st_size,
        "ateam_entry_mtime": int(ateam_entry.stat().st_mtime),
        "codex_acp_dir": str(codex_acp_dir) if codex_acp_dir else None,
    }
    if codex_acp_dir is not None:
        entry = codex_acp_dir / "dist" / "index.js"
        fp["codex_acp_size"] = entry.stat().st_size
        fp["codex_acp_mtime"] = int(entry.stat().st_mtime)
    return fp


def ensure_runtime_bundle(
    cache_dir: Path | None = None,
    include_codex_acp: bool = True,
) -> Path:
    """
    Build (or reuse) a self-contained runtime tar archive containing Node,
    ATeam-TUI (`dist/` + `node_modules/`), and `@agentclientprotocol/codex-acp`
    for fast `put_archive` injection into Terminal-Bench containers.

    Contains NO secrets or user config files.
    """
    repo_root = _resolve_repo_root()
    if not (repo_root / "dist" / "cli" / "index.js").exists():
        raise FileNotFoundError(
            f"ATeam build output missing at {repo_root / 'dist' / 'cli' / 'index.js'}. Run `pnpm build` first."
        )
    node_bin = _resolve_host_node()
    codex_acp_dir = _resolve_host_codex_acp_dir() if include_codex_acp else None
    libatomic = _resolve_host_libatomic()

    resolved_cache = (cache_dir or (Path.home() / ".cache" / "ateam-tb")).expanduser().resolve()
    resolved_cache.mkdir(parents=True, exist_ok=True)
    bundle_path = resolved_cache / "ateam-runtime-bundle.tar"
    meta_path = resolved_cache / "ateam-runtime-bundle.meta.json"
    lock_path = resolved_cache / "ateam-runtime-bundle.lock"

    expected_fp = _runtime_bundle_fingerprint(repo_root, node_bin, codex_acp_dir)

    with _BUNDLE_THREAD_LOCK:
        with lock_path.open("w", encoding="utf-8") as lock_fp:
            fcntl.flock(lock_fp.fileno(), fcntl.LOCK_EX)
            try:
                if bundle_path.exists() and meta_path.exists():
                    try:
                        existing_fp = json.loads(meta_path.read_text(encoding="utf-8"))
                        if existing_fp == expected_fp:
                            return bundle_path
                    except json.JSONDecodeError:
                        pass

                tmp_bundle = resolved_cache / f".ateam-runtime-bundle.{os.getpid()}.tmp.tar"
                ateam_wrapper = (
                    "#!/bin/sh\n"
                    f'export PATH="{CONTAINER_RUNTIME_DIR}/bin:$PATH"\n'
                    f'if ! "{CONTAINER_RUNTIME_DIR}/bin/node" -v >/dev/null 2>&1; then\n'
                    f'  export LD_LIBRARY_PATH="{CONTAINER_RUNTIME_DIR}/lib${{LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}}"\n'
                    "fi\n"
                    f'exec "{CONTAINER_RUNTIME_DIR}/bin/node" "{CONTAINER_RUNTIME_DIR}/ateam/dist/cli/index.js" "$@"\n'
                ).encode("utf-8")
                codex_acp_wrapper = (
                    "#!/bin/sh\n"
                    f'export PATH="{CONTAINER_RUNTIME_DIR}/bin:$PATH"\n'
                    f'if ! "{CONTAINER_RUNTIME_DIR}/bin/node" -v >/dev/null 2>&1; then\n'
                    f'  export LD_LIBRARY_PATH="{CONTAINER_RUNTIME_DIR}/lib${{LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}}"\n'
                    "fi\n"
                    f'exec "{CONTAINER_RUNTIME_DIR}/bin/node" "{CONTAINER_RUNTIME_DIR}/codex-acp/dist/index.js" "$@"\n'
                ).encode("utf-8")

                with tarfile.open(tmp_bundle, "w") as tf:
                    _tar_add_file_deref(tf, node_bin, "bin/node", mode=0o755)
                    _tar_add_bytes(tf, "bin/ateam", ateam_wrapper, mode=0o755)
                    if libatomic is not None:
                        _tar_add_file_deref(tf, libatomic, "lib/libatomic.so.1", mode=0o644)

                    _tar_add_file_deref(tf, repo_root / "package.json", "ateam/package.json", mode=0o644)
                    _tar_add_tree_preserve_symlinks(tf, repo_root / "dist", "ateam/dist")
                    _tar_add_tree_preserve_symlinks(tf, repo_root / "node_modules", "ateam/node_modules")

                    if codex_acp_dir is not None:
                        _tar_add_bytes(tf, "bin/codex-acp", codex_acp_wrapper, mode=0o755)
                        _tar_add_file_deref(
                            tf,
                            codex_acp_dir / "package.json",
                            "codex-acp/package.json",
                            mode=0o644,
                        )
                        _tar_add_tree_preserve_symlinks(tf, codex_acp_dir / "dist", "codex-acp/dist")
                        if (codex_acp_dir / "node_modules").exists():
                            _tar_add_tree_preserve_symlinks(
                                tf,
                                codex_acp_dir / "node_modules",
                                "codex-acp/node_modules",
                            )

                os.replace(tmp_bundle, bundle_path)
                meta_path.write_text(json.dumps(expected_fp, indent=2) + "\n", encoding="utf-8")
                return bundle_path
            finally:
                fcntl.flock(lock_fp.fileno(), fcntl.LOCK_UN)


def sanitize_codex_config_toml(
    raw: str,
    *,
    disable_web_search: bool = True,
) -> str:
    """
    Sanitize a host Codex `config.toml` for headless/container execution.
    Strips host-only `[mcp_servers.*]`, `[[mcp_servers]]`, `[projects.*]`, and
    `[tui]` sections (including headers with trailing `#` comments), enforces
    `sandbox_mode = "danger-full-access"`, `approval_policy = "never"`, and
    `approvals_reviewer = "user"`, and optionally disables `web_search`.
    """
    out_lines: list[str] = []
    if disable_web_search:
        out_lines.append('web_search = "disabled"')
    out_lines.append('sandbox_mode = "danger-full-access"')
    out_lines.append('approval_policy = "never"')
    out_lines.append('approvals_reviewer = "user"')

    header_re = re.compile(r"^\s*\[{1,2}\s*([^\]]+?)\s*\]{1,2}\s*(?:#.*)?$")
    skip_section = False
    for line in raw.splitlines():
        match = header_re.match(line)
        if match:
            sec = match.group(1).strip()
            skip_section = (
                sec.startswith("mcp_servers")
                or sec.startswith("projects")
                or sec == "tui"
            )
        if skip_section:
            continue
        if re.match(r"^\s*(web_search|sandbox_mode|approval_policy|approvals_reviewer)\s*=", line):
            continue
        out_lines.append(line)

    return "\n".join(out_lines) + "\n"


def build_sanitized_codex_home_tar(
    source_codex_home: Path | None = None,
    disable_web_search: bool = True,
) -> bytes | None:
    """
    Build an in-memory tar archive of sanitized Codex configuration for container
    injection. Strips host-specific `[mcp_servers.*]`, `[projects.*]`, and `[tui]`
    sections, sets container-safe `sandbox_mode = "danger-full-access"` and
    `approval_policy = "never"`, and optionally disables web search.

    Returns None if no source `~/.codex/config.toml` exists.
    """
    if source_codex_home is None:
        env_home = os.environ.get("CODEX_HOME")
        source_codex_home = Path(env_home).expanduser() if env_home else (Path.home() / ".codex")

    config_src = source_codex_home / "config.toml"
    if not config_src.exists():
        return None

    sanitized_config = sanitize_codex_config_toml(
        config_src.read_text(encoding="utf-8"),
        disable_web_search=disable_web_search,
    ).encode("utf-8")

    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w") as tf:
        _tar_add_bytes(tf, "config.toml", sanitized_config, mode=0o600)
        for fname in ("cc-switch-model-catalog.json", "auth.json", "models.json"):
            src = source_codex_home / fname
            if src.exists() and src.is_file():
                _tar_add_bytes(tf, fname, src.read_bytes(), mode=0o600)
    return buf.getvalue()


def _single_file_tar(filename: str, data: bytes, mode: int = 0o644) -> bytes:
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w") as tf:
        _tar_add_bytes(tf, filename, data, mode=mode)
    return buf.getvalue()


def build_ateam_run_command(
    *,
    prompt_file: str,
    cwd: str,
    trace_file: str,
    ateam_bin: str = "ateam",
    planner: str | None = None,
    worker: str | None = None,
    reviewer: str | None = None,
    planner_model: str | None = None,
    worker_model: str | None = None,
    disable_reviewer: bool = False,
    review_policy: str | None = None,
    fast_path: bool = False,
    direct_worker: bool = False,
    max_concurrency: int | None = None,
    max_retries: int | None = None,
    timeout_seconds: int = 900,
    permission: str = "allow",
    workspace: str = "shared",
    verbose: bool = False,
) -> list[str]:
    """Construct the exact `ateam run` argv list for headless execution."""
    cmd = shlex.split(ateam_bin) + [
        "run",
        "--prompt-file",
        prompt_file,
        "--cwd",
        cwd,
        "--permission",
        permission,
        "--workspace",
        workspace,
        "--timeout",
        str(timeout_seconds),
        "--trace",
        trace_file,
        "--json",
    ]
    if planner:
        cmd.extend(["--planner", planner])
    if worker:
        cmd.extend(["--worker", worker])
    if disable_reviewer:
        cmd.append("--no-reviewer")
    elif reviewer:
        cmd.extend(["--reviewer", reviewer])
    if review_policy and not disable_reviewer:
        cmd.extend(["--review-policy", review_policy])
    if fast_path:
        cmd.append("--fast-path")
    if direct_worker:
        cmd.append("--direct-worker")
    if planner_model:
        cmd.extend(["--planner-model", planner_model])
    if worker_model:
        cmd.extend(["--worker-model", worker_model])
    if max_concurrency is not None:
        cmd.extend(["--max-concurrency", str(max_concurrency)])
    if max_retries is not None:
        cmd.extend(["--max-retries", str(max_retries)])
    if verbose:
        cmd.append("--verbose")
    return cmd


def parse_ateam_summary(stdout_text: str) -> dict[str, Any] | None:
    """Extract the final JSON summary object emitted by `ateam run --json`."""
    stripped = stdout_text.strip()
    if not stripped:
        return None
    try:
        parsed = json.loads(stripped)
        if isinstance(parsed, dict):
            return parsed
    except json.JSONDecodeError:
        pass
    # Fallback: locate the last JSON object block in noisy stdout.
    start = stripped.rfind("\n{")
    candidate = stripped[start + 1 :] if start != -1 else stripped
    try:
        parsed = json.loads(candidate)
        if isinstance(parsed, dict):
            return parsed
    except json.JSONDecodeError:
        return None
    return None


def extract_markers_from_trace(trace_path: Path) -> list[tuple[float, str]]:
    """Convert key ATeam JSONL trace events into Terminal-Bench timeline markers."""
    markers: list[tuple[float, str]] = []
    if not trace_path.exists():
        return markers
    for raw_line in trace_path.read_text(encoding="utf-8", errors="replace").splitlines():
        raw_line = raw_line.strip()
        if not raw_line:
            continue
        try:
            record = json.loads(raw_line)
        except json.JSONDecodeError:
            continue
        elapsed_sec = float(record.get("elapsedMs", 0)) / 1000.0
        kind = record.get("kind")
        if kind == "event":
            event = record.get("event") or {}
            etype = event.get("type")
            if etype == "plan.created":
                tasks = event.get("tasks") or []
                markers.append((elapsed_sec, f"plan.created ({len(tasks)} tasks)"))
            elif etype == "task.started":
                markers.append(
                    (elapsed_sec, f"task.started {event.get('taskId')} ({event.get('role')})")
                )
            elif etype == "task.finished":
                res = event.get("result") or {}
                markers.append(
                    (elapsed_sec, f"task.finished {event.get('taskId')} [{res.get('status')}]")
                )
            elif etype == "review.finished":
                verdict = "approved" if event.get("approved") else "rejected"
                markers.append((elapsed_sec, f"review.finished {event.get('taskId')} [{verdict}]"))
        elif kind == "result":
            res = record.get("result") or {}
            markers.append((elapsed_sec, f"run.result [{res.get('status')}]"))
    return markers


class ATeamTerminalBenchAgent(BaseAgent):
    """Terminal-Bench / Harbor BaseAgent wrapper around `ateam run`."""

    def __init__(
        self,
        ateam_bin: str = "ateam",
        planner: str | None = None,
        worker: str | None = None,
        reviewer: str | None = None,
        planner_model: str | None = None,
        worker_model: str | None = None,
        disable_reviewer: bool | str = False,
        review_policy: str | None = "on_demand",
        fast_path: bool | str = True,
        direct_worker: bool | str = False,
        max_concurrency: int | str | None = None,
        max_retries: int | str | None = None,
        timeout_seconds: int | str = 600,
        timeout_buffer_seconds: int | str = 30,
        permission: str = "allow",
        workspace: str = "shared",
        bootstrap_runtime: bool | str = True,
        disable_web_search: bool | str = True,
        codex_home: str | None = None,
        codex_agent_mode: str | None = "agent-full-access",
        runtime_cache_dir: str | None = None,
        dataset_cache_dir: str | None = None,
        package_proxy: str | None = None,
        allow_package_proxy: bool | str = False,
        sinkhole_search_hosts: bool | str = True,
        search_sinkhole_hosts: Sequence[str] | str = SEARCH_ENGINE_SINKHOLE_HOSTS,
        pip_index_url: str | None = None,
        hf_endpoint: str | None = None,
        proxy_bridge_host: str = DEFAULT_DOCKER_BRIDGE_HOST,
        verbose: bool | str = False,
        env_vars: Sequence[str] = DEFAULT_PASSTHROUGH_ENV_VARS,
        **kwargs: Any,
    ) -> None:
        super().__init__(**kwargs)
        self.ateam_bin = ateam_bin
        self.planner = planner
        self.worker = worker
        self.reviewer = reviewer
        self.planner_model = planner_model
        self.worker_model = worker_model
        self.disable_reviewer = _parse_bool(disable_reviewer, default=False)
        self.review_policy = (str(review_policy).strip() or None) if review_policy is not None else None
        self.fast_path = _parse_bool(fast_path, default=True)
        self.direct_worker = _parse_bool(direct_worker, default=False)
        self.max_concurrency = _parse_optional_int(max_concurrency)
        self.max_retries = _parse_optional_int(max_retries)
        self.timeout_seconds = int(timeout_seconds)
        self.timeout_buffer_seconds = max(0, int(timeout_buffer_seconds))
        self.permission = permission
        self.workspace = workspace
        self.bootstrap_runtime = _parse_bool(bootstrap_runtime, default=True)
        self.disable_web_search = _parse_bool(disable_web_search, default=True)
        self.codex_home = Path(codex_home).expanduser() if codex_home else None
        self.codex_agent_mode = (
            (str(codex_agent_mode).strip() or None)
            if codex_agent_mode is not None
            else None
        )
        self.runtime_cache_dir = Path(runtime_cache_dir).expanduser() if runtime_cache_dir else None
        self.dataset_cache_dir = Path(dataset_cache_dir).expanduser() if dataset_cache_dir else None
        self.package_proxy = (str(package_proxy).strip() or None) if package_proxy is not None else None
        self.allow_package_proxy = _parse_bool(allow_package_proxy, default=False)
        self.sinkhole_search_hosts = _parse_bool(sinkhole_search_hosts, default=True)
        self.search_sinkhole_hosts = _parse_host_list(search_sinkhole_hosts)
        self.pip_index_url = (str(pip_index_url).strip() or None) if pip_index_url is not None else None
        self.hf_endpoint = (str(hf_endpoint).strip() or None) if hf_endpoint is not None else None
        self.proxy_bridge_host = str(proxy_bridge_host).strip() or DEFAULT_DOCKER_BRIDGE_HOST
        self.verbose = _parse_bool(verbose, default=False)
        self.env_vars = tuple(env_vars)

    def _resolve_effective_timeout(
        self,
        session: Any,
        logging_dir: Path | None = None,
    ) -> int:
        """Align `ateam run --timeout` below TB's per-task timeout so finalization finishes cleanly."""
        cache_dirs = (self.dataset_cache_dir,) if self.dataset_cache_dir is not None else None
        detected = detect_tb_task_timeout_seconds(
            session,
            logging_dir=logging_dir,
            dataset_cache_dirs=cache_dirs,
        )
        if detected is None:
            return self.timeout_seconds
        safe_cap = max(60, int(detected) - self.timeout_buffer_seconds)
        return min(self.timeout_seconds, safe_cap)

    @staticmethod
    def name() -> str:
        return "ateam-tui"

    def _uses_codex(self) -> bool:
        roles = (self.planner, self.worker, None if self.disable_reviewer else self.reviewer)
        # Default worker/reviewer in ATeam is codex, so assume codex unless all explicit roles are non-codex.
        return any(role in (None, "codex") for role in roles)

    def _bootstrap_container(self, session: Any) -> tuple[str, bool]:
        """
        Ensure `ateam`, `node`, `codex-acp`, and sanitized Codex config are present
        inside the container. Returns `(ateam_bin_in_container, injected_codex_home)`.
        """
        container = session.container
        uses_codex = self._uses_codex()
        user = str(getattr(session, "_user", "") or "").strip()

        ateam_bin_in_container = self.ateam_bin
        injected_codex_home = False

        # Check if container already has ateam (and codex-acp if needed).
        need_runtime = False
        if self.bootstrap_runtime:
            check_cmd = f"command -v {shlex.quote(self.ateam_bin)} >/dev/null 2>&1"
            if uses_codex:
                check_cmd += " && command -v codex-acp >/dev/null 2>&1"
            probe = container.exec_run(["sh", "-c", check_cmd])
            need_runtime = int(getattr(probe, "exit_code", 1)) != 0

        mkdir_res = container.exec_run(
            ["mkdir", "-p", CONTAINER_RUNTIME_DIR, CONTAINER_ATEAM_HOME, CONTAINER_CODEX_HOME]
        )
        if int(getattr(mkdir_res, "exit_code", 1)) != 0:
            raise RuntimeError(f"Failed to create runtime directories in container: {mkdir_res.output!r}")

        if need_runtime:
            bundle_path = ensure_runtime_bundle(
                cache_dir=self.runtime_cache_dir,
                include_codex_acp=uses_codex,
            )
            with bundle_path.open("rb") as fp:
                ok = container.put_archive(CONTAINER_RUNTIME_DIR, fp)
            if not ok:
                raise RuntimeError("Failed to upload ATeam runtime bundle into container")
            container.exec_run(["chmod", "-R", "a+rX", CONTAINER_RUNTIME_DIR])
            ateam_bin_in_container = f"{CONTAINER_RUNTIME_DIR}/bin/ateam"

        if uses_codex:
            codex_tar = build_sanitized_codex_home_tar(
                source_codex_home=self.codex_home,
                disable_web_search=self.disable_web_search,
            )
            if codex_tar is not None:
                ok = container.put_archive(CONTAINER_CODEX_HOME, codex_tar)
                if not ok:
                    raise RuntimeError("Failed to upload sanitized Codex configuration into container")
                injected_codex_home = True

        if user:
            container.exec_run(["chown", "-R", user, CONTAINER_ATEAM_HOME, CONTAINER_CODEX_HOME])
        container.exec_run(["chmod", "700", CONTAINER_CODEX_HOME])

        if self.sinkhole_search_hosts:
            sinkhole_cmd = build_hosts_sinkhole_command(self.search_sinkhole_hosts)
            if sinkhole_cmd:
                try:
                    container.exec_run(["sh", "-c", sinkhole_cmd])
                except Exception:
                    pass

        return ateam_bin_in_container, injected_codex_home

    def perform_task(
        self,
        instruction: str,
        session: Any,
        logging_dir: Path | None = None,
    ) -> AgentResult:
        """
        Execute a Terminal-Bench task inside the provided container `session`.

        Supports container-exec sessions (`session.container.exec_run`) with
        automatic runtime + config bootstrapping, and falls back to tmux `send_keys`.
        """
        log_dir = Path(logging_dir) if logging_dir else Path(tempfile.mkdtemp(prefix="ateam-tb-"))
        log_dir.mkdir(parents=True, exist_ok=True)

        container_prompt = "/tmp/ateam-tb-prompt.txt"
        container_trace = "/tmp/ateam-tb-trace.jsonl"
        container_summary = "/tmp/ateam-tb-summary.json"
        has_container_exec = hasattr(session, "container") and hasattr(session.container, "exec_run")

        ateam_bin_to_use = self.ateam_bin
        injected_codex_home = False
        trace_path = log_dir / "ateam-trajectory.jsonl"
        summary_path = log_dir / "ateam-summary.json"
        summary_raw = ""
        trace_raw: str | None = None
        effective_timeout = self._resolve_effective_timeout(session, logging_dir=log_dir)
        effective_instruction = build_time_budget_prompt(instruction, effective_timeout)

        try:
            if has_container_exec:
                ateam_bin_to_use, injected_codex_home = self._bootstrap_container(session)
                prompt_tar = _single_file_tar(
                    "ateam-tb-prompt.txt",
                    effective_instruction.encode("utf-8"),
                    mode=0o644,
                )
                session.container.put_archive("/tmp", prompt_tar)

            ateam_argv = build_ateam_run_command(
                prompt_file=container_prompt,
                cwd=".",
                trace_file=container_trace,
                ateam_bin=ateam_bin_to_use,
                planner=self.planner,
                worker=self.worker,
                reviewer=self.reviewer,
                planner_model=self.planner_model,
                worker_model=self.worker_model,
                disable_reviewer=self.disable_reviewer,
                review_policy=self.review_policy,
                fast_path=self.fast_path,
                direct_worker=self.direct_worker,
                max_concurrency=self.max_concurrency,
                max_retries=self.max_retries,
                timeout_seconds=effective_timeout,
                permission=self.permission,
                workspace=self.workspace,
                verbose=self.verbose,
            )
            ateam_cmd = " ".join(shlex.quote(part) for part in ateam_argv)

            if has_container_exec:
                env_setup = build_container_env_setup(
                    env=os.environ,
                    env_vars=self.env_vars,
                    allow_package_proxy=self.allow_package_proxy,
                    package_proxy=self.package_proxy,
                    bridge_host=self.proxy_bridge_host,
                    pip_index_url=self.pip_index_url,
                    hf_endpoint=self.hf_endpoint,
                    runtime_dir=CONTAINER_RUNTIME_DIR,
                    ateam_home=CONTAINER_ATEAM_HOME,
                    codex_home=CONTAINER_CODEX_HOME if injected_codex_home else None,
                    codex_agent_mode=self.codex_agent_mode if self._uses_codex() else None,
                )

                grace = min(15, max(0, self.timeout_buffer_seconds - 5))
                hard_cap = effective_timeout + grace
                bounded_ateam_cmd = wrap_command_with_hard_timeout(ateam_cmd, hard_cap)
                shell_script = "; ".join(env_setup) + f"; {bounded_ateam_cmd} > {container_summary}"
                exec_kwargs: dict[str, Any] = {"demux": True}
                user = str(getattr(session, "_user", "") or "").strip()
                if user:
                    exec_kwargs["user"] = user
                exec_res = session.container.exec_run(["bash", "-lc", shell_script], **exec_kwargs)
                exit_code = int(getattr(exec_res, "exit_code", 1))
                output = getattr(exec_res, "output", (b"", b""))
                stdout_bytes, stderr_bytes = output if isinstance(output, tuple) else (output or b"", b"")
                if stderr_bytes:
                    (log_dir / "ateam-stderr.log").write_bytes(stderr_bytes)
                summary_raw = self._read_container_file(session, container_summary) or stdout_bytes.decode(
                    "utf-8", errors="replace"
                )
                trace_raw = self._read_container_file(session, container_trace)
            elif hasattr(session, "send_keys"):
                env_setup = build_container_env_setup(
                    env=os.environ,
                    env_vars=self.env_vars,
                    allow_package_proxy=self.allow_package_proxy,
                    package_proxy=self.package_proxy,
                    bridge_host=self.proxy_bridge_host,
                    pip_index_url=self.pip_index_url,
                    hf_endpoint=self.hf_endpoint,
                    runtime_dir=CONTAINER_RUNTIME_DIR,
                    ateam_home=CONTAINER_ATEAM_HOME,
                    codex_home=None,
                    codex_agent_mode=self.codex_agent_mode if self._uses_codex() else None,
                )
                grace = min(15, max(0, self.timeout_buffer_seconds - 5))
                bounded_ateam_cmd = wrap_command_with_hard_timeout(ateam_cmd, effective_timeout + grace)
                encoded_prompt = base64.b64encode(effective_instruction.encode("utf-8")).decode("ascii")
                shell_script = (
                    f"printf %s {shlex.quote(encoded_prompt)} | base64 -d > {container_prompt} && "
                    f"{'; '.join(env_setup)}; "
                    f"{bounded_ateam_cmd} > {container_summary}"
                )
                session.send_keys(
                    [shell_script, "Enter"],
                    block=True,
                    max_timeout_sec=effective_timeout + 30,
                )
                summary_raw = self._read_container_file(session, container_summary) or ""
                trace_raw = self._read_container_file(session, container_trace)
                parsed_send = parse_ateam_summary(summary_raw)
                exit_code = int(parsed_send.get("exitCode", 0)) if parsed_send else 1
            else:
                raise TypeError(f"Unsupported Terminal-Bench session object: {type(session)!r}")

            if trace_raw is not None:
                trace_path.write_text(trace_raw, encoding="utf-8")
            if summary_raw:
                summary_path.write_text(summary_raw, encoding="utf-8")

            return self._build_agent_result(summary_raw, trace_path, exit_code)
        finally:
            # Always salvage partial traces/summary even when TB aborts early on timeout.
            if has_container_exec:
                if not trace_path.exists():
                    try:
                        salvaged_trace = self._read_container_file(session, container_trace)
                        if salvaged_trace:
                            trace_path.write_text(salvaged_trace, encoding="utf-8")
                    except Exception:
                        pass
                if not summary_path.exists():
                    try:
                        salvaged_summary = self._read_container_file(session, container_summary)
                        if salvaged_summary:
                            summary_path.write_text(salvaged_summary, encoding="utf-8")
                    except Exception:
                        pass
            # Clean up any orphaned runtime or interrupted apt/dpkg processes so
            # subsequent test commands never hit dpkg locks or bandwidth contention.
            if has_container_exec:
                try:
                    session.container.exec_run(["sh", "-c", build_container_cleanup_command()])
                except Exception:
                    pass
            # Remove injected credentials from the container once the task finishes.
            if has_container_exec and injected_codex_home:
                try:
                    session.container.exec_run(["rm", "-rf", CONTAINER_CODEX_HOME])
                except Exception:
                    pass

    @staticmethod
    def _read_container_file(session: Any, path: str) -> str | None:
        if hasattr(session, "container") and hasattr(session.container, "exec_run"):
            res = session.container.exec_run(["cat", path])
            if getattr(res, "exit_code", 1) == 0 and res.output:
                return res.output.decode("utf-8", errors="replace")
        return None

    @staticmethod
    def _build_agent_result(
        summary_raw: str,
        trace_path: Path,
        fallback_exit_code: int,
    ) -> AgentResult:
        summary = parse_ateam_summary(summary_raw) or {}
        metrics = summary.get("metrics") or {}
        exit_code = int(summary.get("exitCode", fallback_exit_code))
        status = summary.get("status", "failed" if exit_code != 0 else "completed")

        if status == "timeout" or exit_code == 124:
            failure_mode = FailureMode.AGENT_TIMEOUT
        elif status == "completed" and exit_code == 0:
            failure_mode = FailureMode.NONE
        else:
            failure_mode = FailureMode.UNKNOWN_AGENT_ERROR

        return AgentResult(
            total_input_tokens=int(metrics.get("estimatedPromptTokens", 0)),
            total_output_tokens=int(metrics.get("estimatedOutputTokens", 0)),
            failure_mode=failure_mode,
            timestamped_markers=extract_markers_from_trace(trace_path),
        )


def run_local_smoke(args: argparse.Namespace) -> int:
    log_dir = Path(args.log_dir).resolve()
    log_dir.mkdir(parents=True, exist_ok=True)
    workdir = Path(args.workdir).resolve()
    workdir.mkdir(parents=True, exist_ok=True)

    prompt_file = log_dir / "prompt.txt"
    prompt_file.write_text(args.instruction, encoding="utf-8")
    trace_file = log_dir / "ateam-trajectory.jsonl"

    cmd = build_ateam_run_command(
        prompt_file=str(prompt_file),
        cwd=str(workdir),
        trace_file=str(trace_file),
        ateam_bin=args.ateam_bin,
        planner=args.planner,
        worker=args.worker,
        reviewer=args.reviewer,
        planner_model=args.planner_model,
        worker_model=args.worker_model,
        disable_reviewer=args.no_reviewer,
        timeout_seconds=args.timeout,
        verbose=args.verbose,
    )
    env_setup = build_container_env_setup(
        env=os.environ,
        allow_package_proxy=args.allow_package_proxy,
        package_proxy=args.package_proxy,
        pip_index_url=args.pip_index_url,
        hf_endpoint=args.hf_endpoint,
    )
    if args.dry_run:
        print(
            json.dumps(
                {
                    "command": cmd,
                    "workdir": str(workdir),
                    "trace": str(trace_file),
                    "container_env_setup": env_setup,
                },
                indent=2,
            )
        )
        return 0

    run_env = os.environ.copy()
    if args.pip_index_url:
        run_env["PIP_INDEX_URL"] = args.pip_index_url
    if args.hf_endpoint:
        run_env["HF_ENDPOINT"] = args.hf_endpoint
    if args.allow_package_proxy and args.package_proxy and args.package_proxy.strip().lower() != "auto":
        proxy_val = args.package_proxy.strip()
        run_env["HTTP_PROXY"] = proxy_val
        run_env["HTTPS_PROXY"] = proxy_val
        run_env["http_proxy"] = proxy_val
        run_env["https_proxy"] = proxy_val

    proc = subprocess.run(cmd, cwd=str(workdir), capture_output=True, text=True, env=run_env)
    (log_dir / "ateam-summary.json").write_text(proc.stdout, encoding="utf-8")
    if proc.stderr:
        (log_dir / "ateam-stderr.log").write_text(proc.stderr, encoding="utf-8")
    result = ATeamTerminalBenchAgent._build_agent_result(proc.stdout, trace_file, proc.returncode)
    print(
        json.dumps(
            {
                "exit_code": proc.returncode,
                "failure_mode": str(result.failure_mode),
                "input_tokens": result.total_input_tokens,
                "output_tokens": result.total_output_tokens,
                "markers": result.timestamped_markers,
                "trace_path": str(trace_file),
            },
            indent=2,
            ensure_ascii=False,
        )
    )
    return proc.returncode


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="ATeam Terminal-Bench adapter smoke runner")
    parser.add_argument("--instruction", required=True, help="Task instruction text")
    parser.add_argument("--workdir", default=".", help="Working directory for the task")
    parser.add_argument("--log-dir", default="./tb-ateam-logs", help="Directory for trace & summary logs")
    parser.add_argument("--ateam-bin", default="ateam", help="Path or command for ateam CLI")
    parser.add_argument("--planner", default=None, help="Override planner harness")
    parser.add_argument("--worker", default=None, help="Override worker harness")
    parser.add_argument("--reviewer", default=None, help="Override reviewer harness")
    parser.add_argument("--planner-model", default=None, help="Override planner model")
    parser.add_argument("--worker-model", default=None, help="Override worker model")
    parser.add_argument("--no-reviewer", action="store_true", help="Disable reviewer stage")
    parser.add_argument(
        "--allow-package-proxy",
        action="store_true",
        help="Allow forwarding container-reachable HTTP/HTTPS proxy for package/model downloads",
    )
    parser.add_argument(
        "--package-proxy",
        default=None,
        help="Explicit container-reachable proxy URL (or 'auto' to rewrite host loopback proxy)",
    )
    parser.add_argument(
        "--pip-index-url",
        default=None,
        help="Optional PIP_INDEX_URL mirror override forwarded into container environment",
    )
    parser.add_argument(
        "--hf-endpoint",
        default=None,
        help="Optional HF_ENDPOINT mirror override forwarded into container environment",
    )
    parser.add_argument("--timeout", type=int, default=900, help="Run timeout in seconds")
    parser.add_argument("--verbose", action="store_true", help="Verbose stderr progress")
    parser.add_argument("--dry-run", action="store_true", help="Print resolved command without running")
    args = parser.parse_args(argv)
    return run_local_smoke(args)


if __name__ == "__main__":
    raise SystemExit(main())
