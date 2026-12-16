#!/usr/bin/env python3
"""
Terminal-Bench / Harbor adapter for ATeam-TUI (`ateam run`).

Usage with Terminal-Bench:
    tb run \\
      --dataset terminal-bench-core==0.1.1 \\
      --agent-import-path benchmarks.terminal_bench.ateam_agent:ATeamTerminalBenchAgent \\
      --agent-kwarg planner=codex \\
      --agent-kwarg worker=codex \\
      --agent-kwarg timeout_seconds=900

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
import json
import os
import shlex
import subprocess
import sys
import tempfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Mapping, Sequence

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
        disable_reviewer: bool = False,
        max_concurrency: int | None = None,
        max_retries: int | None = None,
        timeout_seconds: int = 900,
        permission: str = "allow",
        workspace: str = "shared",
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
        self.disable_reviewer = bool(disable_reviewer)
        self.max_concurrency = max_concurrency
        self.max_retries = max_retries
        self.timeout_seconds = int(timeout_seconds)
        self.permission = permission
        self.workspace = workspace
        self.env_vars = tuple(env_vars)

    @staticmethod
    def name() -> str:
        return "ateam-tui"

    def _collect_env_exports(self) -> str:
        exports: list[str] = []
        for var in self.env_vars:
            val = os.environ.get(var)
            if val:
                exports.append(f"export {var}={shlex.quote(val)}")
        return "; ".join(exports)

    def perform_task(
        self,
        instruction: str,
        session: Any,
        logging_dir: Path | None = None,
    ) -> AgentResult:
        """
        Execute a Terminal-Bench task inside the provided container `session`.

        Supports both tmux-based `TerminalSession` (`send_keys`) and
        container-exec sessions (`exec` / `execute_command`).
        """
        log_dir = Path(logging_dir) if logging_dir else Path(tempfile.mkdtemp(prefix="ateam-tb-"))
        log_dir.mkdir(parents=True, exist_ok=True)

        container_prompt = "/tmp/ateam-tb-prompt.txt"
        container_trace = "/tmp/ateam-tb-trace.jsonl"
        container_summary = "/tmp/ateam-tb-summary.json"
        encoded_prompt = base64.b64encode(instruction.encode("utf-8")).decode("ascii")

        ateam_argv = build_ateam_run_command(
            prompt_file=container_prompt,
            cwd=".",
            trace_file=container_trace,
            ateam_bin=self.ateam_bin,
            planner=self.planner,
            worker=self.worker,
            reviewer=self.reviewer,
            planner_model=self.planner_model,
            worker_model=self.worker_model,
            disable_reviewer=self.disable_reviewer,
            max_concurrency=self.max_concurrency,
            max_retries=self.max_retries,
            timeout_seconds=self.timeout_seconds,
            permission=self.permission,
            workspace=self.workspace,
        )
        ateam_cmd = " ".join(shlex.quote(part) for part in ateam_argv)
        env_prefix = self._collect_env_exports()
        shell_script = (
            f"printf %s {shlex.quote(encoded_prompt)} | base64 -d > {container_prompt} && "
            f"{(env_prefix + '; ') if env_prefix else ''}"
            f"{ateam_cmd} > {container_summary}"
        )

        # Dispatch via session API (container exec preferred, fallback to tmux send_keys).
        if hasattr(session, "container") and hasattr(session.container, "exec_run"):
            exec_res = session.container.exec_run(["bash", "-lc", shell_script], demux=True)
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
            session.send_keys([shell_script, "Enter"], block=True, max_timeout_sec=self.timeout_seconds + 30)
            summary_raw = self._read_container_file(session, container_summary) or ""
            trace_raw = self._read_container_file(session, container_trace)
            exit_code = 0
        else:
            raise TypeError(f"Unsupported Terminal-Bench session object: {type(session)!r}")

        trace_path = log_dir / "ateam-trajectory.jsonl"
        if trace_raw is not None:
            trace_path.write_text(trace_raw, encoding="utf-8")
        if summary_raw:
            (log_dir / "ateam-summary.json").write_text(summary_raw, encoding="utf-8")

        return self._build_agent_result(summary_raw, trace_path, exit_code)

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
        planner_model=args.planner_model,
        worker_model=args.worker_model,
        disable_reviewer=args.no_reviewer,
        timeout_seconds=args.timeout,
        verbose=args.verbose,
    )
    if args.dry_run:
        print(json.dumps({"command": cmd, "workdir": str(workdir), "trace": str(trace_file)}, indent=2))
        return 0

    proc = subprocess.run(cmd, cwd=str(workdir), capture_output=True, text=True)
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
    parser.add_argument("--planner-model", default=None, help="Override planner model")
    parser.add_argument("--worker-model", default=None, help="Override worker model")
    parser.add_argument("--no-reviewer", action="store_true", help="Disable reviewer stage")
    parser.add_argument("--timeout", type=int, default=900, help="Run timeout in seconds")
    parser.add_argument("--verbose", action="store_true", help="Verbose stderr progress")
    parser.add_argument("--dry-run", action="store_true", help="Print resolved command without running")
    args = parser.parse_args(argv)
    return run_local_smoke(args)


if __name__ == "__main__":
    raise SystemExit(main())
