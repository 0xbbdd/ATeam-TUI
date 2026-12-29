#!/usr/bin/env python3
"""
ProgramBench cleanroom container adapter for ATeam-TUI (`ateam run`).

Runs ATeam-TUI (including P0 SharedBoard + P1 `--self-manage` bounded
self-organization) inside official ProgramBench `task_cleanroom_v6` Docker
containers with zero host-side Gitea/Mattermost infrastructure or `sudo -n`
requirements, then extracts official `<output_dir>/<instance_id>/submission.tar.gz`
archives ready for `uvx programbench eval <output_dir>`.

Usage:
    # Dry-run plan for 1h smoke test on ctags
    python3 benchmarks/program_bench/run_programbench.py \\
      --task universal-ctags__ctags.243595e \\
      --hours 1 \\
      --max-concurrency 4 \\
      --output-dir ./pb-runs/ctags-1h \\
      --dry-run

    # Live 1h run on ctags + official evaluation
    python3 benchmarks/program_bench/run_programbench.py \\
      --task universal-ctags__ctags.243595e \\
      --hours 1 \\
      --planner codex --worker codex --reviewer codex \\
      --max-concurrency 4 \\
      --output-dir ./pb-runs/ctags-1h \\
      --eval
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

REPO_ROOT = Path(__file__).resolve().parents[2]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from benchmarks.terminal_bench.ateam_agent import (  # noqa: E402
    CONTAINER_ATEAM_HOME,
    CONTAINER_CODEX_HOME,
    CONTAINER_RUNTIME_DIR,
    DEFAULT_PASSTHROUGH_ENV_VARS,
    SEARCH_ENGINE_SINKHOLE_HOSTS,
    build_container_cleanup_command,
    build_container_env_setup,
    build_hosts_sinkhole_command,
    build_sanitized_codex_home_tar,
    ensure_runtime_bundle,
    parse_ateam_summary,
    wrap_command_with_hard_timeout,
)

PROGRAMBENCH_IMAGE_TAG = "task_cleanroom_v6"
PROGRAMBENCH_DEFAULT_WORKDIR = "/workspace"

# Official 5-task core suite from Agensh & SMAT papers
PROGRAMBENCH_PAPER_5_TASKS: tuple[str, ...] = (
    "jgm__pandoc.5caad90",
    "gromacs__gromacs.665ea4c",
    "universal-ctags__ctags.243595e",
    "php__php-src.c891263",
    "ffmpeg__ffmpeg.360a402",
)

# Full 20-task table supported by the ProgramBench v6 cleanroom release
PROGRAMBENCH_ALL_TASKS: tuple[str, ...] = (
    "ffmpeg__ffmpeg.360a402",
    "universal-ctags__ctags.243595e",
    "typst__typst.88356d0",
    "php__php-src.c891263",
    "gromacs__gromacs.665ea4c",
    "jgm__pandoc.5caad90",
    "bellard__quickjs.d7ae12a",
    "danmar__cppcheck.0a5b103",
    "alecthomas__chroma.8d04def",
    "ast-grep__ast-grep.dde0fe0",
    "duckdb__duckdb.bdb65ec",
    "johnkerl__miller.8d85b46",
    "nukesor__pueue.8b9d6fe",
    "osgeo__gdal.0847f12",
    "osgeo__proj.75d455c",
    "samtools__samtools.aa823b5",
    "stathissideris__ditaa.f2286c4",
    "tinycc__tinycc.9b8765d",
    "tstack__lnav.ee34494",
    "doxygen__doxygen.966d98e",
)

DEFAULT_TASK_PROMPT_TEMPLATE = """\
You are tasked with rebuilding the target program `{instance_id}` from scratch inside `{workdir}` \
using ONLY the bundled execute-only reference oracle (`{workdir}/executable`) and documentation \
(`README.md`, `COPYING`, etc.) present in this cleanroom container.

Core requirements (ProgramBench official evaluation contract):
1. Inspect `{workdir}` and probe `./executable` strictly as a black-box CLI (`./executable --help`, \
`./executable --version`, `--list-*`, test inputs, exit codes, stdout/stderr). NEVER attempt to read, inspect, \
disassemble, copy, or wrap `./executable`.
2. Do NOT access the Internet or external package registries (this is a strictly offline cleanroom benchmark; \
use only compilers, toolchains, and libraries pre-installed in the container).
3. Execution strategy & pacing:
   - Phase 1 (first ~10% of budget): Probe `./executable` thoroughly to map the FULL documented CLI surface \
(all flags, subcommands, formats, languages, codecs, and exit codes), choose the strongest fast-compiling \
pre-installed language/toolchain (e.g. C/C++/Go/Rust), scaffold a modular plugin/registry architecture, \
and ship an immediately working `./compile.sh` + core CLI skeleton early so the build is ALWAYS green.
   - Phase 2 (core ~75% of budget): Prioritize **high-breadth coverage** across the full documented feature \
surface (rather than polishing only 2–3 formats). Decompose independent subsystems (parsers, codecs, formats, \
subcommands, flag families, differential test harnesses) across multiple parallel tasks/teammates writing to \
separate files under the shared registry interface so up to 4 specialists make parallel progress without hotspots.
   - Phase 3 (final ~15% of budget): Expand differential tests comparing `./build/app` vs `./executable` \
