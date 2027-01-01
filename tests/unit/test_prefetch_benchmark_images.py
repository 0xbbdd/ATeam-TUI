import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import MagicMock


MODULE_PATH = (
    Path(__file__).resolve().parents[2]
    / "benchmarks"
    / "prefetch_benchmark_images.py"
)
SPEC = importlib.util.spec_from_file_location("prefetch_benchmark_images", MODULE_PATH)
assert SPEC and SPEC.loader
MOD = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MOD)


class TestPrefetchBenchmarkImages(unittest.TestCase):
    def test_rewrite_ghcr_image_replaces_registry_host(self):
        official = "ghcr.io/scaleapi/swe-bench_pro-v2:instance_NodeBB__NodeBB-abc"
        self.assertEqual(
            MOD.rewrite_image_for_mirror(official, "ghcr.nju.edu.cn"),
            "ghcr.nju.edu.cn/scaleapi/swe-bench_pro-v2:instance_NodeBB__NodeBB-abc",
        )

    def test_rewrite_dockerhub_image_prefixes_mirror(self):
        official = "mswebench/jqlang_m_jq:pr-2919"
        self.assertEqual(
            MOD.rewrite_image_for_mirror(official, "https://docker.1ms.run/"),
            "docker.1ms.run/mswebench/jqlang_m_jq:pr-2919",
        )

    def test_check_docker_no_proxy_for_ghcr_nju(self):
        ok, missing = MOD.check_docker_no_proxy(
            ["ghcr.nju.edu.cn"],
            http_proxy="http://127.0.0.1:7897",
            https_proxy="http://127.0.0.1:7897",
            no_proxy="localhost,127.0.0.1,.1ms.run",
        )
        self.assertFalse(ok)
        self.assertIn("ghcr.nju.edu.cn", missing)

        ok2, missing2 = MOD.check_docker_no_proxy(
            ["ghcr.nju.edu.cn"],
            http_proxy="http://127.0.0.1:7897",
            https_proxy="http://127.0.0.1:7897",
            no_proxy="localhost,127.0.0.1,.1ms.run,ghcr.nju.edu.cn",
        )
        self.assertTrue(ok2)
        self.assertEqual(missing2, [])

    def test_load_manifest_deduplicates_and_sorts_by_repo(self):
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "m.jsonl"
            rows = [
                {"id": "b-2", "repo": "z/repo", "official_image": "mswebench/z_m_repo:pr-2"},
                {"id": "a-1", "repo": "a/repo", "official_image": "mswebench/a_m_repo:pr-1"},
                {"id": "a-1-dup", "repo": "a/repo", "official_image": "mswebench/a_m_repo:pr-1"},
            ]
            p.write_text("\n".join(json.dumps(r) for r in rows) + "\n", encoding="utf-8")
            loaded = MOD.load_manifest(p)
            self.assertEqual([r["id"] for r in loaded], ["a-1", "b-2"])

    def test_pull_and_retag_ghcr_flow(self):
        calls = []

        def fake_run(cmd, **kwargs):
            calls.append(cmd)
            res = MagicMock()
            res.returncode = 1 if cmd[:3] == ["docker", "image", "inspect"] else 0
            res.stdout = ""
            res.stderr = ""
            return res

        official = "ghcr.io/scaleapi/swe-bench_pro-v2:instance_NodeBB__NodeBB-abc"
        out = MOD.pull_and_retag_image(official, ["ghcr.nju.edu.cn"], runner=fake_run)
        self.assertEqual(out["status"], "pulled")
        self.assertEqual(
            calls,
            [
                ["docker", "image", "inspect", official],
                ["docker", "pull", "ghcr.nju.edu.cn/scaleapi/swe-bench_pro-v2:instance_NodeBB__NodeBB-abc"],
                ["docker", "tag", "ghcr.nju.edu.cn/scaleapi/swe-bench_pro-v2:instance_NodeBB__NodeBB-abc", official],
                ["docker", "rmi", "ghcr.nju.edu.cn/scaleapi/swe-bench_pro-v2:instance_NodeBB__NodeBB-abc"],
            ],
        )


if __name__ == "__main__":
    unittest.main()
