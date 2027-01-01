#!/usr/bin/env python3
"""
Generic resumable Docker image prefetcher for ATeam benchmarks
(SWE-bench Pro V2, Multi-SWE-bench flash/mini, SWE-bench Verified, etc.).

Reads a JSONL/JSON manifest of entries containing `official_image` (plus optional
`id` / `tag` / `repo`), pulls each image through a China mirror bypassing local
HTTP proxies, re-tags to the exact official image reference, and removes only the
redundant mirror alias tag.

Supports both Docker Hub images (`mswebench/...`, `swebench/...`) and GHCR/OCI
registry images (`ghcr.io/scaleapi/swe-bench_pro-v2:<tag>` -> `ghcr.nju.edu.cn/...`).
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


KNOWN_REGISTRIES = ("ghcr.io", "docker.io", "registry-1.docker.io", "quay.io", "gcr.io", "registry.k8s.io")

MIRROR_REQUIRED_NO_PROXY_HINTS: dict[str, tuple[str, ...]] = {
    "docker.1ms.run": ("docker.1ms.run", ".1ms.run", ".mrs.1ms.run"),
    "ghcr.nju.edu.cn": ("ghcr.nju.edu.cn",),
    "docker.xuanyuan.me": ("docker.xuanyuan.me", ".xuanyuan.me", ".xuanyuan.run"),
}


def rewrite_image_for_mirror(official_ref: str, mirror: str) -> str:
    """
    Rewrite an official image reference to pull through `mirror`.
      - `ghcr.io/scaleapi/swe-bench_pro-v2:tag` + `ghcr.nju.edu.cn`
        -> `ghcr.nju.edu.cn/scaleapi/swe-bench_pro-v2:tag`
      - `mswebench/jqlang_m_jq:pr-2919` + `docker.1ms.run`
        -> `docker.1ms.run/mswebench/jqlang_m_jq:pr-2919`
    """
    cleaned_mirror = mirror.strip().rstrip("/")
    if cleaned_mirror.startswith("https://"):
        cleaned_mirror = cleaned_mirror[len("https://"):]
    elif cleaned_mirror.startswith("http://"):
        cleaned_mirror = cleaned_mirror[len("http://"):]
    if not cleaned_mirror:
        return official_ref

    ref = official_ref.strip()
    parts = ref.split("/", 1)
    if len(parts) == 2 and (parts[0] in KNOWN_REGISTRIES or "." in parts[0] or ":" in parts[0]):
        path_and_tag = parts[1]
    else:
        path_and_tag = ref
    return f"{cleaned_mirror}/{path_and_tag}"


def _host_matches_no_proxy(host: str, no_proxy_entries: Sequence[str]) -> bool:
    host_l = host.strip().lower().split(":")[0]
    for raw in no_proxy_entries:
        entry = raw.strip().lower()
        if not entry:
            continue
        if entry == "*" or entry == host_l:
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
    return shutil.disk_usage(str(path)).free / (1024 ** 3)


def load_manifest(manifest_path: str | Path) -> list[dict[str, str]]:
    """Load JSON/JSONL manifest with `official_image`, sorted by `(repo, id)`."""
    p = Path(manifest_path).expanduser().resolve()
    text = p.read_text(encoding="utf-8").strip()
    raw_items = json.loads(text) if p.suffix.lower() == ".json" else [
        json.loads(line) for line in text.splitlines() if line.strip()
    ]
    seen_images: set[str] = set()
    records: list[dict[str, str]] = []
    for item in raw_items:
        img = str(item["official_image"]).strip()
        if not img or img in seen_images:
            continue
        seen_images.add(img)
        item_id = str(item.get("id") or item.get("instance_id") or item.get("tag") or img)
        repo = str(item.get("repo") or img.split(":")[0])
        records.append({"id": item_id, "repo": repo, "official_image": img})
    records.sort(key=lambda r: (r["repo"], r["id"]))
    return records


def pull_and_retag_image(
    official_ref: str,
    mirrors: Sequence[str],
    *,
    pull_timeout: int = 3600,
    max_attempts: int = 4,
    keep_mirror_tag: bool = False,
    dry_run: bool = False,
    runner: Any = subprocess.run,
) -> dict[str, Any]:
    t0 = time.monotonic()
    inspect = runner(["docker", "image", "inspect", official_ref], capture_output=True, text=True)
    if inspect.returncode == 0:
        return {"image": official_ref, "status": "skipped", "elapsed_sec": round(time.monotonic() - t0, 2)}

    mirror_list = list(mirrors) if mirrors else [""]
    if dry_run:
        return {
            "image": official_ref,
            "pull_ref": rewrite_image_for_mirror(official_ref, mirror_list[0]),
            "status": "dry_run",
            "elapsed_sec": round(time.monotonic() - t0, 2),
        }

    last_error = ""
    backoff = 5
    for attempt in range(1, max_attempts + 1):
        for mirror in mirror_list:
            pull_ref = rewrite_image_for_mirror(official_ref, mirror)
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
                    runner(["docker", "rmi", pull_ref], capture_output=True, text=True)

            return {
                "image": official_ref,
                "mirror": mirror or "direct",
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
    parser = argparse.ArgumentParser(description="Prefetch and retain Docker images for ATeam benchmarks.")
    parser.add_argument("--manifest", required=True, help="JSON/JSONL manifest with `official_image` entries")
    parser.add_argument("--name", default="benchmark", help="Benchmark label for logging/state")
    parser.add_argument("--mirrors", nargs="+", required=True, help="Mirror host(s) (e.g. ghcr.nju.edu.cn or docker.1ms.run)")
    parser.add_argument("--workers", type=int, default=1, help="Parallel docker pull workers")
    parser.add_argument("--pull-timeout", type=int, default=3600, help="Per-image pull timeout in seconds")
    parser.add_argument("--max-attempts", type=int, default=4, help="Max retry attempts per image")
    parser.add_argument("--min-free-gb", type=float, default=120.0, help="Stop pulling if free disk space drops below GB")
    parser.add_argument("--limit", type=int, default=None, help="Only process the first N entries")
    parser.add_argument("--repo", default=None, help="Filter to a specific repo group")
    parser.add_argument("--state-file", required=True, help="Progress JSON file path")
    parser.add_argument("--keep-mirror-tag", action="store_true", help="Keep mirror alias tag")
    parser.add_argument("--allow-proxy", action="store_true", help="Skip Docker NO_PROXY safety check")
    parser.add_argument("--verify-only", action="store_true", help="Only verify how many manifest images exist locally")
    parser.add_argument("--dry-run", action="store_true", help="Print planned pulls without running docker")
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    parser = build_arg_parser()
    args = parser.parse_args(argv)

    targets = load_manifest(args.manifest)
    if args.repo:
        targets = [t for t in targets if t["repo"] == args.repo]
    if args.limit is not None:
        targets = targets[: max(args.limit, 0)]
    if not targets:
        print("No matching targets in manifest.", file=sys.stderr)
        return 1

    docker_info = get_docker_info()
    storage_dir = docker_info["docker_root_dir"] or "/media/qianfeifan/DATA"
    free_gb = get_free_gb(storage_dir) if os.path.exists(storage_dir) else get_free_gb("/")

    local_tags = list_local_docker_tags()
    present = [t for t in targets if t["official_image"] in local_tags]
    missing = [t for t in targets if t["official_image"] not in local_tags]

    print(
        f"[{args.name}] targets={len(targets)} present={len(present)} missing={len(missing)} "
        f"storage={storage_dir} free={free_gb:.1f}GB mirrors={args.mirrors}",
        flush=True,
    )

    if args.verify_only:
        print(f"[verify:{args.name}] {len(present)} / {len(targets)} official images present locally.")
        if missing:
            print(f"[verify:{args.name}] First 10 missing: {[t['id'] for t in missing[:10]]}")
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
                f"[ERROR] Docker Daemon uses HTTP(S)_PROXY ({docker_info['http_proxy'] or docker_info['https_proxy']}), "
                f"and NO_PROXY does not cover: {missing_no_proxy}\n"
                f"Current NO_PROXY: {docker_info['no_proxy']}",
                file=sys.stderr,
            )
            return 3

    if not missing:
        print(f"[{args.name}] All {len(targets)} images already cached locally.", flush=True)
        return 0

    state_path = Path(args.state_file).expanduser().resolve()
    lock = threading.Lock()
    stop_event = threading.Event()
    results: dict[str, dict[str, Any]] = {
        t["id"]: {"image": t["official_image"], "repo": t["repo"], "status": "skipped"}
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
                "name": args.name,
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
            return item["id"], {"image": item["official_image"], "repo": item["repo"], "status": "aborted_low_disk"}
        cur_free = get_free_gb(storage_dir) if os.path.exists(storage_dir) else get_free_gb("/")
        if not args.dry_run and cur_free < args.min_free_gb:
            stop_event.set()
            return item["id"], {
                "image": item["official_image"],
                "repo": item["repo"],
                "status": "aborted_low_disk",
                "free_gb": round(cur_free, 2),
            }
        res = pull_and_retag_image(
            item["official_image"],
            args.mirrors,
            pull_timeout=args.pull_timeout,
            max_attempts=args.max_attempts,
            keep_mirror_tag=args.keep_mirror_tag,
            dry_run=args.dry_run,
        )
        res["repo"] = item["repo"]
        return item["id"], res

    with ThreadPoolExecutor(max_workers=max(1, int(args.workers))) as pool:
        futs = [pool.submit(_worker, item) for item in missing]
        for fut in as_completed(futs):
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
                    f"[{args.name} {done_total}/{len(targets)}] {st:8s} {iid} ({res.get('elapsed_sec', 0)}s) "
                    f"free={cur_free:.1f}GB{extra}",
                    flush=True,
                )
                if not args.dry_run:
                    _save_progress()

    print(
        f"[{args.name}] Done in {time.monotonic() - t_start:.1f}s: "
        f"pulled={pulled_count} skipped={skipped_count} failed={failed_count} "
        f"low_disk_stop={stop_event.is_set()}",
        flush=True,
    )
    return 0 if (failed_count == 0 and not stop_event.is_set()) else 1


if __name__ == "__main__":
    raise SystemExit(main())
