#!/usr/bin/env python3
"""
Prefetch and permanently cache SWE-bench Verified (500 instances) Docker images
via China Docker mirrors without routing traffic through a local proxy.

Highlights:
  - Uses exact official image names expected by `swebench` (v5.0+) and ATeam's
    `run_swebench.py --mode docker`:
      swebench/sweb.eval.x86_64.<instance_id.lower().replace("__", "_1776_")>:latest
  - Pulls from an explicit mirror prefix (default: `docker.1ms.run`), then tags
    to the official image name and removes only the redundant mirror alias tag.
  - Groups instances by repository to maximize shared base/conda layer hits and
    reduce SMR HDD random write amplification.
  - Verifies Docker Daemon `NO_PROXY` covers the mirror domain before pulling
    so traffic never accidentally routes through Clash Verge / local HTTP proxy.
  - Resumable by default (skips images already present locally), with disk free
    space guardrails, exponential backoff retry, and `--verify-only` audit mode.
"""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import threading
import time
from typing import Any, Sequence


DEFAULT_DATASET = "princeton-nlp/SWE-bench_Verified"
DEFAULT_MIRRORS = ("docker.1ms.run",)
DEFAULT_STATE_FILE = "~/.cache/ateam-swebench/prefetch-verified-status.json"

# Known CDN / blob redirect suffixes for mirrors that must also bypass proxy
MIRROR_REQUIRED_NO_PROXY_HINTS: dict[str, tuple[str, ...]] = {
    "docker.1ms.run": ("docker.1ms.run", ".1ms.run", ".mrs.1ms.run"),
    "docker.xuanyuan.me": ("docker.xuanyuan.me", ".xuanyuan.me", ".xuanyuan.run"),
}


def official_image_name(
    instance_id: str,
    *,
    namespace: str = "swebench",
    arch: str = "x86_64",
    tag: str = "latest",
) -> str:
    """Return the exact Docker image reference used by swebench 5.0+ and run_swebench.py."""
    safe_id = instance_id.replace("__", "_1776_").lower()
    prefix = f"{namespace.strip('/')}/" if namespace else ""
    return f"{prefix}sweb.eval.{arch}.{safe_id}:{tag}"


def mirror_image_name(official_ref: str, mirror: str) -> str:
    """Prefix an official Docker Hub image reference with a mirror host."""
    cleaned = mirror.strip().rstrip("/")
    if not cleaned:
        return official_ref
    if cleaned.startswith("https://"):
        cleaned = cleaned[len("https://"):]
    elif cleaned.startswith("http://"):
        cleaned = cleaned[len("http://"):]
    return f"{cleaned}/{official_ref}"


def _host_matches_no_proxy(host: str, no_proxy_entries: Sequence[str]) -> bool:
    host_l = host.strip().lower().split(":")[0]
    for raw in no_proxy_entries:
        entry = raw.strip().lower()
        if not entry:
            continue
        if entry == "*":
            return True
        if entry == host_l:
            return True
        if entry.startswith(".") and (host_l.endswith(entry) or host_l == entry[1:]):
            return True
        if host_l.endswith("." + entry):
            return True
    return False


def check_docker_no_proxy(
    mirrors: Sequence[str],
    *,
    http_proxy: str,
    https_proxy: str,
    no_proxy: str,
) -> tuple[bool, list[str]]:
    """
    Verify that if Docker Daemon has an HTTP(S) proxy configured, every mirror
    host (and its known blob redirect subdomains) is covered by NO_PROXY.
    """
    if not (http_proxy.strip() or https_proxy.strip()):
        return True, []

    entries = [e.strip() for e in no_proxy.split(",") if e.strip()]
    missing: list[str] = []
    for raw_mirror in mirrors:
        host = raw_mirror.strip().rstrip("/")
        if host.startswith("https://"):
            host = host[len("https://"):]
        elif host.startswith("http://"):
            host = host[len("http://"):]
        if not host:
            continue
        if not _host_matches_no_proxy(host, entries):
            missing.append(host)
        for hint in MIRROR_REQUIRED_NO_PROXY_HINTS.get(host, ()):
            probe_host = f"cdn{hint}" if hint.startswith(".") else hint
            if not _host_matches_no_proxy(probe_host, entries):
                if hint not in missing:
                    missing.append(hint)
    return (len(missing) == 0), missing


