#!/usr/bin/env python3
"""Unit tests for the ProgramBench cleanroom container adapter."""

from __future__ import annotations

import io
import json
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path

from benchmarks.program_bench.run_programbench import (
    PROGRAMBENCH_ALL_TASKS,
    PROGRAMBENCH_PAPER_5_TASKS,
    build_compile_verify_command,
    build_programbench_ateam_command,
    build_programbench_eval_command,
    build_programbench_prompt,
    build_programbench_wave_prompt,
    build_submission_tar_command,
    instance_id_to_cleanroom_image,
    main,
    parse_duration_seconds,
)


class TestProgramBenchAdapter(unittest.TestCase):
    def test_maps_instance_id_to_official_cleanroom_image(self) -> None:
        self.assertEqual(
            instance_id_to_cleanroom_image("ffmpeg__ffmpeg.360a402"),
            "programbench/ffmpeg_1776_ffmpeg.360a402:task_cleanroom_v6",
        )
        self.assertEqual(
            instance_id_to_cleanroom_image("universal-ctags__ctags.243595e"),
            "programbench/universal-ctags_1776_ctags.243595e:task_cleanroom_v6",
        )
        with self.assertRaises(ValueError):
            instance_id_to_cleanroom_image("bad/name")

    def test_parses_hours_and_duration_strings(self) -> None:
        self.assertEqual(parse_duration_seconds("1"), 3600)
        self.assertEqual(parse_duration_seconds("6h"), 21600)
        self.assertEqual(parse_duration_seconds("90m"), 5400)
        self.assertEqual(parse_duration_seconds("1800s"), 1800)
        with self.assertRaises(ValueError):
            parse_duration_seconds("30s")
        with self.assertRaises(ValueError):
            parse_duration_seconds("bogus")

    def test_builds_self_manage_command_and_prompt(self) -> None:
        cmd = build_programbench_ateam_command(
            prompt_file="/tmp/prompt.txt",
            cwd="/workspace",
            trace_file="/tmp/trace.jsonl",
            self_manage=True,
            max_concurrency=4,
            timeout_seconds=3540,
        )
        self.assertIn("--self-manage", cmd)
        self.assertIn("--fast-path", cmd)
        self.assertIn("--review-policy", cmd)
        self.assertIn("on_demand", cmd)
        self.assertIn("--workspace", cmd)
        self.assertIn("shared", cmd)

        prompt = build_programbench_prompt("jgm__pandoc.5caad90", self_manage=True)
        self.assertIn("board_claim", prompt)
        self.assertIn("team_recruit", prompt)
        self.assertIn("team_retire", prompt)
        self.assertIn("offline cleanroom", prompt)
        self.assertIn("compile.sh", prompt)

        prompt_no_sm = build_programbench_prompt("jgm__pandoc.5caad90", self_manage=False)
        self.assertNotIn("team_recruit", prompt_no_sm)

    def test_submission_tar_excludes_ateam_dir_and_eval_cmd(self) -> None:
        tar_cmd = build_submission_tar_command("/workspace", "/tmp/submission.tar.gz")
        self.assertIn("--exclude='./.ateam'", tar_cmd)
        self.assertIn("--exclude='./executable'", tar_cmd)
        self.assertIn("/tmp/submission.tar.gz", tar_cmd)

        eval_uvx = build_programbench_eval_command(Path("/tmp/pb-run"))
        self.assertEqual(eval_uvx, ["uvx", "programbench", "eval", "/tmp/pb-run"])

        eval_local = build_programbench_eval_command(
            Path("/tmp/pb-run"),
            programbench_repo=Path("/opt/ProgramBench"),
        )
        self.assertEqual(
            eval_local,
            ["uv", "run", "--project", "/opt/ProgramBench", "programbench", "eval", "/tmp/pb-run"],
        )

    def test_iterative_wave_prompt_and_compile_verify_command(self) -> None:
        wave_prompt = build_programbench_wave_prompt(
            "php__php-src.c891263",
            "/workspace",
            wave=2,
            remaining_seconds=2400,
            self_manage=True,
        )
        self.assertIn("Wave 2", wave_prompt)
        self.assertIn("40 minutes", wave_prompt)
        self.assertIn("compile.sh", wave_prompt)
        self.assertIn("team_recruit", wave_prompt)
        self.assertIn("Runtime Termination", wave_prompt)

        verify_cmd = build_compile_verify_command("/workspace", "/tmp/pb-check")
        self.assertIn("--exclude='./executable'", verify_cmd)
        self.assertIn("./compile.sh", verify_cmd)
        self.assertIn("unset HTTP_PROXY HTTPS_PROXY", verify_cmd)

    def test_cli_dry_run_enforces_strict_offline_no_proxy(self) -> None:
        self.assertEqual(len(PROGRAMBENCH_PAPER_5_TASKS), 5)
        self.assertEqual(len(PROGRAMBENCH_ALL_TASKS), 20)
        with tempfile.TemporaryDirectory() as tmpdir:
            buf = io.StringIO()
            with redirect_stdout(buf):
                rc = main(
                    [
                        "--task",
                        "universal-ctags__ctags.243595e",
                        "--hours",
                        "1h",
                        "--max-concurrency",
                        "4",
                        "--output-dir",
                        tmpdir,
                        "--dry-run",
                    ]
                )
            self.assertEqual(rc, 0)
            payload = json.loads(buf.getvalue())
            task_plan = payload["tasks"][0]
            self.assertTrue(task_plan["dry_run"])
            self.assertEqual(
                task_plan["image"],
                "programbench/universal-ctags_1776_ctags.243595e:task_cleanroom_v6",
            )
            self.assertTrue(task_plan["self_manage"])
            env_lines = "\n".join(task_plan["container_env_setup"])
            self.assertIn("unset HTTP_PROXY HTTPS_PROXY", env_lines)
            self.assertIn("export INITIAL_AGENT_MODE=agent-full-access", env_lines)
            self.assertNotIn("export HTTP_PROXY=", env_lines)


if __name__ == "__main__":
    unittest.main()
