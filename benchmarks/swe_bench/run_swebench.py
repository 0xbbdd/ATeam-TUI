#!/usr/bin/env python3
"""
SWE-bench (Verified / Lite / custom JSONL) evaluation runner for ATeam-TUI.

Generates official SWE-bench `predictions.jsonl` alongside per-instance JSONL
trajectories (`traces/<instance_id>.jsonl`), raw `.patch` files, and an
aggregate `summary.json` report.

Leak-free isolation:
    - Both `--mode local` and `--mode sandbox` export ONLY the single-commit tree
      snapshot at `base_commit` via `git archive` + fresh `git init` (zero future
      commits, zero branches/tags/remotes, zero `.git` link to the bare repo).
    - `--mode sandbox` additionally runs `ateam run` inside a disposable Docker
      container mounting ONLY `/testbed` (the single-commit snapshot), `/ateam-io`,
      a read-only `/opt/ateam-runtime`, and an ephemeral sanitized `CODEX_HOME`
      with `web_search = "disabled"` and no host proxy leakage.

Examples:
    # 1. Dry-run on a local JSONL file to validate setup:
    python3 benchmarks/swe_bench/run_swebench.py \\
      --dataset ./sample-swebench.jsonl \\
      --output-dir ./eval-runs/smoke \\
      --dry-run

    # 2. Run SWE-bench Verified inside an airtight single-commit Docker sandbox:
    python3 benchmarks/swe_bench/run_swebench.py \\
      --dataset SWE-bench/SWE-bench_Verified \\
      --mode sandbox \\
      --sandbox-image python:3.12-bookworm \\
      --output-dir ./eval-runs/swebench-verified-500 \\
      --planner codex --worker codex --reviewer codex \\
      --workers 4 --timeout 600 --resume --verbose
"""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import fcntl
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Sequence

GITHUB_SINKHOLE_HOSTS: tuple[str, ...] = (
    "github.com",
    "api.github.com",
    "raw.githubusercontent.com",
    "gist.github.com",
    "codeload.github.com",
)


DEFAULT_PROMPT_TEMPLATE = """You are solving a real software engineering issue in a Git repository.

Repository: {repo}
Instance ID: {instance_id}
Base Commit: {base_commit}

Problem Statement:
{problem_statement}
{hints_block}
Instructions:
1. Investigate the codebase thoroughly and locate the root cause.
2. Implement a clean, minimal, well-tested fix directly in the repository working tree.
3. Run the relevant existing tests (and add regression tests when appropriate) to verify your fix.
4. Do NOT commit your changes or revert unrelated files; leave the working tree ready for `git diff HEAD`.
"""


def load_instances(
    dataset: str,
    split: str = "test",
    instance_ids: set[str] | None = None,
    limit: int | None = None,
) -> list[dict[str, Any]]:
    """Load SWE-bench instances from a local JSON/JSONL file or HuggingFace dataset."""
    path = Path(dataset)
    records: list[dict[str, Any]] = []

    if path.exists():
        text = path.read_text(encoding="utf-8").strip()
        if path.suffix.lower() == ".json":
            loaded = json.loads(text)
            if not isinstance(loaded, list):
                raise ValueError(f"Expected a JSON array in {path}")
            records = [item for item in loaded if isinstance(item, dict)]
        else:
            for line_no, raw in enumerate(text.splitlines(), start=1):
                raw = raw.strip()
                if not raw:
                    continue
                item = json.loads(raw)
                if not isinstance(item, dict):
                    raise ValueError(f"Line {line_no} in {path} is not a JSON object")
                records.append(item)
    else:
        try:
            from datasets import load_dataset  # type: ignore
        except ImportError as exc:
            raise RuntimeError(
                f"Dataset path '{dataset}' does not exist locally and the `datasets` package is not installed. "
                "Install `pip install datasets` or pass a local .jsonl file."
            ) from exc
        ds = load_dataset(dataset, split=split)
        records = [dict(row) for row in ds]

    if instance_ids:
        records = [row for row in records if str(row.get("instance_id", "")) in instance_ids]
    if limit is not None and limit >= 0:
        records = records[:limit]
    return records


def build_prompt(instance: dict[str, Any]) -> str:
    hints = str(instance.get("hints_text") or "").strip()
    hints_block = f"\nAdditional Hints:\n{hints}\n" if hints else ""
    return DEFAULT_PROMPT_TEMPLATE.format(
        repo=instance.get("repo", "unknown/repo"),
        instance_id=instance.get("instance_id", "unknown"),
        base_commit=instance.get("base_commit", "HEAD"),
        problem_statement=str(instance.get("problem_statement", "")).strip(),
        hints_block=hints_block,
    )