def get_docker_info() -> dict[str, str]:
    proc = subprocess.run(
        [
            "docker",
            "info",
            "--format",
            "{{.DockerRootDir}}\t{{.HTTPProxy}}\t{{.HTTPSProxy}}\t{{.NoProxy}}",
        ],
        capture_output=True,
        text=True,
        check=True,
    )
    parts = proc.stdout.rstrip("\n").split("\t")
    while len(parts) < 4:
        parts.append("")
    return {
        "docker_root_dir": parts[0].strip(),
        "http_proxy": parts[1].strip(),
        "https_proxy": parts[2].strip(),
        "no_proxy": parts[3].strip(),
    }


def list_local_docker_tags() -> set[str]:
    proc = subprocess.run(
        ["docker", "images", "--format", "{{.Repository}}:{{.Tag}}"],
        capture_output=True,
        text=True,
        check=True,
    )
    return {line.strip() for line in proc.stdout.splitlines() if line.strip()}


def get_free_gb(path: str | Path) -> float:
    usage = shutil.disk_usage(str(path))
    return usage.free / (1024 ** 3)


def load_verified_instances(
    *,
    dataset: str = DEFAULT_DATASET,
    split: str = "test",
    instances_file: str | None = None,
    prefer_offline: bool = True,
) -> list[dict[str, str]]:
    """Load SWE-bench instances (instance_id + repo), sorted by (repo, instance_id)."""
    records: list[dict[str, str]] = []
    if instances_file:
        p = Path(instances_file).expanduser().resolve()
        text = p.read_text(encoding="utf-8").strip()
        if p.suffix.lower() == ".json":
            raw_items = json.loads(text)
        else:
            raw_items = [json.loads(line) for line in text.splitlines() if line.strip()]
        for item in raw_items:
            iid = str(item["instance_id"])
            repo = str(item.get("repo") or iid.split("__")[0])
            records.append({"instance_id": iid, "repo": repo})
    else:
        prev_offline = os.environ.get("HF_HUB_OFFLINE")
        try:
            if prefer_offline:
                os.environ["HF_HUB_OFFLINE"] = "1"
            from datasets import load_dataset  # type: ignore

            try:
                ds = load_dataset(dataset, split=split)
            except Exception:
                if not prefer_offline:
                    raise
                if prev_offline is None:
                    os.environ.pop("HF_HUB_OFFLINE", None)
                else:
                    os.environ["HF_HUB_OFFLINE"] = prev_offline
                ds = load_dataset(dataset, split=split)
            for row in ds:
                records.append(
                    {
                        "instance_id": str(row["instance_id"]),
                        "repo": str(row.get("repo") or ""),
                    }
                )
        finally:
            if prev_offline is None:
                os.environ.pop("HF_HUB_OFFLINE", None)
            else:
                os.environ["HF_HUB_OFFLINE"] = prev_offline

    # Sort by repository first so instances in the same repo share base/conda layers
    records.sort(key=lambda r: (r["repo"], r["instance_id"]))
    return records


def pull_and_retag_image(
    official_ref: str,
    mirrors: Sequence[str],
    *,
    pull_timeout: int = 3600,
    max_attempts: int = 3,
    keep_mirror_tag: bool = False,
    dry_run: bool = False,
    runner: Any = subprocess.run,
) -> dict[str, Any]:
    """
    Pull one SWE-bench image via mirror list, re-tag to the official name, and
    remove only the redundant mirror alias tag.
    """
    t0 = time.monotonic()
    inspect = runner(["docker", "image", "inspect", official_ref], capture_output=True, text=True)
    if inspect.returncode == 0:
        return {
            "image": official_ref,
            "status": "skipped",
            "elapsed_sec": round(time.monotonic() - t0, 2),
        }

    mirror_list = list(mirrors) if mirrors else [""]
    if dry_run:
        return {
            "image": official_ref,
            "pull_ref": mirror_image_name(official_ref, mirror_list[0]),
            "status": "dry_run",
            "elapsed_sec": round(time.monotonic() - t0, 2),
        }

    last_error = ""
    backoff = 5
    for attempt in range(1, max_attempts + 1):
        for mirror in mirror_list:
            pull_ref = mirror_image_name(official_ref, mirror)
            try:
                proc = runner(
                    ["docker", "pull", pull_ref],
                    capture_output=True,
                    text=True,
                    timeout=pull_timeout,
                )
            except subprocess.TimeoutExpired:
                last_error = f"docker pull {pull_ref} timed out after {pull_timeout}s"
                continue

            if proc.returncode != 0:
                last_error = (proc.stderr or proc.stdout or "").strip()[-400:]
                continue

            if pull_ref != official_ref:
                tag_proc = runner(
                    ["docker", "tag", pull_ref, official_ref],
                    capture_output=True,
                    text=True,
                )
                if tag_proc.returncode != 0:
                    last_error = (tag_proc.stderr or tag_proc.stdout or "").strip()[-400:]
                    continue
                if not keep_mirror_tag:
                    # Removes ONLY the mirror alias tag; underlying layers stay intact via official_ref
                    runner(["docker", "rmi", pull_ref], capture_output=True, text=True)

            return {
                "image": official_ref,
                "mirror": mirror or "daemon-default",
                "status": "pulled",
                "attempts": attempt,
                "elapsed_sec": round(time.monotonic() - t0, 2),
            }

        if attempt < max_attempts:
            time.sleep(min(backoff, 30))
            backoff = min(backoff * 2, 30)

    return {
        "image": official_ref,
        "status": "failed",
        "attempts": max_attempts,
        "error": last_error,
        "elapsed_sec": round(time.monotonic() - t0, 2),
    }