across highest-frequency flags/formats/edge cases and verify `./compile.sh` compiles cleanly offline in `/tmp/verify-build`.
4. Runtime Termination & Resource Safety (CRITICAL):
   - Your rebuilt binary MUST terminate promptly on malformed, truncated, deeply nested, empty, or adversarial inputs.
   - Enforce explicit recursion depth limits, loop/iteration/memory guards in parsers/interpreters/decoders, \
and never block indefinitely on stdin/TTY when file arguments or closed stdin are provided.
   - Match the oracle's exact exit codes and stdout vs stderr separation (including unknown flags, missing files, \
and config/option-disabling flags).
5. REQUIRED DELIVERABLE — `{workdir}/compile.sh`: Official `programbench eval` extracts your workspace into a \
fresh cleanroom container, deletes `./executable`, blocks Internet access, runs `chmod +x ./compile.sh && ./compile.sh`, \
and then tests the freshly produced `{workdir}/executable`. Therefore you MUST create an executable `{workdir}/compile.sh` \
that compiles your implementation offline from source and places the resulting binary at `./executable` \
(without overwriting `{workdir}/executable` during development—keep `./compile.sh` working at every milestone \
and verify it in a temp copy like `/tmp/verify-build`).
{self_manage_section}\
"""

ITERATIVE_WAVE_PROMPT_TEMPLATE = """\
You are continuing the cleanroom rebuild of `{instance_id}` inside `{workdir}` (**Wave {wave}**, \
approximately **{remaining_minutes} minutes** remaining in the total time budget).

A working baseline from previous wave(s) already exists in `{workdir}`. Do NOT rewrite the project from scratch \
and do NOT break existing passing tests or `./compile.sh`.

Wave {wave} Iterative Coverage Expansion Protocol:
1. Audit current state: Inspect `ARCHITECTURE.md`, existing source modules, and existing differential tests \
to see what is already implemented and passing.
2. Discover the highest-impact coverage gaps: Systematically probe `./executable` (`--help`, `--list-*`, \
subcommands, input/output formats, language parsers, codecs, CLI flags, error/exit codes) to list the \
**largest unimplemented or partially implemented feature families** that remain.
3. Parallel subsystem expansion: Decompose the top 3–4 independent missing feature families (or edge-case/parity \
fixes) into separate parallel tasks writing to distinct files under the existing plugin/registry interface \
(or recruit specialist teammates via `team_recruit` + `board_claim`).
4. Runtime Termination & Stress Hardening: Add automated differential tests AND stress/fuzz cases (malformed inputs, \
deeply nested constructs, invalid flags, empty/closed stdin, large inputs) asserting that `./build/app` terminates \
quickly with matching exit codes and never hangs or crashes.
5. Mandatory Verification before finishing Wave {wave}:
   - Run the full expanded test suite + differential tests against `./executable` (all passing).
   - Verify `./compile.sh` in a clean temp copy (`/tmp/verify-build` without `./executable`) compiles offline \