def build_ateam_command(
    *,
    ateam_bin: str,
    prompt_file: Path,
    cwd: Path,
    trace_file: Path,
    diff_file: Path,
    args: argparse.Namespace,
) -> list[str]:
    cmd = shlex.split(ateam_bin) + [
        "run",
        "--prompt-file",
        str(prompt_file),
        "--cwd",
        str(cwd),
        "--permission",
        "allow",
        "--workspace",
        "shared",
        "--timeout",
        str(args.timeout),
        "--trace",
        str(trace_file),
        "--diff-out",
        str(diff_file),
        "--json",
    ]
    if args.planner:
        cmd.extend(["--planner", args.planner])
    if args.worker:
        cmd.extend(["--worker", args.worker])
    if args.no_reviewer:
        cmd.append("--no-reviewer")
    elif args.reviewer:
        cmd.extend(["--reviewer", args.reviewer])
    if args.planner_model:
        cmd.extend(["--planner-model", args.planner_model])
    if args.worker_model:
        cmd.extend(["--worker-model", args.worker_model])
    if args.max_concurrency is not None:
        cmd.extend(["--max-concurrency", str(args.max_concurrency)])
    if args.max_retries is not None:
        cmd.extend(["--max-retries", str(args.max_retries)])
    if args.verbose:
        cmd.append("--verbose")
    return cmd


_REPO_LOCKS_GUARD = threading.Lock()
_REPO_LOCKS: dict[str, threading.Lock] = {}
_RUNTIME_EXTRACT_LOCK = threading.Lock()
_DOCKER_PULL_SEMAPHORE = threading.Semaphore(1)


def ensure_docker_image(image: str, max_attempts: int = 4, pull_timeout: int = 900) -> None:
    """Ensure Docker image is available locally, serializing pulls to maximize proxy/HDD throughput with 15-min timeout."""
    inspect = subprocess.run(["docker", "image", "inspect", image], capture_output=True, text=True)
    if inspect.returncode == 0:
        return
    backoff = 5
    last_err = ""
    for attempt in range(1, max_attempts + 1):
        with _DOCKER_PULL_SEMAPHORE:
            inspect = subprocess.run(["docker", "image", "inspect", image], capture_output=True, text=True)
            if inspect.returncode == 0:
                return
            try:
                pull = subprocess.run(
                    ["docker", "pull", image],
                    capture_output=True,
                    text=True,
                    timeout=pull_timeout,
                )
                if pull.returncode == 0:
                    return
                last_err = (pull.stderr or pull.stdout).strip()[-500:]
            except subprocess.TimeoutExpired:
                last_err = f"docker pull timed out after {pull_timeout}s"
        if attempt < max_attempts:
            time.sleep(min(backoff, 45))
            backoff = min(backoff * 2, 45)
    raise RuntimeError(f"Failed to pull Docker image {image} after {max_attempts} attempts: {last_err}")


def _repo_lock(repo: str) -> threading.Lock:
    with _REPO_LOCKS_GUARD:
        lock = _REPO_LOCKS.get(repo)
        if lock is None:
            lock = threading.Lock()
            _REPO_LOCKS[repo] = lock
        return lock


def ensure_repo_cache(repo: str, repo_cache: Path) -> Path:
    repo_cache.mkdir(parents=True, exist_ok=True)
    safe_name = repo.replace("/", "__") + ".git"
    bare_dir = repo_cache / safe_name
    with _repo_lock(repo):
        if not bare_dir.exists():
            url = f"https://github.com/{repo}.git"
            tmp_dir = repo_cache / f".{safe_name}.{os.getpid()}.{uuid.uuid4().hex[:6]}.tmp"
            try:
                subprocess.run(
                    ["git", "clone", "--bare", url, str(tmp_dir)],
                    check=True,
                )
                os.replace(tmp_dir, bare_dir)
            except Exception:
                shutil.rmtree(tmp_dir, ignore_errors=True)
                raise
    return bare_dir


