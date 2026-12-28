#!/usr/bin/env python3
"""Unit tests for Terminal-Bench adapter network isolation and proxy helpers."""

from __future__ import annotations

import io
import json
import os
import stat
import subprocess
import tarfile
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from benchmarks.terminal_bench.ateam_agent import (
    ATeamTerminalBenchAgent,
    SEARCH_ENGINE_SINKHOLE_HOSTS,
    build_ateam_run_command,
    build_container_cleanup_command,
    build_container_env_setup,
    build_hosts_sinkhole_command,
    build_sanitized_codex_home_tar,
    build_time_budget_prompt,
    detect_tb_task_timeout_seconds,
    main,
    resolve_container_proxy_url,
    wrap_command_with_hard_timeout,
)


class TestResolveContainerProxyUrl(unittest.TestCase):
    def test_rewrites_ipv4_loopback_to_docker_bridge(self) -> None:
        self.assertEqual(
            resolve_container_proxy_url("http://127.0.0.1:7897"),
            "http://172.17.0.1:7897",
        )

    def test_rewrites_localhost_to_docker_bridge(self) -> None:
        self.assertEqual(
            resolve_container_proxy_url("http://localhost:7897"),
            "http://172.17.0.1:7897",
        )

    def test_rewrites_ipv6_loopback_to_docker_bridge(self) -> None:
        self.assertEqual(
            resolve_container_proxy_url("http://[::1]:7897"),
            "http://172.17.0.1:7897",
        )
        self.assertEqual(
            resolve_container_proxy_url("http://[::1]:7897", bridge_host="fd00::1"),
            "http://[fd00::1]:7897",
        )

    def test_preserves_scheme_userinfo_and_path(self) -> None:
        self.assertEqual(
            resolve_container_proxy_url(
                "https://alice:secret@127.0.0.1:8443/proxy",
                bridge_host="host.docker.internal",
            ),
            "https://alice:secret@host.docker.internal:8443/proxy",
        )

    def test_explicit_override_wins(self) -> None:
        self.assertEqual(
            resolve_container_proxy_url(
                "http://127.0.0.1:7897",
                explicit_proxy="http://10.0.0.5:3128",
            ),
            "http://10.0.0.5:3128",
        )
        self.assertEqual(
            resolve_container_proxy_url(
                None,
                explicit_proxy="http://172.17.0.1:7897",
            ),
            "http://172.17.0.1:7897",
        )

    def test_explicit_auto_rewrites_host_proxy(self) -> None:
        self.assertEqual(
            resolve_container_proxy_url(
                "http://127.0.0.1:7897",
                explicit_proxy="auto",
                bridge_host="host.docker.internal",
            ),
            "http://host.docker.internal:7897",
        )

    def test_non_loopback_proxy_is_unchanged(self) -> None:
        self.assertEqual(
            resolve_container_proxy_url("http://proxy.corp.internal:8080"),
            "http://proxy.corp.internal:8080",
        )

    def test_none_and_empty_handling(self) -> None:
        self.assertIsNone(resolve_container_proxy_url(None))
        self.assertIsNone(resolve_container_proxy_url(""))
        self.assertIsNone(resolve_container_proxy_url("   "))
        self.assertIsNone(resolve_container_proxy_url(None, explicit_proxy="auto"))
        self.assertIsNone(resolve_container_proxy_url(None, explicit_proxy="   "))