def write_state_atomic(state_path: Path, payload: dict[str, Any]) -> None:
    state_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = state_path.with_suffix(state_path.suffix + ".tmp")
    tmp_path.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    os.replace(tmp_path, state_path)


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Prefetch and permanently retain SWE-bench Verified Docker images via China mirrors."
    )
    parser.add_argument("--dataset", default=DEFAULT_DATASET, help="HuggingFace dataset ID")
    parser.add_argument("--split", default="test", help="Dataset split")
    parser.add_argument("--instances-file", default=None, help="Optional local JSON/JSONL instance list")
    parser.add_argument(
        "--mirrors",
        nargs="+",
        default=list(DEFAULT_MIRRORS),
        help="Mirror host(s) tried in order (pass '' to use daemon registry-mirrors directly)",
    )
    parser.add_argument("--namespace", default="swebench", help="Official Docker namespace")
    parser.add_argument("--arch", default="x86_64", help="Target architecture in image name")
    parser.add_argument("--tag", default="latest", help="Image tag")
    parser.add_argument("--workers", type=int, default=2, help="Parallel docker pull workers (2 recommended on SMR HDD)")
    parser.add_argument("--pull-timeout", type=int, default=3600, help="Per-image docker pull timeout in seconds")
    parser.add_argument("--max-attempts", type=int, default=3, help="Max retry attempts per image")
    parser.add_argument("--min-free-gb", type=float, default=150.0, help="Stop pulling if disk free space drops below this GB")
    parser.add_argument("--limit", type=int, default=None, help="Only process the first N instances")
    parser.add_argument("--instance-ids", nargs="*", default=None, help="Only process specific instance IDs")
    parser.add_argument("--repo", default=None, help="Filter to a single repository (e.g. astropy/astropy)")
    parser.add_argument("--state-file", default=DEFAULT_STATE_FILE, help="Progress state JSON path")
    parser.add_argument("--keep-mirror-tag", action="store_true", help="Keep <mirror>/swebench/... alias tag alongside official tag")
    parser.add_argument("--allow-proxy", action="store_true", help="Bypass the Docker NO_PROXY safety check")
    parser.add_argument("--verify-only", action="store_true", help="Only verify how many of the target images exist locally")
    parser.add_argument("--dry-run", action="store_true", help="Print planned pulls without running docker pull")
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    parser = build_arg_parser()
    args = parser.parse_args(argv)

    instances = load_verified_instances(
        dataset=args.dataset,
        split=args.split,
        instances_file=args.instances_file,
    )
    if args.repo:
        instances = [r for r in instances if r["repo"] == args.repo]
    if args.instance_ids:
        wanted = set(args.instance_ids)
        instances = [r for r in instances if r["instance_id"] in wanted]
    if args.limit is not None:
        instances = instances[: max(args.limit, 0)]

    if not instances:
        print("No matching instances found.", file=sys.stderr)
        return 1

    targets = [
        {
            "instance_id": r["instance_id"],
            "repo": r["repo"],
            "image": official_image_name(
                r["instance_id"],
                namespace=args.namespace,
                arch=args.arch,
                tag=args.tag,
            ),
        }
        for r in instances
    ]

    docker_info = get_docker_info()
    storage_dir = docker_info["docker_root_dir"] or "/media/qianfeifan/DATA"
    free_gb = get_free_gb(storage_dir) if os.path.exists(storage_dir) else get_free_gb("/")

    local_tags = list_local_docker_tags()
    present = [t for t in targets if t["image"] in local_tags]
    missing = [t for t in targets if t["image"] not in local_tags]

    print(
        f"[prefetch] targets={len(targets)} present={len(present)} missing={len(missing)} "
        f"storage={storage_dir} free={free_gb:.1f}GB mirrors={args.mirrors}",
        flush=True,
    )

    if args.verify_only:
        print(f"[verify] {len(present)} / {len(targets)} official SWE-bench images present locally.")
        if missing:
            print(f"[verify] First 10 missing: {[t['instance_id'] for t in missing[:10]]}")
        return 0 if not missing else 2

    if not args.dry_run and not args.allow_proxy:
        ok, missing_no_proxy = check_docker_no_proxy(
            args.mirrors,
            http_proxy=docker_info["http_proxy"],
            https_proxy=docker_info["https_proxy"],
            no_proxy=docker_info["no_proxy"],
        )
        if not ok:
            print(
                "[ERROR] Docker Daemon still routes traffic through HTTP(S)_PROXY "
                f"({docker_info['http_proxy'] or docker_info['https_proxy']}), "
                f"and NO_PROXY does not cover: {missing_no_proxy}\n"
                f"Current NO_PROXY: {docker_info['no_proxy']}\n"
                "Update /etc/systemd/system/docker.service.d/http-proxy.conf and restart docker, "
                "or pass --allow-proxy to override.",
                file=sys.stderr,
            )
            return 3

    if not missing:
        print("[prefetch] All target images are already cached locally. Nothing to pull.", flush=True)
        return 0

    state_path = Path(args.state_file).expanduser().resolve()
    lock = threading.Lock()
    stop_event = threading.Event()
    results: dict[str, dict[str, Any]] = {
        t["instance_id"]: {"image": t["image"], "repo": t["repo"], "status": "skipped"}
        for t in present
    }
    pulled_count = 0
    failed_count = 0
    skipped_count = len(present)
    t_start = time.monotonic()

    def _save_progress() -> None:
        cur_free = get_free_gb(storage_dir) if os.path.exists(storage_dir) else get_free_gb("/")
        write_state_atomic(
            state_path,
            {
                "updated_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
                "dataset": args.dataset,
                "mirrors": args.mirrors,
                "storage_dir": storage_dir,
                "free_gb": round(cur_free, 2),
                "total_targets": len(targets),
                "present_before": len(present),
                "pulled": pulled_count,
                "skipped": skipped_count,
                "failed": failed_count,
                "stopped_low_disk": stop_event.is_set(),
                "elapsed_sec": round(time.monotonic() - t_start, 1),
                "failed_ids": [iid for iid, r in results.items() if r.get("status") == "failed"],
                "results": results,
            },
        )

    def _worker(item: dict[str, str]) -> tuple[str, dict[str, Any]]:
        if stop_event.is_set():
            return item["instance_id"], {"image": item["image"], "repo": item["repo"], "status": "aborted_low_disk"}
        cur_free = get_free_gb(storage_dir) if os.path.exists(storage_dir) else get_free_gb("/")
        if not args.dry_run and cur_free < args.min_free_gb:
            stop_event.set()
            return item["instance_id"], {
                "image": item["image"],
                "repo": item["repo"],
                "status": "aborted_low_disk",
                "free_gb": round(cur_free, 2),
            }
        res = pull_and_retag_image(
            item["image"],
            args.mirrors,
            pull_timeout=args.pull_timeout,
            max_attempts=args.max_attempts,
            keep_mirror_tag=args.keep_mirror_tag,
            dry_run=args.dry_run,
        )
        res["repo"] = item["repo"]
        return item["instance_id"], res

    workers = max(1, int(args.workers))
    with ThreadPoolExecutor(max_workers=workers) as pool:
        futs = [pool.submit(_worker, item) for item in missing]
        for idx, fut in enumerate(as_completed(futs), start=1):
            iid, res = fut.result()
            with lock:
                results[iid] = res
                st = res.get("status")
                if st == "pulled":
                    pulled_count += 1
                elif st == "skipped":
                    skipped_count += 1
                elif st == "failed":
                    failed_count += 1
                done_total = skipped_count + pulled_count + failed_count
                cur_free = get_free_gb(storage_dir) if os.path.exists(storage_dir) else get_free_gb("/")
                extra = f" err={res.get('error', '')[:120]}" if st == "failed" else ""
                print(
                    f"[{done_total}/{len(targets)}] {st:8s} {iid} ({res.get('elapsed_sec', 0)}s) "
                    f"free={cur_free:.1f}GB{extra}",
                    flush=True,
                )
                if not args.dry_run:
                    _save_progress()

    print(
        f"[prefetch] Done in {time.monotonic() - t_start:.1f}s: "
        f"pulled={pulled_count} skipped={skipped_count} failed={failed_count} "
        f"low_disk_stop={stop_event.is_set()}",
        flush=True,
    )
    return 0 if (failed_count == 0 and not stop_event.is_set()) else 1


if __name__ == "__main__":
    raise SystemExit(main())