def prepare_clean_repo_snapshot(bare_repo: Path, base_commit: str, dest_dir: Path) -> None:
    """
    Export ONLY the tree snapshot at `base_commit` into `dest_dir` and initialize
    a fresh single-commit git repository with ZERO future commits, tags, branches,
    remotes, or pointers back to `bare_repo`.
    """
    archive = subprocess.Popen(
        ["git", "--git-dir", str(bare_repo), "archive", "--format=tar", base_commit],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    extract = subprocess.Popen(
        ["tar", "-xf", "-", "-C", str(dest_dir)],
        stdin=archive.stdout,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    assert archive.stdout is not None
    archive.stdout.close()
    _, ext_err = extract.communicate()
    _, arc_err = archive.communicate()
    if archive.returncode != 0:
        raise RuntimeError(f"git archive failed for {base_commit}: {arc_err.decode('utf-8', errors='replace')}")
    if extract.returncode != 0:
        raise RuntimeError(f"tar extract failed for {base_commit}: {ext_err.decode('utf-8', errors='replace')}")

    git_env = {
        **os.environ,
        "GIT_AUTHOR_NAME": "SWE-bench",
        "GIT_AUTHOR_EMAIL": "swebench@example.com",
        "GIT_COMMITTER_NAME": "SWE-bench",
        "GIT_COMMITTER_EMAIL": "swebench@example.com",
    }
    subprocess.run(["git", "init", "-q"], cwd=str(dest_dir), check=True, env=git_env)
    subprocess.run(["git", "add", "-f", "-A"], cwd=str(dest_dir), check=True, env=git_env)
    subprocess.run(
        ["git", "commit", "-q", "-m", "base", "--no-verify"],
        cwd=str(dest_dir),
        check=True,
        env=git_env,
    )


def ensure_extracted_runtime_dir(cache_dir: Path | None = None) -> Path:
    """
    Build (or reuse) an extracted read-only ATeam + Node + codex-acp runtime
    directory on the host for zero-copy `-v <dir>:/opt/ateam-runtime:ro` mounts
    in `--mode sandbox`. Contains NO secrets or user config files.
    """
    repo_root = Path(__file__).resolve().parents[2]
    if str(repo_root) not in sys.path:
        sys.path.insert(0, str(repo_root))
    from benchmarks.terminal_bench.ateam_agent import ensure_runtime_bundle

    resolved_cache = (cache_dir or (Path.home() / ".cache" / "ateam-tb")).expanduser().resolve()
    bundle_path = ensure_runtime_bundle(cache_dir=resolved_cache, include_codex_acp=True)
    bundle_meta_path = resolved_cache / "ateam-runtime-bundle.meta.json"
    extract_dir = resolved_cache / "ateam-runtime-extracted"
    extract_meta = resolved_cache / "ateam-runtime-extracted.meta.json"
    lock_path = resolved_cache / "ateam-runtime-extracted.lock"

    expected_meta = bundle_meta_path.read_text(encoding="utf-8") if bundle_meta_path.exists() else ""

    with _RUNTIME_EXTRACT_LOCK:
        with lock_path.open("w", encoding="utf-8") as lock_fp:
            fcntl.flock(lock_fp.fileno(), fcntl.LOCK_EX)
            try:
                if (
                    extract_dir.exists()
                    and (extract_dir / "bin" / "ateam").exists()
                    and extract_meta.exists()
                    and extract_meta.read_text(encoding="utf-8") == expected_meta
                ):
                    return extract_dir

                tmp_dir = resolved_cache / f".ateam-runtime-extracted.{os.getpid()}.tmp"
                if tmp_dir.exists():
                    shutil.rmtree(tmp_dir, ignore_errors=True)
                tmp_dir.mkdir(parents=True, exist_ok=True)
                with tarfile.open(bundle_path, "r") as tf:
                    tf.extractall(path=tmp_dir)
                if extract_dir.exists():
                    shutil.rmtree(extract_dir, ignore_errors=True)
                os.replace(tmp_dir, extract_dir)
                extract_meta.write_text(expected_meta, encoding="utf-8")
                return extract_dir
            finally:
                fcntl.flock(lock_fp.fileno(), fcntl.LOCK_UN)


def write_sanitized_codex_home(
    dest_dir: Path,
    source_codex_home: Path | None = None,
    disable_web_search: bool = True,
) -> bool:
    """
    Write an ephemeral sanitized Codex config directory for container execution.
    Strips host-only `[mcp_servers.*]`, `[projects.*]`, `[tui]`, enforces
    `web_search = "disabled"`, `sandbox_mode = "danger-full-access"`, and
    `approval_policy = "never"`.
    """
    if source_codex_home is None:
        env_home = os.environ.get("CODEX_HOME")
        source_codex_home = Path(env_home).expanduser() if env_home else (Path.home() / ".codex")

    config_src = source_codex_home / "config.toml"
    if not config_src.exists():
        return False

    dest_dir.mkdir(parents=True, exist_ok=True)
    os.chmod(dest_dir, 0o700)

    repo_root = Path(__file__).resolve().parents[2]
    if str(repo_root) not in sys.path:
        sys.path.insert(0, str(repo_root))
    from benchmarks.terminal_bench.ateam_agent import sanitize_codex_config_toml

    sanitized = sanitize_codex_config_toml(
        config_src.read_text(encoding="utf-8"),
        disable_web_search=disable_web_search,
    )
    cfg_dst = dest_dir / "config.toml"
    cfg_dst.write_text(sanitized, encoding="utf-8")
    os.chmod(cfg_dst, 0o600)

    for fname in ("cc-switch-model-catalog.json", "auth.json", "models.json"):
        src = source_codex_home / fname
        if src.exists() and src.is_file():
            dst = dest_dir / fname
            shutil.copy2(src, dst)
            os.chmod(dst, 0o600)
    return True


def _is_localhost_url(value: str) -> bool:
    lowered = value.strip().lower()
    return any(host in lowered for host in ("127.0.0.1", "localhost", "[::1]", "::1", "0.0.0.0"))


def run_instance_local(
    instance: dict[str, Any],
    *,
    prompt_file: Path,
    trace_file: Path,
    diff_file: Path,
    repo_cache: Path,
    args: argparse.Namespace,
) -> tuple[int, str, str, str]:
    repo = str(instance["repo"])
    base_commit = str(instance["base_commit"])
    bare_repo = ensure_repo_cache(repo, repo_cache)

    work_dir = Path(tempfile.mkdtemp(prefix=f"swebench-{instance['instance_id']}-"))
    try:
        with _repo_lock(repo):
            prepare_clean_repo_snapshot(bare_repo, base_commit, work_dir)
        cmd = build_ateam_command(
            ateam_bin=args.ateam_bin,
            prompt_file=prompt_file,
            cwd=work_dir,
            trace_file=trace_file,
            diff_file=diff_file,
            args=args,
        )
        local_timeout = max(60, int(args.timeout) + 120)
        try:
            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=local_timeout)
            rc, stdout_text, stderr_text = proc.returncode, proc.stdout, proc.stderr
        except subprocess.TimeoutExpired as exc:
            rc = 124
            stdout_text = exc.stdout.decode("utf-8", "replace") if isinstance(exc.stdout, bytes) else (exc.stdout or "")
            stderr_text = (
                (exc.stderr.decode("utf-8", "replace") if isinstance(exc.stderr, bytes) else (exc.stderr or ""))
                + f"\n[local-runner] Hard timeout after {local_timeout}s\n"
            )
        patch = diff_file.read_text(encoding="utf-8") if diff_file.exists() else ""
        if not patch.strip():
            fallback = subprocess.run(["git", "diff", "HEAD"], cwd=str(work_dir), capture_output=True, text=True)
            if fallback.returncode == 0 and fallback.stdout.strip():
                patch = fallback.stdout
                diff_file.write_text(patch, encoding="utf-8")
        return rc, stdout_text, stderr_text, patch
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)


