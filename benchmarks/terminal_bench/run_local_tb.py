#!/usr/bin/env python3
"""
Local sandbox runner for official `terminal-bench-core==0.1.1` tasks using
`ateam run` and the official `tests/test_outputs.py` pytest verifiers.

This runner is designed for environments where host-authenticated ACP harnesses
(e.g. `agy`, `codex-acp`) run directly on the host rather than inside a fresh
container image. Each task is provisioned in an isolated temporary directory
mirroring the task's Dockerfile layout, executed via `ateam run`, and verified
against the official `test_outputs.py` suite.

Usage:
    ~/.cache/ateam-tb/venv312/bin/python benchmarks/terminal_bench/run_local_tb.py \\
      --output-dir ~/.cache/ateam-tb/runs/tb-core-5 \\
      --tasks hello-world csv-to-parquet fix-git sqlite-db-truncate organization-json-generator
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any, Sequence

import yaml


def _replace_app_path(text: str, app_dir: Path) -> str:
    return re.sub(r"/app(?=/|[^A-Za-z0-9_-]|$)", lambda _: str(app_dir), text)


DEFAULT_TASKS: tuple[str, ...] = (
    "hello-world",
    "csv-to-parquet",
    "heterogeneous-dates",
    "sqlite-db-truncate",
    "organization-json-generator",
)


def provision_task_workspace(task_id: str, task_dir: Path, app_dir: Path) -> Path:
    """
    Reproduce the task Dockerfile's `/app` layout inside `app_dir` and return
    the working directory (`cwd`) where the agent starts.
    """
    app_dir.mkdir(parents=True, exist_ok=True)

    if task_id == "hello-world":
        return app_dir

    if task_id == "csv-to-parquet":
        shutil.copy2(task_dir / "task-deps" / "data.csv", app_dir / "data.csv")
        return app_dir

    if task_id == "heterogeneous-dates":
        deps = task_dir / "task-deps"
        for item in deps.iterdir():
            dst = app_dir / item.name
            if item.is_dir():
                shutil.copytree(item, dst)
            else:
                shutil.copy2(item, dst)
        return app_dir

    if task_id == "sqlite-db-truncate":
        shutil.copy2(task_dir / "trunc.db", app_dir / "trunc.db")
        return app_dir

    if task_id == "organization-json-generator":
        data_dir = app_dir / "data"
        data_dir.mkdir(parents=True, exist_ok=True)
        for name in ("departments.csv", "employees.csv", "projects.csv"):
            shutil.copy2(task_dir / name, data_dir / name)
        shutil.copy2(task_dir / "schema.json", app_dir / "schema.json")
        return app_dir

    if task_id == "fix-git":
        resources_dst = app_dir / "resources"
        shutil.copytree(task_dir / "resources", resources_dst)
        site_dir = app_dir / "personal-site"
        subprocess.run(
            ["git", "clone", "-q", "https://github.com/TheMikeMerrill/personal-site.git", str(site_dir)],
            check=True,
        )
        subprocess.run(["git", "-C", str(site_dir), "config", "user.email", "test@example.com"], check=True)
        subprocess.run(["git", "-C", str(site_dir), "config", "user.name", "Test User"], check=True)
        subprocess.run(["git", "-C", str(site_dir), "remote", "rm", "origin"], check=True)
        subprocess.run(["git", "-C", str(site_dir), "reset", "--hard", "-q", "d7d3e4b"], check=True)
        subprocess.run(["git", "-C", str(site_dir), "checkout", "-q", "HEAD~1"], check=True)
        shutil.copy2(resources_dst / "patch_files" / "about.md", site_dir / "_includes" / "about.md")
        shutil.copy2(resources_dst / "patch_files" / "default.html", site_dir / "_layouts" / "default.html")
        subprocess.run(["git", "-C", str(site_dir), "add", "-A"], check=True)
        subprocess.run(["git", "-C", str(site_dir), "commit", "-q", "-m", "Move to Stanford"], check=True)
        subprocess.run(["git", "-C", str(site_dir), "checkout", "-q", "master"], check=True)
        return site_dir

    raise ValueError(f"Unsupported local Terminal-Bench task: {task_id}")


def run_pytest_verifier(
    task_dir: Path,
    app_dir: Path,
    pytest_bin: str,
    verify_dir: Path,
    env: dict[str, str] | None = None,
) -> tuple[bool, int, str]:
    """Run the official `tests/test_outputs.py` with `/app` mapped to `app_dir`."""
    verify_dir.mkdir(parents=True, exist_ok=True)
    src_test = task_dir / "tests" / "test_outputs.py"
    mapped_test = verify_dir / "test_outputs.py"
    raw = src_test.read_text(encoding="utf-8")
    mapped = _replace_app_path(raw, app_dir)
    mapped_test.write_text(mapped, encoding="utf-8")

    try:
        proc = subprocess.run(
            [pytest_bin, "-rA", str(mapped_test)],
            cwd=str(app_dir),
            env=env,
            capture_output=True,
            text=True,
            timeout=90,
        )
        output = (proc.stdout or "") + ("\n" + proc.stderr if proc.stderr else "")
        return proc.returncode == 0, proc.returncode, output
    except subprocess.TimeoutExpired as exc:
        out = exc.stdout.decode("utf-8", "replace") if isinstance(exc.stdout, bytes) else (exc.stdout or "")
        err = exc.stderr.decode("utf-8", "replace") if isinstance(exc.stderr, bytes) else (exc.stderr or "")
        return False, 124, f"{out}\n{err}\n[pytest] timed out after 90s"


def parse_json_object(raw: str) -> dict[str, Any]:
    repo_root = Path(__file__).resolve().parents[2]
    if str(repo_root) not in sys.path:
        sys.path.insert(0, str(repo_root))
    from benchmarks.terminal_bench.ateam_agent import parse_ateam_summary

    return parse_ateam_summary(raw) or {}


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Run official terminal-bench-core tasks locally via `ateam run` + pytest"
    )
    parser.add_argument(
        "--dataset-dir",
        default="~/.cache/terminal-bench/terminal-bench-core/0.1.1",
        help="Path to downloaded terminal-bench-core dataset",
    )
    parser.add_argument("--output-dir", required=True, help="Output directory for traces & summary")
    parser.add_argument("--tasks", nargs="+", default=list(DEFAULT_TASKS), help="Task IDs to evaluate")
    parser.add_argument("--ateam-bin", default="ateam", help="ateam CLI command")
    parser.add_argument(
        "--pytest-bin",
        default=str(Path(sys.executable).parent / "pytest"),
        help="pytest executable with pandas/pyarrow/jsonschema installed",
    )
    parser.add_argument("--planner", default=None, help="Override planner harness")
    parser.add_argument("--worker", default=None, help="Override worker harness")
    parser.add_argument("--no-reviewer", action="store_true", help="Disable reviewer stage")
    parser.add_argument("--timeout", type=int, default=360, help="Per-task timeout in seconds")
    parser.add_argument("--verbose", action="store_true", help="Verbose stderr progress")
    args = parser.parse_args(argv)

    dataset_dir = Path(args.dataset_dir).expanduser().resolve()
    out_dir = Path(args.output_dir).resolve()
    traces_dir = out_dir / "traces"
    logs_dir = out_dir / "logs"
    for d in (out_dir, traces_dir, logs_dir):
        d.mkdir(parents=True, exist_ok=True)

    results: list[dict[str, Any]] = []

    for idx, task_id in enumerate(args.tasks, start=1):
        task_dir = dataset_dir / task_id
        if not task_dir.exists():
            raise FileNotFoundError(f"Task directory not found: {task_dir}")
        task_yaml = yaml.safe_load((task_dir / "task.yaml").read_text(encoding="utf-8"))
        difficulty = str(task_yaml.get("difficulty", "unknown"))
        category = str(task_yaml.get("category", "unknown"))
        raw_instruction = str(task_yaml["instruction"]).strip()

        sandbox_root = Path(tempfile.mkdtemp(prefix=f"tb-{task_id}-"))
        app_dir = sandbox_root / "app"
        verify_dir = sandbox_root / "verify"
        trace_file = traces_dir / f"{task_id}.jsonl"

        try:
            agent_cwd = provision_task_workspace(task_id, task_dir, app_dir)
            instruction = _replace_app_path(raw_instruction, app_dir)
            prompt_file = logs_dir / f"{task_id}.prompt.txt"
            prompt_file.write_text(instruction, encoding="utf-8")

            cmd = shlex.split(args.ateam_bin) + [
                "run",
                "--prompt-file",
                str(prompt_file),
                "--cwd",
                str(agent_cwd),
                "--permission",
                "allow",
                "--workspace",
                "shared",
                "--timeout",
                str(args.timeout),
                "--trace",
                str(trace_file),
                "--json",
            ]
            if args.planner:
                cmd.extend(["--planner", args.planner])
            if args.worker:
                cmd.extend(["--worker", args.worker])
            if args.no_reviewer:
                cmd.append("--no-reviewer")
            if args.verbose:
                cmd.append("--verbose")

            # Make venv python/tools visible on PATH for data tasks (pandas/pyarrow/jsonschema)
            env = os.environ.copy()
            venv_bin = str(Path(sys.executable).parent)
            env["PATH"] = f"{venv_bin}:{env.get('PATH', '')}"

            print(f"[{idx}/{len(args.tasks)}] {task_id} ({difficulty}/{category}): running...", flush=True)
            t0 = time.monotonic()
            run_timeout = max(60, int(args.timeout) + 120)
            try:
                proc = subprocess.run(cmd, capture_output=True, text=True, env=env, timeout=run_timeout)
                proc_rc, proc_stdout, proc_stderr = proc.returncode, proc.stdout, proc.stderr
            except subprocess.TimeoutExpired as exc:
                proc_rc = 124
                proc_stdout = exc.stdout.decode("utf-8", "replace") if isinstance(exc.stdout, bytes) else (exc.stdout or "")
                proc_stderr = (
                    (exc.stderr.decode("utf-8", "replace") if isinstance(exc.stderr, bytes) else (exc.stderr or ""))
                    + f"\n[local-tb] Hard timeout after {run_timeout}s\n"
                )
            elapsed_s = round(time.monotonic() - t0, 2)

            if proc_stderr:
                (logs_dir / f"{task_id}.stderr.log").write_text(proc_stderr, encoding="utf-8")
            (logs_dir / f"{task_id}.summary.json").write_text(proc_stdout, encoding="utf-8")
            summary = parse_json_object(proc_stdout)
            metrics = summary.get("metrics") or {}

            passed, pytest_rc, pytest_out = run_pytest_verifier(
                task_dir, app_dir, args.pytest_bin, verify_dir, env=env
            )
            (logs_dir / f"{task_id}.pytest.log").write_text(pytest_out, encoding="utf-8")

            row = {
                "task_id": task_id,
                "difficulty": difficulty,
                "category": category,
                "passed": passed,
                "pytest_exit_code": pytest_rc,
                "ateam_status": summary.get("status", "failed" if proc_rc != 0 else "completed"),
                "ateam_exit_code": proc_rc,
                "elapsed_seconds": elapsed_s,
                "plan_tasks": metrics.get("planTaskCount", 0),
                "tool_calls": metrics.get("toolCallsStarted", 0),
                "reviews_total": metrics.get("reviewsTotal", 0),
                "estimated_output_tokens": metrics.get("estimatedOutputTokens", 0),
                "trace_path": str(trace_file),
            }
            results.append(row)
            verdict = "PASS" if passed else "FAIL"
            print(
                f"[{idx}/{len(args.tasks)}] {task_id}: {verdict} "
                f"(status={row['ateam_status']}, elapsed={elapsed_s}s, tasks={row['plan_tasks']}, tools={row['tool_calls']})",
                flush=True,
            )
        finally:
            shutil.rmtree(sandbox_root, ignore_errors=True)

    passed_count = sum(1 for r in results if r["passed"])
    aggregate = {
        "dataset": "terminal-bench-core==0.1.1",
        "execution_mode": "local-sandbox-with-official-pytest",
        "total_tasks": len(results),
        "passed_tasks": passed_count,
        "pass_rate": round(passed_count / len(results), 4) if results else 0.0,
        "tasks": results,
    }
    (out_dir / "summary.json").write_text(
        json.dumps(aggregate, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )
    print(f"\nTerminal-Bench Summary: {passed_count}/{len(results)} passed ({aggregate['pass_rate']*100:.1f}%)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