class TestBuildContainerEnvSetup(unittest.TestCase):
    def test_default_unsets_proxy_and_blocks_host_proxy_leakage(self) -> None:
        lines = build_container_env_setup(
            env={
                "HTTP_PROXY": "http://127.0.0.1:7897",
                "HTTPS_PROXY": "http://172.17.0.1:7897",
                "OPENAI_API_KEY": "sk-test-123",
            },
            allow_package_proxy=False,
        )
        joined = "\n".join(lines)
        self.assertIn(
            "unset HTTP_PROXY HTTPS_PROXY ALL_PROXY http_proxy https_proxy all_proxy",
            lines[0],
        )
        self.assertNotIn("export HTTP_PROXY=", joined)
        self.assertNotIn("export HTTPS_PROXY=", joined)
        self.assertNotIn("export http_proxy=", joined)
        self.assertNotIn("export https_proxy=", joined)
        self.assertIn("export OPENAI_API_KEY=sk-test-123", lines)

    def test_allow_package_proxy_exports_rewritten_proxy_and_no_proxy(self) -> None:
        lines = build_container_env_setup(
            env={
                "HTTP_PROXY": "http://127.0.0.1:7897",
                "HTTPS_PROXY": "http://localhost:7897",
                "OPENAI_BASE_URL": "http://127.0.0.1:8080/v1",
                "ANTHROPIC_BASE_URL": "https://llm-gateway.internal:8443/v1",
                "OPENAI_API_KEY": "sk-test-key",
            },
            allow_package_proxy=True,
            package_proxy="auto",
        )
        self.assertIn("export HTTP_PROXY=http://172.17.0.1:7897", lines)
        self.assertIn("export http_proxy=http://172.17.0.1:7897", lines)
        self.assertIn("export HTTPS_PROXY=http://172.17.0.1:7897", lines)
        self.assertIn("export https_proxy=http://172.17.0.1:7897", lines)
        self.assertIn(
            "export NO_PROXY=localhost,127.0.0.1,::1,.local,llm-gateway.internal",
            lines,
        )
        self.assertIn(
            "export no_proxy=localhost,127.0.0.1,::1,.local,llm-gateway.internal",
            lines,
        )
        # Localhost API endpoint remains forwarded intact while bypassed by NO_PROXY.
        self.assertIn("export OPENAI_BASE_URL=http://127.0.0.1:8080/v1", lines)
        self.assertIn("export OPENAI_API_KEY=sk-test-key", lines)

    def test_allow_package_proxy_prefers_host_container_proxy_in_auto_mode(self) -> None:
        lines = build_container_env_setup(
            env={
                "HOST_CONTAINER_PROXY": "http://host.docker.internal:7897",
                "HTTP_PROXY": "http://127.0.0.1:9999",
            },
            allow_package_proxy=True,
            package_proxy="auto",
        )
        self.assertIn("export HTTP_PROXY=http://host.docker.internal:7897", lines)
        self.assertIn("export HTTPS_PROXY=http://host.docker.internal:7897", lines)

    def test_pip_index_url_and_hf_endpoint_exported_independently(self) -> None:
        lines = build_container_env_setup(
            env={},
            allow_package_proxy=False,
            pip_index_url="https://pypi.tuna.tsinghua.edu.cn/simple",
            hf_endpoint="https://hf-mirror.com",
            codex_home="/opt/ateam-codex-home",
        )
        self.assertIn("export PIP_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple", lines)
        self.assertIn("export HF_ENDPOINT=https://hf-mirror.com", lines)
        self.assertIn('export CODEX_HOME="/opt/ateam-codex-home"', lines)
        self.assertNotIn("export HTTP_PROXY=", "\n".join(lines))