def run_instance_sandbox(
    instance: dict[str, Any],
    *,
    prompt_file: Path,
    trace_file: Path,
    diff_file: Path,
    repo_cache: Path,
    runtime_dir: Path,
    args: argparse.Namespace,
) -> tuple[int, str, str, str]:
    """
    Run ATeam inside a disposable Docker sandbox container mounting ONLY:
      - `/testbed`: clean single-commit snapshot of `base_commit`
      - `/ateam-io`: per-instance prompt/trace/patch I/O
      - `/opt/ateam-runtime`: read-only ATeam + Node + codex-acp runtime
      - `/opt/ateam-codex-home`: ephemeral sanitized CODEX_HOME (web_search disabled)
    Host filesystem, bare git repos, other instances, and host localhost proxies are
    completely invisible inside the sandbox.
    """
    instance_id = str(instance["instance_id"])
    repo = str(instance["repo"])
    base_commit = str(instance["base_commit"])
    bare_repo = ensure_repo_cache(repo, repo_cache)

    work_dir = Path(tempfile.mkdtemp(prefix=f"swebench-sbx-repo-{instance_id}-"))
    io_dir = Path(tempfile.mkdtemp(prefix=f"swebench-sbx-io-{instance_id}-"))
    container_name: str | None = None
    try:
        with _repo_lock(repo):
            prepare_clean_repo_snapshot(bare_repo, base_commit, work_dir)

        shutil.copy2(prompt_file, io_dir / "prompt.txt")
        codex_dir = io_dir / "codex-home"
        has_codex = write_sanitized_codex_home(
            codex_dir,
            source_codex_home=Path(args.codex_home).expanduser() if args.codex_home else None,
            disable_web_search=True,
        )
        ateam_home_dir = io_dir / "ateam-home"
        ateam_home_dir.mkdir(parents=True, exist_ok=True)

        container_cmd = build_ateam_command(
            ateam_bin="/opt/ateam-runtime/bin/ateam",
            prompt_file=Path("/ateam-io/prompt.txt"),
            cwd=Path("/testbed"),
            trace_file=Path("/ateam-io/trace.jsonl"),
            diff_file=Path("/ateam-io/patch.diff"),
            args=args,
        )
        inner_shell = (
            "unset HTTP_PROXY HTTPS_PROXY ALL_PROXY http_proxy https_proxy all_proxy; "
            'export PATH="/opt/ateam-runtime/bin:$PATH"; '
            'export HOME="/ateam-io/ateam-home"; '
            'export ATEAM_HOME="/ateam-io/ateam-home"; '
            + ('export CODEX_HOME="/opt/ateam-codex-home"; export INITIAL_AGENT_MODE="agent-full-access"; ' if has_codex else "")
            + "git config --global --add safe.directory /testbed >/dev/null 2>&1 || true; "
            + " ".join(shlex.quote(c) for c in container_cmd)
        )

        safe_name = re.sub(r"[^a-zA-Z0-9_.-]", "_", instance_id)[:40]
        container_name = f"ateam-swebench-sbx-{safe_name}-{uuid.uuid4().hex[:8]}"
        docker_cmd = [
            "docker",
            "run",
            "--rm",
            "--name",
            container_name,
            "--user",
            f"{os.getuid()}:{os.getgid()}",
            "-v",
            f"{work_dir}:/testbed",
            "-v",
            f"{io_dir}:/ateam-io",
            "-v",
            f"{runtime_dir}:/opt/ateam-runtime:ro",
            "-w",
            "/testbed",
        ]
        for host in GITHUB_SINKHOLE_HOSTS:
            docker_cmd.extend(["--add-host", f"{host}:127.0.0.1"])
        if has_codex:
            docker_cmd.extend(["-v", f"{codex_dir}:/opt/ateam-codex-home"])

        for env_key in (
            "ANTHROPIC_API_KEY",
            "ANTHROPIC_BASE_URL",
            "OPENAI_API_KEY",
            "OPENAI_BASE_URL",
            "CODEX_API_KEY",
            "GEMINI_API_KEY",
            "GOOGLE_API_KEY",
            "OPENROUTER_API_KEY",
            "NO_PROXY",
        ):
            val = os.environ.get(env_key)
            if not val:
                continue
            if env_key.endswith("_BASE_URL") and _is_localhost_url(val):
                continue
            docker_cmd.extend(["-e", env_key])

        docker_cmd.extend([args.sandbox_image, "bash", "-lc", inner_shell])

        try:
            proc = subprocess.run(
                docker_cmd,
                capture_output=True,
                text=True,
                timeout=max(60, int(args.timeout) + 120),
            )
            rc, stdout_text, stderr_text = proc.returncode, proc.stdout, proc.stderr
        except subprocess.TimeoutExpired as exc:
            subprocess.run(["docker", "rm", "-f", container_name], capture_output=True, text=True)
            rc = 124
            stdout_text = exc.stdout.decode("utf-8", "replace") if isinstance(exc.stdout, bytes) else (exc.stdout or "")
            stderr_text = (
                (exc.stderr.decode("utf-8", "replace") if isinstance(exc.stderr, bytes) else (exc.stderr or ""))
                + f"\n[sandbox-runner] Container hard timeout after {args.timeout + 120}s\n"
            )
        if (io_dir / "trace.jsonl").exists():
            shutil.copy2(io_dir / "trace.jsonl", trace_file)
        patch = ""
        if (io_dir / "patch.diff").exists():
            patch = (io_dir / "patch.diff").read_text(encoding="utf-8")
        if not patch.strip():
            fallback = subprocess.run(["git", "diff", "HEAD"], cwd=str(work_dir), capture_output=True, text=True)
            if fallback.returncode == 0 and fallback.stdout.strip():
                patch = fallback.stdout
        diff_file.write_text(patch, encoding="utf-8")
        return rc, stdout_text, stderr_text, patch
    finally:
        if container_name:
            subprocess.run(["docker", "rm", "-f", container_name], capture_output=True, text=True)
        shutil.rmtree(work_dir, ignore_errors=True)
        shutil.rmtree(io_dir, ignore_errors=True)