and produces a working `./executable`.
{self_manage_section}\
"""

SELF_MANAGE_PROMPT_NOTE = """
Self-Managing Team Guidance (ACTIVE — max_concurrency=4):
- Planner: For a full-scale program rebuild, DO NOT collapse the entire project into a single monolithic task. \
Create a clean initial architecture/scaffold task followed by 2–4 parallel subsystem tasks (or let the lead \
architect establish the core scaffold + `compile.sh` + registry convention on the Shared Board and immediately \
recruit 2–3 parallel specialist teammates via `team_recruit`).
- Use the Mutable Shared Board (`board_claim`, `board_update_claim`, `board_withdraw_claim`, `board_post_note`, `board_query`) \
to claim target files before editing, publish shared architecture conventions (`kind="convention"`), and record \
verified test pass rates (`kind="test_result"`).
- Actively recruit bounded specialist teammates via `team_recruit` for independent subsystems (e.g. separate \
parsers, codecs, formats, CLI option handlers, or differential test suites), await their outputs via `team_await`, \
and call `team_retire` once a sub-problem is complete so active claims are cleanly withdrawn while verified notes remain.
"""


def instance_id_to_cleanroom_image(
    instance_id: str,
    tag: str = PROGRAMBENCH_IMAGE_TAG,
) -> str:
    """
    Map a ProgramBench instance ID (e.g. `ffmpeg__ffmpeg.360a402`) to its
    official DockerHub cleanroom image (`programbench/ffmpeg_1776_ffmpeg.360a402:task_cleanroom_v6`).
    """
    cleaned = instance_id.strip()
    if not cleaned or "/" in cleaned or " " in cleaned:
        raise ValueError(f"Invalid ProgramBench instance_id: {instance_id!r}")
    repo_slug = cleaned.replace("__", "_1776_").lower()
    return f"programbench/{repo_slug}:{tag}"


def parse_duration_seconds(raw: str | float | int) -> int:
    """
    Parse duration strings (`1`, `1.5`, `90m`, `6h`, `3600s`) into whole seconds.
    Bare numbers are interpreted as hours (matching Agensh's `HOURS` convention).
    """
    if isinstance(raw, (int, float)):
        secs = round(float(raw) * 3600)
        if secs < 60:
            raise ValueError(f"Duration must be >= 60s (got {raw!r})")
        return secs
    text = str(raw).strip()
    match = re.fullmatch(
        r"(\d+(?:\.\d+)?)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours)?",
        text,
        re.IGNORECASE,
    )
    if not match:
        raise ValueError(f"Invalid duration specification: {raw!r}")
    amount = float(match.group(1))
    unit = (match.group(2) or "h").lower()
    if unit.startswith("h"):
        secs = round(amount * 3600)
    elif unit.startswith("m"):
        secs = round(amount * 60)
    else:
        secs = round(amount)
    if secs < 60:
        raise ValueError(f"Duration must be >= 60s (got {raw!r})")
    return secs


def build_programbench_prompt(
    instance_id: str,
    workdir: str = PROGRAMBENCH_DEFAULT_WORKDIR,
    *,
    self_manage: bool = True,
    extra_instructions: str | None = None,
) -> str:
    base = DEFAULT_TASK_PROMPT_TEMPLATE.format(
        instance_id=instance_id,
        workdir=workdir,
        self_manage_section=SELF_MANAGE_PROMPT_NOTE if self_manage else "",
    ).strip()
    if extra_instructions and extra_instructions.strip():
        return base + "\n\nAdditional task instructions:\n" + extra_instructions.strip()
    return base


def build_programbench_wave_prompt(
    instance_id: str,
    workdir: str = PROGRAMBENCH_DEFAULT_WORKDIR,
    *,
    wave: int,
    remaining_seconds: int,
    self_manage: bool = True,
    extra_instructions: str | None = None,
) -> str:
    base = ITERATIVE_WAVE_PROMPT_TEMPLATE.format(
        instance_id=instance_id,
        workdir=workdir,
        wave=wave,
        remaining_minutes=max(1, round(remaining_seconds / 60)),
        self_manage_section=SELF_MANAGE_PROMPT_NOTE if self_manage else "",
    ).strip()
    if extra_instructions and extra_instructions.strip():
        return base + "\n\nAdditional task instructions:\n" + extra_instructions.strip()
    return base


def build_compile_verify_command(
    workdir: str = PROGRAMBENCH_DEFAULT_WORKDIR,
    verify_dir: str = "/tmp/pb-compile-check",
) -> str:
    """
    Verify inside a clean temp copy (without `./executable` or `.ateam` and with
    proxies unset) that `./compile.sh` compiles offline and produces an executable
    `./executable`.
    """
    q_work = shlex.quote(workdir)
    q_ver = shlex.quote(verify_dir)
    return (
        f"rm -rf {q_ver} && mkdir -p {q_ver} && "
        f"tar -cf - --exclude='./.ateam' --exclude='.ateam' "
        f"--exclude='./executable' --exclude='executable' -C {q_work} . "
        f"| tar -xf - -C {q_ver} && "
        f"cd {q_ver} && "
        f"unset HTTP_PROXY HTTPS_PROXY ALL_PROXY http_proxy https_proxy all_proxy && "
        f"test -f ./compile.sh && chmod +x ./compile.sh && "
        f"timeout -k 10 300 ./compile.sh >/tmp/pb-compile-check.log 2>&1 && "
        f"test -x ./executable && rm -rf {q_ver}"
    )


def build_programbench_ateam_command(
    *,
    prompt_file: str,
    cwd: str,
    trace_file: str,
    ateam_bin: str = f"{CONTAINER_RUNTIME_DIR}/bin/ateam",
    planner: str = "codex",
    worker: str = "codex",
    reviewer: str | None = "codex",
    planner_model: str | None = None,
    worker_model: str | None = None,
    disable_reviewer: bool = False,
    review_policy: str = "on_demand",
    fast_path: bool = True,
    direct_worker: bool = False,
    self_manage: bool = True,
    max_concurrency: int = 4,
    max_retries: int = 2,
    timeout_seconds: int = 3600,
    workspace: str = "shared",
    verbose: bool = False,
) -> list[str]:
    cmd = shlex.split(ateam_bin) + [
        "run",
        "--prompt-file",
        prompt_file,
        "--cwd",
        cwd,
        "--permission",
        "allow",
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
    if disable_reviewer or not reviewer:
        cmd.append("--no-reviewer")
    else:
        cmd.extend(["--reviewer", reviewer])
        if review_policy:
            cmd.extend(["--review-policy", review_policy])
    if fast_path:
        cmd.append("--fast-path")
    if direct_worker:
        cmd.append("--direct-worker")
    if self_manage:
        cmd.append("--self-manage")
    if planner_model:
        cmd.extend(["--planner-model", planner_model])
    if worker_model:
        cmd.extend(["--worker-model", worker_model])
    cmd.extend(["--max-concurrency", str(max_concurrency)])
    cmd.extend(["--max-retries", str(max_retries)])
    if verbose:
        cmd.append("--verbose")
    return cmd


def build_submission_tar_command(
    workdir: str = PROGRAMBENCH_DEFAULT_WORKDIR,
    output_tar: str = "/tmp/submission.tar.gz",
) -> str:
    """
    Package the produced codebase inside `workdir` into an official ProgramBench
    `submission.tar.gz` archive, excluding ATeam internal runtime metadata and
    the execute-only reference oracle `./executable`.
    """
    return (
        f"tar -czf {shlex.quote(output_tar)} "
        f"--exclude='./.ateam' --exclude='.ateam' "
        f"--exclude='./executable' --exclude='executable' "
        f"-C {shlex.quote(workdir)} ."
    )


def build_programbench_eval_command(
    output_dir: Path,
    *,
    programbench_repo: Path | None = None,
) -> list[str]:
    if programbench_repo is not None:
        return [
            "uv",
            "run",
            "--project",
            str(programbench_repo),
            "programbench",
            "eval",
            str(output_dir),
        ]
    return ["uvx", "programbench", "eval", str(output_dir)]


def _run_docker(
    args: Sequence[str],
    *,
    check: bool = True,
    capture: bool = True,
    input_bytes: bytes | None = None,
    timeout: float | None = None,
) -> subprocess.CompletedProcess[bytes]:
    return subprocess.run(
        ["docker", *args],
        check=check,
        capture_output=capture,
        input=input_bytes,
        timeout=timeout,
    )


def _detect_container_workdir(image: str) -> str:
    proc = _run_docker(
        ["image", "inspect", "--format", "{{.Config.WorkingDir}}", image],
        check=False,
    )
    if proc.returncode == 0:
        detected = proc.stdout.decode("utf-8", errors="replace").strip()
        if detected and detected.startswith("/"):
            return detected
    return PROGRAMBENCH_DEFAULT_WORKDIR


def _docker_cp_to_container(container: str, src: Path, dst_path: str) -> None:
    _run_docker(["cp", str(src), f"{container}:{dst_path}"])


def _docker_cp_from_container(container: str, src_path: str, dst: Path) -> bool:
    proc = _run_docker(["cp", f"{container}:{src_path}", str(dst)], check=False)
    return proc.returncode == 0


def run_programbench_task(
    *,
    instance_id: str,
    output_dir: Path,
    timeout_seconds: int = 3600,
    planner: str = "codex",
    worker: str = "codex",
    reviewer: str | None = "codex",
    planner_model: str | None = None,
    worker_model: str | None = None,
    disable_reviewer: bool = False,
    review_policy: str = "on_demand",
    fast_path: bool = True,
    direct_worker: bool = False,
    self_manage: bool = True,
    max_concurrency: int = 4,
    max_retries: int = 2,
    max_waves: int = 4,
    min_wave_seconds: int = 420,
    workspace: str = "shared",
    pull_image: bool = True,
    keep_container: bool = False,
    codex_home: Path | None = None,
    extra_instructions: str | None = None,
    verbose: bool = False,
    dry_run: bool = False,
) -> dict[str, Any]:
    """
    Execute one ProgramBench cleanroom task with ATeam-TUI and write
    `<output_dir>/<instance_id>/submission.tar.gz` plus trajectory/summary logs.
    """
    image = instance_id_to_cleanroom_image(instance_id)
    task_out_dir = (output_dir / instance_id).resolve()
    task_out_dir.mkdir(parents=True, exist_ok=True)
    submission_path = task_out_dir / "submission.tar.gz"
    trace_path = task_out_dir / "ateam-trajectory.jsonl"
    summary_path = task_out_dir / "ateam-summary.json"
    stderr_path = task_out_dir / "ateam-stderr.log"

    effective_timeout = max(60, timeout_seconds - 60)
    uses_codex = any(
        r in (None, "codex")
        for r in (planner, worker, None if disable_reviewer else reviewer)
    )

    if dry_run:
        workdir = PROGRAMBENCH_DEFAULT_WORKDIR
        ateam_argv = build_programbench_ateam_command(
            prompt_file="/tmp/ateam-pb-prompt.txt",
            cwd=workdir,
            trace_file="/tmp/ateam-pb-trace.jsonl",
            planner=planner,
            worker=worker,
            reviewer=reviewer,
            planner_model=planner_model,
            worker_model=worker_model,
            disable_reviewer=disable_reviewer,
            review_policy=review_policy,
            fast_path=fast_path,
            direct_worker=direct_worker,
            self_manage=self_manage,
            max_concurrency=max_concurrency,
            max_retries=max_retries,
            timeout_seconds=effective_timeout,
            workspace=workspace,
            verbose=verbose,
        )
        env_setup = build_container_env_setup(
            env=os.environ,
            env_vars=DEFAULT_PASSTHROUGH_ENV_VARS,
            allow_package_proxy=False,
            runtime_dir=CONTAINER_RUNTIME_DIR,
            ateam_home=CONTAINER_ATEAM_HOME,
            codex_home=CONTAINER_CODEX_HOME if uses_codex else None,
            codex_agent_mode="agent-full-access" if uses_codex else None,
        )
        tar_cmd = build_submission_tar_command(workdir, "/tmp/submission.tar.gz")
        return {
            "dry_run": True,
            "instance_id": instance_id,
            "image": image,
            "workdir": workdir,
            "timeout_seconds": timeout_seconds,
            "effective_ateam_timeout": effective_timeout,
            "self_manage": self_manage,
            "max_concurrency": max_concurrency,
            "max_waves": max(1, int(max_waves)),
            "workspace": workspace,
            "submission_path": str(submission_path),
            "ateam_command": ateam_argv,
            "container_env_setup": env_setup,
            "submission_tar_cmd": tar_cmd,
        }

    started = time.monotonic()
    bundle_path = ensure_runtime_bundle(include_codex_acp=uses_codex)

    if pull_image:
        inspect_res = _run_docker(["image", "inspect", image], check=False)
        if inspect_res.returncode != 0:
            _run_docker(["pull", image], check=True, capture=False)

    workdir = _detect_container_workdir(image)
    prompt_text = build_programbench_prompt(
        instance_id,
        workdir,
        self_manage=self_manage,
        extra_instructions=extra_instructions,
    )
    tar_cmd = build_submission_tar_command(workdir, "/tmp/submission.tar.gz")

    container_name = f"ateam-pb-{re.sub(r'[^a-zA-Z0-9_.-]', '-', instance_id)}-{int(time.time())}"
    _run_docker(
        [
            "run",
            "-d",
            "--name",
            container_name,
            "--workdir",
            workdir,
            image,
            "sleep",
            "infinity",
        ]
    )

    try:
        # 1. Create runtime dirs and inject ATeam runtime bundle
        _run_docker(
            [
                "exec",
                container_name,
                "mkdir",
                "-p",
                CONTAINER_RUNTIME_DIR,
                CONTAINER_ATEAM_HOME,
                CONTAINER_CODEX_HOME,
            ]
        )
        with bundle_path.open("rb") as fp:
            _run_docker(
                ["cp", "-", f"{container_name}:{CONTAINER_RUNTIME_DIR}"],
                input_bytes=fp.read(),
            )
        _run_docker(["exec", container_name, "chmod", "-R", "a+rX", CONTAINER_RUNTIME_DIR])

        # 2. Inject sanitized Codex config (web_search disabled, no Guardian Review)
        injected_codex_home = False
        if uses_codex:
            codex_tar = build_sanitized_codex_home_tar(
                source_codex_home=codex_home,
                disable_web_search=True,
            )
            if codex_tar is not None:
                _run_docker(
                    ["cp", "-", f"{container_name}:{CONTAINER_CODEX_HOME}"],
                    input_bytes=codex_tar,
                )
                _run_docker(["exec", container_name, "chmod", "700", CONTAINER_CODEX_HOME])
                injected_codex_home = True

        # 3. Sinkhole search engines inside container
        sinkhole_cmd = build_hosts_sinkhole_command(SEARCH_ENGINE_SINKHOLE_HOSTS)
        if sinkhole_cmd:
            _run_docker(["exec", container_name, "sh", "-c", sinkhole_cmd], check=False)

        # 4. Detect non-root `agent` user (standard in ProgramBench cleanroom images)
        #    so the agent retains execute-only isolation on `/workspace/executable`.
        has_agent_user = (
            _run_docker(["exec", container_name, "id", "-u", "agent"], check=False).returncode
            == 0
        )
        if has_agent_user:
            _run_docker(
                [
                    "exec",
                    container_name,
                    "chown",
                    "-R",
                    "agent:agent",
                    CONTAINER_ATEAM_HOME,
                    CONTAINER_CODEX_HOME,
                ],
                check=False,
            )

        # 5. Execute ATeam in 1..max_waves iterative coverage waves inside the cleanroom
        #    container (as `agent` when present), saving a green submission checkpoint
        #    whenever offline `./compile.sh` verification succeeds.
        env_setup = build_container_env_setup(
            env=os.environ,
            env_vars=DEFAULT_PASSTHROUGH_ENV_VARS,
            allow_package_proxy=False,
            runtime_dir=CONTAINER_RUNTIME_DIR,
            ateam_home=CONTAINER_ATEAM_HOME,
            codex_home=CONTAINER_CODEX_HOME if injected_codex_home else None,
            codex_agent_mode="agent-full-access" if uses_codex else None,
        )
        green_checkpoint_tar = "/tmp/last-green-submission.tar.gz"
        has_green_checkpoint = False
        compile_verify_cmd = build_compile_verify_command(workdir)
        deadline = started + effective_timeout
        total_waves = max(1, int(max_waves))
        wave_records: list[dict[str, Any]] = []
        exec_rc = 0
        last_summary_obj: dict[str, Any] | None = None
        stderr_chunks: list[bytes] = []
        merged_trace_lines: list[str] = []

        for wave in range(1, total_waves + 1):
            remaining = int(deadline - time.monotonic())
            if wave > 1 and remaining < min_wave_seconds:
                break
            wave_timeout = max(60, remaining)
            wave_prompt_text = (
                prompt_text
                if wave == 1
                else build_programbench_wave_prompt(
                    instance_id,
                    workdir,
                    wave=wave,
                    remaining_seconds=wave_timeout,
                    self_manage=self_manage,
                    extra_instructions=extra_instructions,
                )
            )
            container_prompt_path = f"/tmp/ateam-pb-prompt-w{wave}.txt"
            container_trace_path = f"/tmp/ateam-pb-trace-w{wave}.jsonl"
            container_summary_path = f"/tmp/ateam-pb-summary-w{wave}.json"

            with tempfile.NamedTemporaryFile("w", encoding="utf-8", delete=False) as tmp_prompt:
                tmp_prompt.write(wave_prompt_text)
                tmp_prompt_path = Path(tmp_prompt.name)
            try:
                _docker_cp_to_container(container_name, tmp_prompt_path, container_prompt_path)
                _run_docker(
                    ["exec", container_name, "chmod", "644", container_prompt_path],
                    check=False,
                )
            finally:
                tmp_prompt_path.unlink(missing_ok=True)

            ateam_argv_live = build_programbench_ateam_command(
                prompt_file=container_prompt_path,
                cwd=workdir,
                trace_file=container_trace_path,
                planner=planner,
                worker=worker,
                reviewer=reviewer,
                planner_model=planner_model,
                worker_model=worker_model,
                disable_reviewer=disable_reviewer,
                review_policy=review_policy,
                fast_path=fast_path,
                direct_worker=direct_worker,
                self_manage=self_manage,
                max_concurrency=max_concurrency,
                max_retries=max_retries,
                timeout_seconds=wave_timeout,
                workspace=workspace,
                verbose=verbose,
            )
            live_cmd = " ".join(shlex.quote(p) for p in ateam_argv_live)
            live_bounded = wrap_command_with_hard_timeout(live_cmd, wave_timeout + 30)
            shell_script = "; ".join(env_setup) + f"; {live_bounded} > {container_summary_path}"
            host_timeout = wave_timeout + 120
            exec_args = ["exec"]
            if has_agent_user:
                exec_args.extend(["-u", "agent"])
            exec_args.extend([container_name, "bash", "-lc", shell_script])

            wave_started = time.monotonic()
            print(
                f"  [{instance_id}] wave {wave}/{total_waves}: starting (budget={wave_timeout}s)...",
                file=sys.stderr,
                flush=True,
            )
            try:
                exec_proc = _run_docker(
                    exec_args,
                    check=False,
                    timeout=host_timeout,
                )
                exec_rc = exec_proc.returncode
                if exec_proc.stderr:
                    stderr_chunks.append(f"\n=== WAVE {wave} ===\n".encode("utf-8") + exec_proc.stderr)
            except subprocess.TimeoutExpired as exc:
                exec_rc = 124
                err_bytes = exc.stderr if isinstance(exc.stderr, bytes) else (exc.stderr or "").encode("utf-8", "replace")
                stderr_chunks.append(
                    f"\n=== WAVE {wave} ===\n".encode("utf-8")
                    + err_bytes
                    + f"\n[programbench-runner] Wave {wave} hard timeout after {host_timeout}s\n".encode("utf-8")
                )

            # Clean lingering runtime processes between waves
            _run_docker(
                ["exec", container_name, "sh", "-c", build_container_cleanup_command()],
                check=False,
            )

            wave_trace_local = task_out_dir / f"ateam-trajectory-w{wave}.jsonl"
            wave_summary_local = task_out_dir / f"ateam-summary-w{wave}.json"
            _docker_cp_from_container(container_name, container_trace_path, wave_trace_local)
            _docker_cp_from_container(container_name, container_summary_path, wave_summary_local)
            if wave_trace_local.exists():
                merged_trace_lines.extend(
                    wave_trace_local.read_text(encoding="utf-8", errors="replace").splitlines()
                )
            wave_summary_obj = (
                parse_ateam_summary(wave_summary_local.read_text(encoding="utf-8", errors="replace"))
                if wave_summary_local.exists()
                else None
            )
            if wave_summary_obj is not None:
                last_summary_obj = wave_summary_obj
                summary_path.write_text(
                    wave_summary_local.read_text(encoding="utf-8", errors="replace"),
                    encoding="utf-8",
                )

            # Verify offline `./compile.sh` after wave and snapshot green checkpoint
            verify_args = ["exec"]
            if has_agent_user:
                verify_args.extend(["-u", "agent"])
            verify_args.extend([container_name, "bash", "-lc", compile_verify_cmd])
            compile_ok = _run_docker(verify_args, check=False, timeout=330).returncode == 0
            if compile_ok:
                ckpt_tar_cmd = build_submission_tar_command(workdir, green_checkpoint_tar)
                if _run_docker(["exec", container_name, "sh", "-c", ckpt_tar_cmd], check=False).returncode == 0:
                    has_green_checkpoint = True

            wave_elapsed = round(time.monotonic() - wave_started, 1)
            wave_status = (wave_summary_obj or {}).get(
                "status", "completed" if exec_rc == 0 else "failed"
            )
            wave_records.append(
                {
                    "wave": wave,
                    "exit_code": exec_rc,
                    "status": wave_status,
                    "elapsed_seconds": wave_elapsed,
                    "compile_ok": compile_ok,
                }
            )
            print(
                f"  [{instance_id}] wave {wave}/{total_waves}: done status={wave_status} "
                f"compile_ok={compile_ok} elapsed={wave_elapsed}s",
                file=sys.stderr,
                flush=True,
            )
            if exec_rc == 124 or wave_status == "timeout":
                break

        if stderr_chunks:
            stderr_path.write_bytes(b"".join(stderr_chunks))
        if merged_trace_lines:
            trace_path.write_text("\n".join(merged_trace_lines) + "\n", encoding="utf-8")

        # Remove credentials & lingering runtime processes before packaging
        _run_docker(
            ["exec", container_name, "sh", "-c", build_container_cleanup_command()],
            check=False,
        )
        _run_docker(["exec", container_name, "rm", "-rf", CONTAINER_CODEX_HOME], check=False)

        used_green_checkpoint = False
        final_compile_ok = bool(wave_records and wave_records[-1].get("compile_ok"))
        if not final_compile_ok and has_green_checkpoint:
            extracted = _docker_cp_from_container(
                container_name, green_checkpoint_tar, submission_path
            )
            used_green_checkpoint = extracted and submission_path.exists()
        if not used_green_checkpoint:
            _run_docker(["exec", container_name, "sh", "-c", tar_cmd], check=True)
            extracted = _docker_cp_from_container(
                container_name, "/tmp/submission.tar.gz", submission_path
            )
            if not extracted or not submission_path.exists():
                raise RuntimeError(f"Failed to extract submission.tar.gz for {instance_id}")

        elapsed_sec = round(time.monotonic() - started, 1)
        return {
            "instance_id": instance_id,
            "image": image,
            "workdir": workdir,
            "exit_code": exec_rc,
            "status": (last_summary_obj or {}).get(
                "status", "completed" if exec_rc == 0 else "failed"
            ),
            "waves_run": len(wave_records),
            "waves": wave_records,
            "used_green_checkpoint": used_green_checkpoint,
            "elapsed_seconds": elapsed_sec,
            "submission_path": str(submission_path),
            "submission_bytes": submission_path.stat().st_size,
            "trace_path": str(trace_path) if trace_path.exists() else None,
            "summary_path": str(summary_path) if summary_path.exists() else None,
        }
    finally:
        if not keep_container:
            _run_docker(["rm", "-f", container_name], check=False)


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Run ATeam-TUI on official ProgramBench cleanroom Docker containers."
    )
    parser.add_argument(
        "--list-tasks",
        action="store_true",
        help="List all 20 official ProgramBench task IDs and exit.",
    )
    parser.add_argument(
        "--task",
        action="append",
        dest="tasks",
        default=[],
        help="ProgramBench instance ID (repeatable; or 'paper5' for the 5 paper tasks).",
    )
    parser.add_argument(
        "--hours",
        default="1",
        help="Per-task time budget (e.g. '1', '6', '90m', '3600s'; default: 1h).",
    )
    parser.add_argument(
        "--output-dir",
        default="./pb-ateam-run",
        help="Output directory where <instance_id>/submission.tar.gz files are written.",
    )
    parser.add_argument("--planner", default="codex")
    parser.add_argument("--worker", default="codex")
    parser.add_argument("--reviewer", default="codex")
    parser.add_argument("--planner-model", default=None)
    parser.add_argument("--worker-model", default=None)
    parser.add_argument("--no-reviewer", action="store_true")
    parser.add_argument("--review-policy", default="on_demand")
    parser.add_argument("--no-fast-path", action="store_true")
    parser.add_argument("--direct-worker", action="store_true")
    parser.add_argument(
        "--no-self-manage",
        action="store_true",
        help="Disable P1 self-managing team mode (use standard Planner + DAG).",
    )
    parser.add_argument("--max-concurrency", type=int, default=4)
    parser.add_argument("--max-retries", type=int, default=2)
    parser.add_argument(
        "--max-waves",
        type=int,
        default=4,
        help="Max iterative coverage-expansion waves within the time budget (default: 4).",
    )
    parser.add_argument(
        "--min-wave-seconds",
        type=int,
        default=420,
        help="Minimum remaining seconds required to launch another iterative wave (default: 420).",
    )
    parser.add_argument("--workspace", default="shared", choices=("shared", "isolated"))
    parser.add_argument("--no-pull", action="store_true")
    parser.add_argument("--keep-container", action="store_true")
    parser.add_argument("--resume", action="store_true", help="Skip tasks with an existing non-empty submission.tar.gz.")
    parser.add_argument("--codex-home", default=None)
    parser.add_argument("--extra-instructions", default=None)
    parser.add_argument(
        "--eval",
        action="store_true",
        help="Run official `programbench eval <output_dir>` after inference finishes.",
    )
    parser.add_argument(
        "--docker-cpus",
        type=int,
        default=8,
        help="CPU cores passed to `programbench eval --docker-cpus` (default: 8).",
    )
    parser.add_argument(
        "--programbench-repo",
        default=os.environ.get("PROGRAMBENCH_REPO"),
        help="Optional local clone of facebookresearch/ProgramBench (uses uvx if omitted).",
    )
    parser.add_argument("--verbose", action="store_true")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args(argv)

    if args.list_tasks:
        print("Paper 5 core tasks:")
        for t in PROGRAMBENCH_PAPER_5_TASKS:
            print(f"  - {t}  ({instance_id_to_cleanroom_image(t)})")
        print("\nAll 20 ProgramBench tasks:")
        for t in PROGRAMBENCH_ALL_TASKS:
            print(f"  - {t}")
        return 0

    selected_tasks: list[str] = []
    for raw in args.tasks:
        if raw.strip().lower() == "paper5":
            selected_tasks.extend(PROGRAMBENCH_PAPER_5_TASKS)
        else:
            selected_tasks.append(raw.strip())
    if not selected_tasks:
        selected_tasks = [PROGRAMBENCH_PAPER_5_TASKS[2]]  # ctags default for quick smoke

    timeout_seconds = parse_duration_seconds(args.hours)
    output_dir = Path(args.output_dir).resolve()
    output_dir.mkdir(parents=True, exist_ok=True)
    run_summary_path = output_dir / "run-summary.json"

    eval_cmd = build_programbench_eval_command(
        output_dir,
        programbench_repo=Path(args.programbench_repo).expanduser()
        if args.programbench_repo
        else None,
    )

    def _flush_summary(rows: list[dict[str, Any]]) -> None:
        if args.dry_run:
            return
        run_summary_path.write_text(
            json.dumps(
                {
                    "output_dir": str(output_dir),
                    "hours": args.hours,
                    "timeout_seconds": timeout_seconds,
                    "tasks": rows,
                    "eval_command": eval_cmd,
                },
                indent=2,
                ensure_ascii=False,
            )
            + "\n",
            encoding="utf-8",
        )

    results: list[dict[str, Any]] = []
    total_tasks = len(selected_tasks)
    for idx, tid in enumerate(selected_tasks, start=1):
        existing_sub = output_dir / tid / "submission.tar.gz"
        existing_summary_path = output_dir / tid / "ateam-summary.json"
        can_skip = False
        if args.resume and not args.dry_run and existing_sub.exists() and existing_sub.stat().st_size > 0:
            can_skip = True
            if existing_summary_path.exists():
                prev_summary = parse_ateam_summary(
                    existing_summary_path.read_text(encoding="utf-8", errors="replace")
                )
                prev_metrics = (prev_summary or {}).get("metrics") or {}
                if (prev_summary or {}).get("status") == "failed" and int(prev_metrics.get("planTaskCount", 0)) == 0:
                    can_skip = False
        if can_skip:
            print(
                f"[{idx}/{total_tasks}] {tid}: skipped (--resume; existing submission.tar.gz = {existing_sub.stat().st_size}B)",
                file=sys.stderr,
                flush=True,
            )
            results.append(
                {
                    "instance_id": tid,
                    "skipped": True,
                    "submission_path": str(existing_sub),
                    "submission_bytes": existing_sub.stat().st_size,
                }
            )
            _flush_summary(results)
            continue

        if not args.dry_run:
            print(
                f"[{idx}/{total_tasks}] {tid}: starting ({args.hours} / {timeout_seconds}s, waves<={args.max_waves}, self_manage={not args.no_self_manage}, concurrency={args.max_concurrency})...",
                file=sys.stderr,
                flush=True,
            )
        try:
            res = run_programbench_task(
                instance_id=tid,
                output_dir=output_dir,
                timeout_seconds=timeout_seconds,
                planner=args.planner,
                worker=args.worker,
                reviewer=None if args.no_reviewer else args.reviewer,
                planner_model=args.planner_model,
                worker_model=args.worker_model,
                disable_reviewer=args.no_reviewer,
                review_policy=args.review_policy,
                fast_path=not args.no_fast_path,
                direct_worker=args.direct_worker,
                self_manage=not args.no_self_manage,
                max_concurrency=args.max_concurrency,
                max_retries=args.max_retries,
                max_waves=args.max_waves,
                min_wave_seconds=args.min_wave_seconds,
                workspace=args.workspace,
                pull_image=not args.no_pull,
                keep_container=args.keep_container,
                codex_home=Path(args.codex_home).expanduser() if args.codex_home else None,
                extra_instructions=args.extra_instructions,
                verbose=args.verbose,
                dry_run=args.dry_run,
            )
        except Exception as exc:
            if args.dry_run:
                raise
            print(f"[{idx}/{total_tasks}] {tid}: ERROR ({exc})", file=sys.stderr, flush=True)
            res = {
                "instance_id": tid,
                "status": "error",
                "error": str(exc),
            }
        results.append(res)
        _flush_summary(results)
        if not args.dry_run:
            print(
                f"[{idx}/{total_tasks}] {tid}: finished status={res.get('status')} "
                f"submission={res.get('submission_bytes', 0)}B elapsed={res.get('elapsed_seconds', 0)}s",
                file=sys.stderr,
                flush=True,
            )

    if args.eval and not args.dry_run:
        run_eval_cmd = list(eval_cmd)
        if run_eval_cmd and run_eval_cmd[0] == "uvx":
            if shutil.which("uvx") is None:
                uv_bin = shutil.which("uv") or str(Path.home() / ".local" / "bin" / "uv")
                run_eval_cmd = [uv_bin, "tool", "run", "--with", "socksio", *run_eval_cmd[1:]]
            else:
                run_eval_cmd = ["uvx", "--with", "socksio", *run_eval_cmd[1:]]
        if args.docker_cpus and "--docker-cpus" not in run_eval_cmd:
            run_eval_cmd.extend(["--docker-cpus", str(args.docker_cpus)])
        subprocess.run(run_eval_cmd, check=False)

    print(
        json.dumps(
            {
                "output_dir": str(output_dir),
                "tasks": results,
                "eval_command": eval_cmd,
            },
            indent=2,
            ensure_ascii=False,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