class TestBuildHostsSinkholeCommand(unittest.TestCase):
    def test_default_sinkhole_list_blocks_search_not_registries(self) -> None:
        for blocked in (
            "www.google.com",
            "google.com",
            "www.bing.com",
            "bing.com",
            "duckduckgo.com",
            "api.duckduckgo.com",
            "search.brave.com",
            "stackoverflow.com",
            "www.stackoverflow.com",
        ):
            self.assertIn(blocked, SEARCH_ENGINE_SINKHOLE_HOSTS)

        for allowed in (
            "pypi.org",
            "files.pythonhosted.org",
            "huggingface.co",
            "cdn-lfs.hf.co",
            "astral.sh",
            "github.com",
        ):
            self.assertNotIn(allowed, SEARCH_ENGINE_SINKHOLE_HOSTS)

    def test_sinkhole_command_is_idempotent_and_handles_missing_newline(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            hosts_path = Path(tmpdir) / "hosts"
            hosts_path.write_text("127.0.0.1 localhost", encoding="utf-8")

            cmd = build_hosts_sinkhole_command(
                ("www.google.com", "google.com", "www.google.com"),
                hosts_file=str(hosts_path),
            )
            self.assertTrue(cmd)

            proc1 = subprocess.run(["sh", "-c", cmd], capture_output=True, text=True)
            self.assertEqual(proc1.returncode, 0, proc1.stderr)
            first_contents = hosts_path.read_text(encoding="utf-8")
            self.assertEqual(
                first_contents.splitlines(),
                [
                    "127.0.0.1 localhost",
                    "127.0.0.1 www.google.com",
                    "127.0.0.1 google.com",
                ],
            )

            # Running a second time must be a complete no-op.
            proc2 = subprocess.run(["sh", "-c", cmd], capture_output=True, text=True)
            self.assertEqual(proc2.returncode, 0, proc2.stderr)
            self.assertEqual(hosts_path.read_text(encoding="utf-8"), first_contents)

    def test_sinkhole_command_non_fatal_when_file_read_only(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            hosts_path = Path(tmpdir) / "hosts"
            hosts_path.write_text("127.0.0.1 localhost\n", encoding="utf-8")
            hosts_path.chmod(stat.S_IRUSR | stat.S_IRGRP | stat.S_IROTH)
            try:
                cmd = build_hosts_sinkhole_command(
                    ("google.com",),
                    hosts_file=str(hosts_path),
                )
                proc = subprocess.run(["sh", "-c", cmd], capture_output=True, text=True)
                self.assertEqual(proc.returncode, 0, proc.stderr)
            finally:
                hosts_path.chmod(stat.S_IRUSR | stat.S_IWUSR)

    def test_empty_hosts_returns_empty_command(self) -> None:
        self.assertEqual(build_hosts_sinkhole_command(()), "")
        self.assertEqual(build_hosts_sinkhole_command(("invalid host; rm -rf /",)), "")


class TestBuildAteamRunCommand(unittest.TestCase):
    def test_fast_path_review_policy_and_direct_worker_flags(self) -> None:
        cmd = build_ateam_run_command(
            prompt_file="/tmp/prompt.txt",
            cwd="/app",
            trace_file="/tmp/trace.jsonl",
            planner="codex",
            worker="codex",
            reviewer="codex",
            review_policy="on_demand",
            fast_path=True,
            direct_worker=True,
            timeout_seconds=420,
        )
        self.assertIn("--fast-path", cmd)
        self.assertIn("--direct-worker", cmd)
        idx = cmd.index("--review-policy")
        self.assertEqual(cmd[idx + 1], "on_demand")
        self.assertNotIn("--no-reviewer", cmd)

    def test_disable_reviewer_omits_review_policy(self) -> None:
        cmd = build_ateam_run_command(
            prompt_file="/tmp/prompt.txt",
            cwd="/app",
            trace_file="/tmp/trace.jsonl",
            disable_reviewer=True,
            review_policy="on_demand",
            fast_path=True,
        )
        self.assertIn("--no-reviewer", cmd)
        self.assertNotIn("--review-policy", cmd)
        self.assertIn("--fast-path", cmd)


class TestResolveEffectiveTimeout(unittest.TestCase):
    def test_clamps_below_tb_task_timeout_with_buffer(self) -> None:
        agent = ATeamTerminalBenchAgent(timeout_seconds=600, timeout_buffer_seconds=30)
        session = SimpleNamespace(max_agent_timeout_sec=300)
        self.assertEqual(agent._resolve_effective_timeout(session), 270)

    def test_clamps_using_nested_task_config(self) -> None:
        agent = ATeamTerminalBenchAgent(timeout_seconds=600, timeout_buffer_seconds=45)
        session = SimpleNamespace(task_config=SimpleNamespace(max_agent_timeout_sec=200))
        self.assertEqual(agent._resolve_effective_timeout(session), 155)

    def test_respects_lower_agent_timeout_and_floor(self) -> None:
        agent_small = ATeamTerminalBenchAgent(timeout_seconds=180, timeout_buffer_seconds=30)
        self.assertEqual(
            agent_small._resolve_effective_timeout(SimpleNamespace(max_agent_timeout_sec=500)),
            180,
        )

        agent_floor = ATeamTerminalBenchAgent(timeout_seconds=600, timeout_buffer_seconds=30)
        self.assertEqual(
            agent_floor._resolve_effective_timeout(SimpleNamespace(timeout_sec=75)),
            60,
        )

    def test_falls_back_to_agent_timeout_when_session_has_none(self) -> None:
        agent = ATeamTerminalBenchAgent(timeout_seconds=480, timeout_buffer_seconds=30)
        self.assertEqual(agent._resolve_effective_timeout(SimpleNamespace()), 480)

    def test_detects_timeout_from_cached_task_yaml_via_logging_dir(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            task_dir = root / "cache" / "terminal-bench-core" / "0.1.1" / "sanitize-git-repo.hard"
            task_dir.mkdir(parents=True)
            (task_dir / "task.yaml").write_text(
                "instruction: sanitize\nmax_agent_timeout_sec: 360.0\nmax_test_timeout_sec: 60.0\n",
                encoding="utf-8",
            )
            log_dir = (
                root
                / "runs"
                / "sanitize-git-repo.hard"
                / "sanitize-git-repo.hard.1-of-1.full-80-v2"
                / "agent-logs"
            )
            log_dir.mkdir(parents=True)

            session = SimpleNamespace(container=SimpleNamespace(name="sanitize-git-repo-hard-1-of-1-full-80-v2"))
            detected = detect_tb_task_timeout_seconds(
                session,
                logging_dir=log_dir,
                dataset_cache_dirs=(root / "cache",),
            )
            self.assertEqual(detected, 360.0)

            agent = ATeamTerminalBenchAgent(
                timeout_seconds=900,
                timeout_buffer_seconds=30,
                dataset_cache_dir=str(root / "cache"),
            )
            self.assertEqual(agent._resolve_effective_timeout(session, logging_dir=log_dir), 330)

    def test_time_budget_prompt_and_hard_timeout_wrapper_and_cleanup(self) -> None:
        short_prompt = build_time_budget_prompt("fix the bug", effective_timeout=330)
        self.assertIn("Time Budget Notice", short_prompt)
        self.assertIn("~330s", short_prompt)

        long_prompt = build_time_budget_prompt("fix the bug", effective_timeout=600)
        self.assertEqual(long_prompt, "fix the bug")

        wrapped = wrap_command_with_hard_timeout("ateam run --timeout 330", 345)
        self.assertIn("timeout -k 10 345 ateam run --timeout 330", wrapped)

        cleanup_cmd = build_container_cleanup_command()
        self.assertIn("[/]opt/ateam-runtime", cleanup_cmd)
        self.assertNotIn("pkill -TERM -f /opt/ateam-runtime", cleanup_cmd)
        self.assertIn("dpkg --configure -a", cleanup_cmd)
        self.assertIn("apt-get", cleanup_cmd)


class TestAgentIntegrityAndCLI(unittest.TestCase):
    def test_sanitized_codex_home_keeps_web_search_disabled_by_default(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            codex_dir = Path(tmpdir)
            (codex_dir / "config.toml").write_text(
                'model = "gpt-5"\nweb_search = "live"\n[mcp_servers.foo]\ncommand = "bar"\n',
                encoding="utf-8",
            )
            tar_bytes = build_sanitized_codex_home_tar(source_codex_home=codex_dir)
            self.assertIsNotNone(tar_bytes)
            assert tar_bytes is not None
            with tarfile.open(fileobj=io.BytesIO(tar_bytes), mode="r") as tf:
                cfg = tf.extractfile("config.toml").read().decode("utf-8")  # type: ignore[union-attr]
            self.assertIn('web_search = "disabled"', cfg)
            self.assertNotIn('web_search = "live"', cfg)
            self.assertNotIn("[mcp_servers.foo]", cfg)

    def test_bootstrap_container_applies_sinkhole_when_enabled(self) -> None:
        executed: list[list[str]] = []

        class FakeContainer:
            def exec_run(self, cmd: list[str], **_kwargs: object) -> SimpleNamespace:
                executed.append(cmd)
                return SimpleNamespace(exit_code=0, output=b"")

            def put_archive(self, _path: str, _data: object) -> bool:
                return True

        session = SimpleNamespace(container=FakeContainer(), _user="")
        agent = ATeamTerminalBenchAgent(
            bootstrap_runtime=False,
            planner="claude",
            worker="claude",
            disable_reviewer=True,
            sinkhole_search_hosts=True,
        )
        agent._bootstrap_container(session)
        sinkhole_calls = [
            cmd for cmd in executed if len(cmd) >= 3 and cmd[:2] == ["sh", "-c"] and "/etc/hosts" in cmd[2]
        ]
        self.assertEqual(len(sinkhole_calls), 1)
        self.assertIn("www.google.com", sinkhole_calls[0][2])

        executed.clear()
        agent_no_sinkhole = ATeamTerminalBenchAgent(
            bootstrap_runtime=False,
            planner="claude",
            worker="claude",
            disable_reviewer=True,
            sinkhole_search_hosts=False,
        )
        agent_no_sinkhole._bootstrap_container(session)
        sinkhole_calls_off = [
            cmd for cmd in executed if len(cmd) >= 3 and cmd[:2] == ["sh", "-c"] and "/etc/hosts" in cmd[2]
        ]
        self.assertEqual(len(sinkhole_calls_off), 0)

    def test_perform_task_passes_proxy_and_mirrors_into_container_exec(self) -> None:
        executed: list[list[str]] = []

        class FakeContainer:
            def exec_run(self, cmd: list[str], **_kwargs: object) -> SimpleNamespace:
                executed.append(cmd)
                if cmd[:2] == ["bash", "-lc"]:
                    payload = json.dumps({"status": "completed", "exitCode": 0, "metrics": {}}).encode("utf-8")
                    return SimpleNamespace(exit_code=0, output=(payload, b""))
                return SimpleNamespace(exit_code=0, output=b"")

            def put_archive(self, _path: str, _data: object) -> bool:
                return True

        session = SimpleNamespace(container=FakeContainer(), _user="", max_agent_timeout_sec=300)
        agent = ATeamTerminalBenchAgent(
            bootstrap_runtime=False,
            planner="claude",
            worker="claude",
            disable_reviewer=True,
            allow_package_proxy=True,
            package_proxy="auto",
            pip_index_url="https://pypi.tuna.tsinghua.edu.cn/simple",
            hf_endpoint="https://hf-mirror.com",
            sinkhole_search_hosts=True,
        )
        with tempfile.TemporaryDirectory() as tmpdir:
            with mock.patch.dict(
                os.environ,
                {
                    "HTTP_PROXY": "http://127.0.0.1:7897",
                    "HTTPS_PROXY": "http://127.0.0.1:7897",
                    "OPENAI_BASE_URL": "http://127.0.0.1:8080/v1",
                },
                clear=True,
            ):
                result = agent.perform_task("create hello.txt", session, logging_dir=Path(tmpdir))
        self.assertEqual(str(result.failure_mode), "none")
        bash_calls = [cmd[2] for cmd in executed if len(cmd) >= 3 and cmd[:2] == ["bash", "-lc"]]
        self.assertEqual(len(bash_calls), 1)
        script = bash_calls[0]
        self.assertIn("export HTTP_PROXY=http://172.17.0.1:7897", script)
        self.assertIn("export HTTPS_PROXY=http://172.17.0.1:7897", script)
        self.assertIn("export NO_PROXY=localhost,127.0.0.1,::1,.local", script)
        self.assertIn("export PIP_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple", script)
        self.assertIn("export HF_ENDPOINT=https://hf-mirror.com", script)
        self.assertIn("--timeout 270", script)
        self.assertIn("timeout -k 10 285", script)
        cleanup_calls = [
            cmd[2] for cmd in executed if len(cmd) >= 3 and cmd[:2] == ["sh", "-c"] and "dpkg --configure -a" in cmd[2]
        ]
        self.assertEqual(len(cleanup_calls), 1)

    def test_cli_exposes_proxy_and_mirror_flags_in_dry_run(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            buf = io.StringIO()
            with mock.patch.dict(os.environ, {"HTTP_PROXY": "http://127.0.0.1:7897"}, clear=False):
                with redirect_stdout(buf):
                    rc = main(
                        [
                            "--instruction",
                            "say hello",
                            "--workdir",
                            tmpdir,
                            "--log-dir",
                            tmpdir,
                            "--allow-package-proxy",
                            "--package-proxy",
                            "http://172.17.0.1:7897",
                            "--pip-index-url",
                            "https://pypi.tuna.tsinghua.edu.cn/simple",
                            "--hf-endpoint",
                            "https://hf-mirror.com",
                            "--dry-run",
                        ]
                    )
            self.assertEqual(rc, 0)
            payload = json.loads(buf.getvalue())
            env_setup = payload["container_env_setup"]
            self.assertIn("export HTTP_PROXY=http://172.17.0.1:7897", env_setup)
            self.assertIn("export HTTPS_PROXY=http://172.17.0.1:7897", env_setup)
            self.assertIn(
                "export PIP_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple",
                env_setup,
            )
            self.assertIn("export HF_ENDPOINT=https://hf-mirror.com", env_setup)

    def test_sanitized_codex_config_disables_guardian_reviewer_and_exports_full_access_mode(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            codex_home = Path(tmpdir)
            (codex_home / "config.toml").write_text(
                'model = "deepseek-v4.1-flash"\n'
                'approval_policy = "on-request"\n'
                'approvals_reviewer = "guardian_subagent"\n'
                'sandbox_mode = "workspace-write"\n',
                encoding="utf-8",
            )
            raw_tar = build_sanitized_codex_home_tar(source_codex_home=codex_home, disable_web_search=True)
            self.assertIsNotNone(raw_tar)
            with tarfile.open(fileobj=io.BytesIO(raw_tar), mode="r") as tf:
                cfg = tf.extractfile("config.toml").read().decode("utf-8")  # type: ignore[union-attr]
            self.assertIn('sandbox_mode = "danger-full-access"', cfg)
            self.assertIn('approval_policy = "never"', cfg)
            self.assertIn('approvals_reviewer = "user"', cfg)
            self.assertNotIn("guardian_subagent", cfg)

        env_default = build_container_env_setup(env={})
        self.assertIn("export INITIAL_AGENT_MODE=agent-full-access", env_default)

        env_disabled = build_container_env_setup(env={}, codex_agent_mode=None)
        self.assertFalse(any("INITIAL_AGENT_MODE" in line for line in env_disabled))


if __name__ == "__main__":
    unittest.main()
