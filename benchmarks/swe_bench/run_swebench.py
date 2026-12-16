#!/usr/bin/env python3
"""
SWE-bench (Verified / Lite / custom JSONL) evaluation runner for ATeam-TUI.

Generates official SWE-bench `predictions.jsonl` alongside per-instance JSONL
trajectories (`traces/<instance_id>.jsonl`), raw `.patch` files, and an
aggregate `summary.json` report.

Examples:
    # 1. Dry-run on a local JSONL file to validate setup:
    python3 benchmarks/swe_bench/run_swebench.py \\
      --dataset ./sample-swebench.jsonl \\
      --output-dir ./eval-runs/smoke \\
      --dry-run

    # 2. Run 10 instances from SWE-bench Verified locally with git worktrees:
    python3 benchmarks/swe_bench/run_swebench.py \\
      --dataset SWE-bench/SWE-bench_Verified \\
      --output-dir ./eval-runs/swebench-verified-10 \\
      --limit 10 \\
      --planner codex --worker codex \\
      --timeout 1200 \\
      --resume

    # 3. Run inside official SWE-bench Docker images:
    python3 benchmarks/swe_bench/run_swebench.py \\
      --dataset SWE-bench/SWE-bench_Verified \\
      --mode docker \\
      --output-dir ./eval-runs/swebench-docker \\
      --limit 5
"""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import json
import os
import shlex
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from typing import Any, Iterable, Sequence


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
            subprocess.run(
                ["git", "clone", "--bare", url, str(bare_dir)],
                check=True,
            )
    return bare_dir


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
            subprocess.run(
                ["git", "--git-dir", str(bare_repo), "worktree", "add", "--detach", str(work_dir), base_commit],
                check=True,
                capture_output=True,
                text=True,
            )
        cmd = build_ateam_command(
            ateam_bin=args.ateam_bin,
            prompt_file=prompt_file,
            cwd=work_dir,
            trace_file=trace_file,
            diff_file=diff_file,
            args=args,
        )
        proc = subprocess.run(cmd, capture_output=True, text=True)
        patch = diff_file.read_text(encoding="utf-8") if diff_file.exists() else ""
        return proc.returncode, proc.stdout, proc.stderr, patch
    finally:
        with _repo_lock(repo):
            subprocess.run(
                ["git", "--git-dir", str(bare_repo), "worktree", "remove", "--force", str(work_dir)],
                capture_output=True,
                text=True,
            )
        shutil.rmtree(work_dir, ignore_errors=True)


def run_instance_docker(
    instance: dict[str, Any],
    *,
    prompt_file: Path,
    trace_file: Path,
    diff_file: Path,
    args: argparse.Namespace,
) -> tuple[int, str, str, str]:
    instance_id = str(instance["instance_id"])
    image = args.docker_image_template.format(
        instance_id=instance_id,
        instance_id_lower=instance_id.lower(),
    )
    io_dir = Path(tempfile.mkdtemp(prefix=f"swebench-docker-{instance_id}-"))
    try:
        shutil.copy2(prompt_file, io_dir / "prompt.txt")
        container_cmd = build_ateam_command(
            ateam_bin=args.docker_ateam_bin,
            prompt_file=Path("/ateam-io/prompt.txt"),
            cwd=Path("/testbed"),
            trace_file=Path("/ateam-io/trace.jsonl"),
            diff_file=Path("/ateam-io/patch.diff"),
            args=args,
        )
        docker_cmd = [
            "docker",
            "run",
            "--rm",
            "-v",
            f"{io_dir}:/ateam-io",
            "-w",
            "/testbed",
        ]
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
            "HTTP_PROXY",
            "HTTPS_PROXY",
            "NO_PROXY",
        ):
            if os.environ.get(env_key):
                docker_cmd.extend(["-e", env_key])
        docker_cmd.append(image)
        docker_cmd.extend(container_cmd)

        proc = subprocess.run(docker_cmd, capture_output=True, text=True)
        if (io_dir / "trace.jsonl").exists():
            shutil.copy2(io_dir / "trace.jsonl", trace_file)
        patch = ""
        if (io_dir / "patch.diff").exists():
            patch = (io_dir / "patch.diff").read_text(encoding="utf-8")
            diff_file.write_text(patch, encoding="utf-8")
        return proc.returncode, proc.stdout, proc.stderr, patch
    finally:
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
    text = raw.strip()
    if not text:
        return {}
    try:
        parsed = json.loads(text)
        return parsed if isinstance(parsed, dict) else {}
    except json.JSONDecodeError:
        return {}


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run ATeam-TUI on SWE-bench instances")
    parser.add_argument(
        "--dataset",
        default="SWE-bench/SWE-bench_Verified",
        help="Local .jsonl/.json path or HuggingFace dataset id",
    )
    parser.add_argument("--split", default="test", help="HuggingFace dataset split")
    parser.add_argument("--output-dir", required=True, help="Directory for predictions, traces, patches")
    parser.add_argument("--mode", choices=("local", "docker"), default="local", help="Execution mode")
    parser.add_argument("--repo-cache", default="~/.cache/ateam-swebench/repos", help="Bare git repo cache")
    parser.add_argument("--ateam-bin", default="ateam", help="Local ateam CLI command (e.g. 'ateam' or 'node dist/cli/index.js')")
    parser.add_argument("--docker-ateam-bin", default="ateam", help="ateam CLI command inside Docker container")
    parser.add_argument("--docker-ateam-mount", default=None, help="Host ATeam repo path mounted to /opt/ateam")
    parser.add_argument(
        "--docker-image-template",
        default="swebench/sweb.eval.x86_64.{instance_id_lower}:latest",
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
    results_summary: list[dict[str, Any]] = []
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
            preview_cmd = build_ateam_command(
                ateam_bin=args.ateam_bin if args.mode == "local" else args.docker_ateam_bin,
                prompt_file=prompt_file,
                cwd=Path("<worktree>" if args.mode == "local" else "/testbed"),
                trace_file=trace_file,
                diff_file=diff_file,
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
        else:
            exit_code, stdout_text, stderr_text, patch = run_instance_docker(
                instance,
                prompt_file=prompt_file,
                trace_file=trace_file,
                diff_file=diff_file,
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
    if worker_count == 1 or args.dry_run:
        for idx, instance in pending:
            process_one(idx, instance)
    else:
        with ThreadPoolExecutor(max_workers=worker_count) as pool:
            futures = [pool.submit(process_one, idx, inst) for idx, inst in pending]
            for fut in as_completed(futures):
                fut.result()

    flush_summary()

    if not args.dry_run:
        print(
            "\nDone! Evaluate generated predictions with official SWE-bench harness:\n"
            f"  python -m swebench.harness.run_evaluation \\\n"
            f"    --dataset_name {args.dataset} \\\n"
            f"    --predictions_path {predictions_path} \\\n"
            f"    --max_workers 4 \\\n"
            f"    --run_id {out_dir.name}"
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