def run_instance_docker(
    instance: dict[str, Any],
    *,
    prompt_file: Path,
    trace_file: Path,
    diff_file: Path,
    runtime_dir: Path | None,
    args: argparse.Namespace,
) -> tuple[int, str, str, str]:
    instance_id = str(instance["instance_id"])
    instance_id_docker = instance_id.replace("__", "_1776_").lower()
    image = args.docker_image_template.format(
        instance_id=instance_id,
        instance_id_lower=instance_id.lower(),
        instance_id_docker=instance_id_docker,
    )
    ensure_docker_image(image)
    io_dir = Path(tempfile.mkdtemp(prefix=f"swebench-docker-{instance_id}-"))
    container_name: str | None = None
    try:
        shutil.copy2(prompt_file, io_dir / "prompt.txt")
        codex_dir = io_dir / "codex-home"
        has_codex = write_sanitized_codex_home(
            codex_dir,
            source_codex_home=Path(args.codex_home).expanduser() if args.codex_home else None,
            disable_web_search=True,
        )
        ateam_bin = args.docker_ateam_bin or ("/opt/ateam-runtime/bin/ateam" if runtime_dir is not None else "ateam")
        container_cmd = build_ateam_command(
            ateam_bin=ateam_bin,
            prompt_file=Path("/ateam-io/prompt.txt"),
            cwd=Path("/testbed"),
            trace_file=Path("/ateam-io/trace.jsonl"),
            diff_file=Path("/ateam-io/patch.diff"),
            args=args,
        )
        inner_parts = [
            "set -e",
            "unset HTTP_PROXY HTTPS_PROXY ALL_PROXY http_proxy https_proxy all_proxy",
            'export CONDA_DEFAULT_ENV="testbed"',
            'export PATH="/opt/miniconda3/envs/testbed/bin:/opt/miniconda3/bin:/opt/ateam-runtime/bin:$PATH"',
            'export ATEAM_HOME="/tmp/ateam-home"',
            "mkdir -p /tmp/ateam-home",
            "git config --global --add safe.directory /testbed >/dev/null 2>&1 || true",
            "git -C /testbed for-each-ref --no-merged=HEAD --format='%(refname)' | xargs -r -n1 git -C /testbed update-ref -d >/dev/null 2>&1 || true",
            "git -C /testbed reflog expire --expire=now --all >/dev/null 2>&1 || true",
            'if [ "$(git -C /testbed rev-list --all --not HEAD | wc -l)" -ne 0 ]; then echo "[ERROR] Non-HEAD commits detected in /testbed" >&2; exit 97; fi',
        ]
        if has_codex:
            inner_parts.append('export CODEX_HOME="/opt/ateam-codex-home"')
            inner_parts.append('export INITIAL_AGENT_MODE="agent-full-access"')
        inner_shell = (
            "; ".join(inner_parts)
            + "; set +e; "
            + " ".join(shlex.quote(c) for c in container_cmd)
            + '; RC=$?; if [ ! -s /ateam-io/patch.diff ]; then git -C /testbed diff HEAD > /ateam-io/patch.diff 2>/dev/null || true; fi'
            + "; rm -rf /opt/ateam-codex-home/* >/dev/null 2>&1 || true; chmod -R a+rwx /ateam-io >/dev/null 2>&1 || true; exit $RC"
        )

        safe_name = re.sub(r"[^a-zA-Z0-9_.-]", "_", instance_id)[:40]
        container_name = f"ateam-swebench-official-{safe_name}-{uuid.uuid4().hex[:8]}"
        docker_cmd = [
            "docker",
            "run",
            "--rm",
            "--name",
            container_name,
            "-v",
            f"{io_dir}:/ateam-io",
            "-w",
            "/testbed",
        ]
        for host in GITHUB_SINKHOLE_HOSTS:
            docker_cmd.extend(["--add-host", f"{host}:127.0.0.1"])
        if runtime_dir is not None:
            docker_cmd.extend(["-v", f"{runtime_dir}:/opt/ateam-runtime:ro"])
        if has_codex:
            docker_cmd.extend(["-v", f"{codex_dir}:/opt/ateam-codex-home"])
        if args.docker_ateam_mount:
            docker_cmd.extend(["-v", f"{Path(args.docker_ateam_mount).resolve()}:/opt/ateam:ro"])
        for env_key in (
            "ANTHROPIC_API_KEY",
            "ANTHROPIC_BASE_URL",
            "OPENAI_API_KEY",
            "OPENAI_BASE_URL",
            "CODEX_API_KEY",
            "GEMINI_API_KEY",
            "GOOGLE_API_KEY",
            "OPENROUTER_API_KEY",
            "NO_PROXY",
        ):
            val = os.environ.get(env_key)
            if not val:
                continue
            if env_key.endswith("_BASE_URL") and _is_localhost_url(val):
                continue
            docker_cmd.extend(["-e", env_key])
        docker_cmd.extend([image, "bash", "-lc", inner_shell])

        try:
            proc = subprocess.run(
                docker_cmd,
                capture_output=True,
                text=True,
                timeout=max(60, int(args.timeout) + 120),
            )
            rc, stdout_text, stderr_text = proc.returncode, proc.stdout, proc.stderr
        except subprocess.TimeoutExpired as exc:
            subprocess.run(
                [
                    "docker",
                    "exec",
                    container_name,
                    "sh",
                    "-c",
                    "if [ ! -s /ateam-io/patch.diff ]; then git -C /testbed diff HEAD > /ateam-io/patch.diff 2>/dev/null || true; fi; "
                    "rm -rf /opt/ateam-codex-home/* >/dev/null 2>&1 || true; "
                    "chmod -R a+rwx /ateam-io >/dev/null 2>&1 || true",
                ],
                capture_output=True,
                text=True,
                timeout=20,
            )
            subprocess.run(["docker", "rm", "-f", container_name], capture_output=True, text=True)
            rc = 124
            stdout_text = exc.stdout.decode("utf-8", "replace") if isinstance(exc.stdout, bytes) else (exc.stdout or "")
            stderr_text = (
                (exc.stderr.decode("utf-8", "replace") if isinstance(exc.stderr, bytes) else (exc.stderr or ""))
                + f"\n[docker-runner] Container hard timeout after {args.timeout + 120}s\n"
            )
        if (io_dir / "trace.jsonl").exists():
            shutil.copy2(io_dir / "trace.jsonl", trace_file)
        patch = ""
        if (io_dir / "patch.diff").exists():
            patch = (io_dir / "patch.diff").read_text(encoding="utf-8")
            diff_file.write_text(patch, encoding="utf-8")
        return rc, stdout_text, stderr_text, patch
    finally:
        if container_name:
            subprocess.run(["docker", "rm", "-f", container_name], capture_output=True, text=True)
        shutil.rmtree(io_dir, ignore_errors=True)


