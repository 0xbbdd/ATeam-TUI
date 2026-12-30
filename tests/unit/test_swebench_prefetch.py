import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import MagicMock


MODULE_PATH = (
    Path(__file__).resolve().parents[2]
    / "benchmarks"
    / "swe_bench"
    / "prefetch_verified_images.py"
)
SPEC = importlib.util.spec_from_file_location("prefetch_verified_images", MODULE_PATH)
assert SPEC and SPEC.loader
MOD = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MOD)


class TestSweBenchPrefetch(unittest.TestCase):
    def test_official_image_name_matches_swebench_v5_convention(self):
        self.assertEqual(
            MOD.official_image_name("astropy__astropy-12907"),
            "swebench/sweb.eval.x86_64.astropy_1776_astropy-12907:latest",
        )
        self.assertEqual(
            MOD.official_image_name("Django__Django-10097"),
            "swebench/sweb.eval.x86_64.django_1776_django-10097:latest",
        )

    def test_mirror_image_name_strips_scheme(self):
        ref = "swebench/sweb.eval.x86_64.astropy_1776_astropy-12907:latest"
        self.assertEqual(
            MOD.mirror_image_name(ref, "https://docker.1ms.run/"),
            f"docker.1ms.run/{ref}",
        )
        self.assertEqual(MOD.mirror_image_name(ref, ""), ref)

    def test_check_docker_no_proxy_detects_missing_mirror_and_cdn(self):
        ok, missing = MOD.check_docker_no_proxy(
            ["docker.1ms.run"],
            http_proxy="http://127.0.0.1:7897",
            https_proxy="http://127.0.0.1:7897",
            no_proxy="localhost,127.0.0.1,.local",
        )
        self.assertFalse(ok)
        self.assertIn("docker.1ms.run", missing)
        self.assertIn(".mrs.1ms.run", missing)

        ok2, missing2 = MOD.check_docker_no_proxy(
            ["docker.1ms.run"],
            http_proxy="http://127.0.0.1:7897",
            https_proxy="http://127.0.0.1:7897",
            no_proxy="localhost,127.0.0.1,.1ms.run",
        )
        self.assertTrue(ok2)
        self.assertEqual(missing2, [])

        # No proxy configured -> always OK
        ok3, missing3 = MOD.check_docker_no_proxy(
            ["docker.1ms.run"],
            http_proxy="",
            https_proxy="",
            no_proxy="",
        )
        self.assertTrue(ok3)
        self.assertEqual(missing3, [])

    def test_load_verified_instances_groups_by_repo(self):
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "instances.jsonl"
            rows = [
                {"instance_id": "sympy__sympy-20000", "repo": "sympy/sympy"},
                {"instance_id": "astropy__astropy-12907", "repo": "astropy/astropy"},
                {"instance_id": "sympy__sympy-10000", "repo": "sympy/sympy"},
            ]
            p.write_text("\n".join(json.dumps(r) for r in rows) + "\n", encoding="utf-8")
            loaded = MOD.load_verified_instances(instances_file=str(p))
            self.assertEqual(
                [r["instance_id"] for r in loaded],
                ["astropy__astropy-12907", "sympy__sympy-10000", "sympy__sympy-20000"],
            )

    def test_pull_and_retag_image_flow(self):
        calls = []

        def fake_run(cmd, **kwargs):
            calls.append(cmd)
            res = MagicMock()
            if cmd[:3] == ["docker", "image", "inspect"]:
                res.returncode = 1
                res.stdout = ""
                res.stderr = "No such image"
            else:
                res.returncode = 0
                res.stdout = "ok"
                res.stderr = ""
            return res

        official = "swebench/sweb.eval.x86_64.astropy_1776_astropy-12907:latest"
        out = MOD.pull_and_retag_image(official, ["docker.1ms.run"], runner=fake_run)
        self.assertEqual(out["status"], "pulled")
        self.assertEqual(
            calls,
            [
                ["docker", "image", "inspect", official],
                ["docker", "pull", f"docker.1ms.run/{official}"],
                ["docker", "tag", f"docker.1ms.run/{official}", official],
                ["docker", "rmi", f"docker.1ms.run/{official}"],
            ],
        )

    def test_pull_and_retag_skips_when_already_present(self):
        calls = []

        def fake_run(cmd, **kwargs):
            calls.append(cmd)
            res = MagicMock()
            res.returncode = 0
            return res

        official = "swebench/sweb.eval.x86_64.astropy_1776_astropy-12907:latest"
        out = MOD.pull_and_retag_image(official, ["docker.1ms.run"], runner=fake_run)
        self.assertEqual(out["status"], "skipped")
        self.assertEqual(len(calls), 1)


if __name__ == "__main__":
    unittest.main()