def read_completed_instance_ids(predictions_path: Path) -> set[str]:
    done: set[str] = set()
    if not predictions_path.exists():
        return done
    for line in predictions_path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            row = json.loads(line)
            if isinstance(row, dict) and row.get("instance_id"):
                done.add(str(row["instance_id"]))
        except json.JSONDecodeError:
            continue
    return done


def parse_json_summary(raw: str) -> dict[str, Any]:
    repo_root = Path(__file__).resolve().parents[2]
    if str(repo_root) not in sys.path:
        sys.path.insert(0, str(repo_root))
    from benchmarks.terminal_bench.ateam_agent import parse_ateam_summary

    return parse_ateam_summary(raw) or {}


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run ATeam-TUI on SWE-bench instances")
    parser.add_argument(
        "--dataset",
        default="SWE-bench/SWE-bench_Verified",
        help="Local .jsonl/.json path or HuggingFace dataset id",
    )
    parser.add_argument("--split", default="test", help="HuggingFace dataset split")
    parser.add_argument("--output-dir", required=True, help="Directory for predictions, traces, patches")
    parser.add_argument(
        "--mode",
        choices=("local", "sandbox", "docker"),
        default="local",
        help="Execution mode: local (single-commit snapshot), sandbox (airtight Docker container), docker (per-instance SWE image)",
    )
    parser.add_argument(
        "--sandbox-image",
        default="docker.1ms.run/library/python:3.12.5-bookworm",
        help="Base Docker image for --mode sandbox (must include git, bash, python3)",
    )
    parser.add_argument("--codex-home", default=None, help="Source CODEX_HOME for --mode sandbox/docker (default: $CODEX_HOME or ~/.codex)")
    parser.add_argument("--repo-cache", default="~/.cache/ateam-swebench/repos", help="Bare git repo cache")
    parser.add_argument("--runtime-cache", default="~/.cache/ateam-tb", help="Cache dir for extracted ATeam sandbox/docker runtime")
    parser.add_argument("--ateam-bin", default="ateam", help="Local ateam CLI command (e.g. 'ateam' or 'node dist/cli/index.js')")
    parser.add_argument("--docker-ateam-bin", default=None, help="Explicit ateam CLI command inside Docker container (defaults to mounted /opt/ateam-runtime/bin/ateam)")
    parser.add_argument("--docker-ateam-mount", default=None, help="Host ATeam repo path mounted to /opt/ateam")
    parser.add_argument(
        "--docker-image-template",
        default="swebench/sweb.eval.x86_64.{instance_id_docker}:latest",
        help="SWE-bench Docker image template",
    )
    parser.add_argument("--model-name", default="ateam-tui", help="model_name_or_path recorded in predictions.jsonl")
    parser.add_argument("--planner", default=None, help="Override planner harness")
    parser.add_argument("--worker", default=None, help="Override worker harness")
    parser.add_argument("--reviewer", default=None, help="Override reviewer harness")
    parser.add_argument("--planner-model", default=None, help="Override planner model")
    parser.add_argument("--worker-model", default=None, help="Override worker model")
    parser.add_argument("--no-reviewer", action="store_true", help="Disable reviewer stage for ablation")
    parser.add_argument("--max-concurrency", type=int, default=None, help="Override worker concurrency")
    parser.add_argument("--max-retries", type=int, default=None, help="Override task max retries")
    parser.add_argument("--timeout", type=int, default=1200, help="Per-instance timeout in seconds")
    parser.add_argument("--workers", type=int, default=1, help="Parallel SWE-bench instance workers")
    parser.add_argument("--limit", type=int, default=None, help="Max number of instances to run")
    parser.add_argument("--instance-ids", nargs="*", default=None, help="Filter to specific instance IDs")
    parser.add_argument("--resume", action="store_true", help="Skip instances already in predictions.jsonl")
    parser.add_argument("--verbose", action="store_true", help="Stream ateam progress to stderr")
    parser.add_argument("--dry-run", action="store_true", help="Prepare prompts and print commands without executing")
    args = parser.parse_args(argv)

    out_dir = Path(args.output_dir).resolve()
    traces_dir = out_dir / "traces"
    patches_dir = out_dir / "patches"
    prompts_dir = out_dir / "prompts"
    for directory in (out_dir, traces_dir, patches_dir, prompts_dir):
        directory.mkdir(parents=True, exist_ok=True)

    predictions_path = out_dir / "predictions.jsonl"
    completed_ids = read_completed_instance_ids(predictions_path) if args.resume else set()
    filter_ids = set(args.instance_ids) if args.instance_ids else None
    instances = load_instances(args.dataset, split=args.split, instance_ids=filter_ids, limit=args.limit)

    repo_cache = Path(args.repo_cache).expanduser().resolve()
    runtime_cache = Path(args.runtime_cache).expanduser().resolve()
    runtime_dir: Path | None = None
    if args.mode in ("sandbox", "docker") and not args.dry_run:
        runtime_dir = ensure_extracted_runtime_dir(cache_dir=runtime_cache)

    results_summary: list[dict[str, Any]] = []
    if args.resume and (out_dir / "summary.json").exists():
        try:
            prev = json.loads((out_dir / "summary.json").read_text(encoding="utf-8"))
            if isinstance(prev, dict) and isinstance(prev.get("instances"), list):
                results_summary = [
                    r for r in prev["instances"]
                    if isinstance(r, dict) and str(r.get("instance_id", "")) in completed_ids
                ]
        except json.JSONDecodeError:
            pass

    write_lock = threading.Lock()
    total_instances = len(instances)

    def flush_summary() -> None:
        aggregate = {
            "dataset": args.dataset,
            "mode": args.mode,
            "model_name": args.model_name,
            "dry_run": args.dry_run,
            "workers": max(1, int(args.workers)),
            "total_processed": len(results_summary),
            "non_empty_patches": sum(1 for r in results_summary if r.get("non_empty_patch")),
            "completed_runs": sum(1 for r in results_summary if r.get("status") == "completed"),
            "predictions_path": str(predictions_path),
            "instances": results_summary,
        }
        (out_dir / "summary.json").write_text(
            json.dumps(aggregate, indent=2, ensure_ascii=False) + "\n",
            encoding="utf-8",
        )

    pending: list[tuple[int, dict[str, Any]]] = []
    for idx, instance in enumerate(instances, start=1):
        instance_id = str(instance["instance_id"])
        if instance_id in completed_ids:
            print(f"[{idx}/{total_instances}] {instance_id}: skipped (already in predictions.jsonl)")
            continue
        pending.append((idx, instance))

    def process_one(idx: int, instance: dict[str, Any]) -> None:
        instance_id = str(instance["instance_id"])
        prompt_file = prompts_dir / f"{instance_id}.txt"
        trace_file = traces_dir / f"{instance_id}.jsonl"
        diff_file = patches_dir / f"{instance_id}.patch"
        prompt_file.write_text(build_prompt(instance), encoding="utf-8")

        if args.dry_run:
            preview_bin = (
                "/opt/ateam-runtime/bin/ateam"
                if args.mode == "sandbox"
                else (
                    args.ateam_bin
                    if args.mode == "local"
                    else (args.docker_ateam_bin or "/opt/ateam-runtime/bin/ateam")
                )
            )
            preview_cmd = build_ateam_command(
                ateam_bin=preview_bin,
                prompt_file=prompt_file if args.mode == "local" else Path("/ateam-io/prompt.txt"),
                cwd=Path("<clean-snapshot>" if args.mode == "local" else "/testbed"),
                trace_file=trace_file if args.mode == "local" else Path("/ateam-io/trace.jsonl"),
                diff_file=diff_file if args.mode == "local" else Path("/ateam-io/patch.diff"),
                args=args,
            )
            with write_lock:
                results_summary.append(
                    {
                        "instance_id": instance_id,
                        "mode": args.mode,
                        "prompt_file": str(prompt_file),
                        "command": preview_cmd,
                    }
                )
                print(
                    f"[{idx}/{total_instances}] {instance_id}: dry-run ready -> "
                    f"{' '.join(shlex.quote(c) for c in preview_cmd)}",
                    flush=True,
                )
            return

        started = time.monotonic()
        print(f"[{idx}/{total_instances}] {instance_id}: running ({args.mode})...", flush=True)
        if args.mode == "local":
            exit_code, stdout_text, stderr_text, patch = run_instance_local(
                instance,
                prompt_file=prompt_file,
                trace_file=trace_file,
                diff_file=diff_file,
                repo_cache=repo_cache,
                args=args,
            )
        elif args.mode == "sandbox":
            assert runtime_dir is not None
            exit_code, stdout_text, stderr_text, patch = run_instance_sandbox(
                instance,
                prompt_file=prompt_file,
                trace_file=trace_file,
                diff_file=diff_file,
                repo_cache=repo_cache,
                runtime_dir=runtime_dir,
                args=args,
            )
        else:
            exit_code, stdout_text, stderr_text, patch = run_instance_docker(
                instance,
                prompt_file=prompt_file,
                trace_file=trace_file,
                diff_file=diff_file,
                runtime_dir=runtime_dir,
                args=args,
            )

        elapsed_s = round(time.monotonic() - started, 2)
        run_meta = parse_json_summary(stdout_text)
        if stderr_text:
            (traces_dir / f"{instance_id}.stderr.log").write_text(stderr_text, encoding="utf-8")

        prediction_row = {
            "instance_id": instance_id,
            "model_name_or_path": args.model_name,
            "model_patch": patch,
        }
        metrics = run_meta.get("metrics") or {}
        row_summary = {
            "instance_id": instance_id,
            "status": run_meta.get("status", "completed" if exit_code == 0 else "failed"),
            "exit_code": exit_code,
            "elapsed_seconds": elapsed_s,
            "patch_bytes": len(patch.encode("utf-8")),
            "non_empty_patch": bool(patch.strip()),
            "plan_tasks": metrics.get("planTaskCount", 0),
            "tool_calls": metrics.get("toolCallsStarted", 0),
            "estimated_output_tokens": metrics.get("estimatedOutputTokens", 0),
            "trace_path": str(trace_file),
            "patch_path": str(diff_file),
        }
        with write_lock:
            with predictions_path.open("a", encoding="utf-8") as fp:
                fp.write(json.dumps(prediction_row, ensure_ascii=False) + "\n")
            results_summary.append(row_summary)
            flush_summary()
            print(
                f"[{idx}/{total_instances}] {instance_id}: status={row_summary['status']} "
                f"patch={row_summary['patch_bytes']}B elapsed={elapsed_s}s",
                flush=True,
            )

    worker_count = max(1, int(args.workers))
    remaining_queue = list(pending)
    for pass_num in range(1, 4):
        if not remaining_queue:
            break
        if pass_num > 1:
            print(
                f"\n[retry pass {pass_num}] Retrying {len(remaining_queue)} instance(s) that hit transient errors...",
                flush=True,
            )
            time.sleep(15)
        failed_in_pass: list[tuple[int, dict[str, Any]]] = []
        if worker_count == 1 or args.dry_run:
            for idx, instance in remaining_queue:
                try:
                    process_one(idx, instance)
                except Exception as exc:
                    print(
                        f"[{idx}/{total_instances}] {instance['instance_id']}: ERROR ({exc}); will retry",
                        file=sys.stderr,
                        flush=True,
                    )
                    failed_in_pass.append((idx, instance))
        else:
            with ThreadPoolExecutor(max_workers=worker_count) as pool:
                future_map = {
                    pool.submit(process_one, idx, inst): (idx, inst)
                    for idx, inst in remaining_queue
                }
                for fut in as_completed(future_map):
                    idx, inst = future_map[fut]
                    try:
                        fut.result()
                    except Exception as exc:
                        print(
                            f"[{idx}/{total_instances}] {inst['instance_id']}: ERROR ({exc}); will retry",
                            file=sys.stderr,
                            flush=True,
                        )
                        failed_in_pass.append((idx, inst))
        remaining_queue = failed_in_pass

    if remaining_queue:
        print(
            f"\n[ERROR] {len(remaining_queue)} instance(s) still failed after 3 passes: "
            f"{[inst['instance_id'] for _, inst in remaining_queue]}",
            file=sys.stderr,
            flush=True,
        )

    flush_summary()

    if not args.dry_run:
        print(
            "\nDone! Evaluate generated predictions with official SWE-bench harness:\n"
            f"  python -m swebench.harness.run_evaluation \\\n"
            f"    --dataset_name {args.dataset} \\\n"
            f"    --predictions_path {predictions_path} \\\n"
            f"    --max_workers 2 \\\n"
            f"    --run_id {out_dir.name}"
        )
    return 1 if remaining_queue else 0


if __name__ == "__main__":
    raise SystemExit(main())
