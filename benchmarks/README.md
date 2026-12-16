# ATeam-TUI Benchmark Integration

ATeam-TUI provides a dedicated headless execution mode (`ateam run`) with incremental JSONL trajectory recording, ephemeral per-task isolation, forced shared workspace writes, and non-interactive permission handling for standard agent benchmarks.

---

## 1. Headless CLI: `ateam run`

```bash
ateam run "Fix the off-by-one bug in parser.ts and run tests" \
  --cwd /path/to/repo \
  --permission allow \
  --workspace shared \
  --planner codex \
  --worker codex \
  --timeout 1200 \
  --trace ./logs/trajectory.jsonl \
  --diff-out ./logs/fix.patch \
  --json
```

### Key Flags

| Flag | Default | Purpose |
| :--- | :--- | :--- |
| `[prompt]` / `-p, --prompt` / `-f, --prompt-file` | stdin fallback | Task instruction input (supports piped stdin too). |
| `--cwd <path>` | current dir | Target repository / workspace directory. |
| `--permission <allow\|safe\|deny>` | `allow` | Non-interactive permission decision policy. |
| `--workspace <shared\|isolated\|readonly>` | `shared` | Forces every worker task's workspace mode (`shared` writes directly to `--cwd` for `git diff`). |
| `--planner` / `--worker` / `--reviewer` | config default | Override agent harnesses per run for sweeps. |
| `--planner-model` / `--worker-model` | config default | Override models without editing `~/.ateam/config.yaml`. |
| `--no-reviewer` | off | Skip reviewer stage (useful for Planner+Worker vs +Reviewer ablations). |
| `--timeout <seconds>` | `1800` | Hard run timeout (exits with code `124` and flushes partial trace). |
| `--trace <path>` | none | Incremental JSONL trajectory file (`meta` / `event` / `stderr` / `result`). |
| `--diff-out <path>` | none | Captures unified `git diff HEAD` + untracked new files into a `.patch` file. |
| `--json` | `false` | Emits structured `HeadlessRunSummary` JSON to stdout. |
| `--persist` | `false` | Opt in to persistent `~/.ateam` SQLite DB & memory (disabled by default for clean per-task isolation). |

### Exit Codes

- `0`: Completed successfully
- `1`: Failed / runtime error
- `124`: Timed out (`--timeout`)
- `130`: Cancelled by `SIGINT` / `SIGTERM`

---

## 2. JSONL Trajectory Schema

Each line in `--trace <path.jsonl>` is a self-contained JSON object:

```json
{"seq":1,"ts":"2026-12-16T10:00:00.000Z","elapsedMs":0,"kind":"meta","meta":{"runId":"...","plannerHarness":"codex","workerHarness":"codex","workspaceMode":"shared","ephemeral":true}}
{"seq":2,"ts":"2026-12-16T10:00:01.250Z","elapsedMs":1250,"kind":"event","event":{"type":"plan.created","runId":"...","tasks":[...]}}
{"seq":18,"ts":"2026-12-16T10:01:42.800Z","elapsedMs":102800,"kind":"result","result":{"schemaVersion":1,"status":"completed","exitCode":0,"changedFiles":["src/parser.ts"],"metrics":{"planTaskCount":2,"tasksCompleted":2,"toolCallsStarted":9,"estimatedOutputTokens":1420}}}
```

Because lines are flushed incrementally, partial trajectories are preserved even when a run times out or is terminated.

---

## 3. Terminal-Bench Integration

Adapter: [`benchmarks/terminal_bench/ateam_agent.py`](./terminal_bench/ateam_agent.py)

```bash
# Run with Terminal-Bench CLI (ensure PYTHONPATH includes repo root)
PYTHONPATH=. tb run \
  --dataset terminal-bench-core==0.1.1 \
  --agent-import-path benchmarks.terminal_bench.ateam_agent:ATeamTerminalBenchAgent \
  --agent-kwarg planner=codex \
  --agent-kwarg worker=codex \
  --agent-kwarg timeout_seconds=900
```

Local smoke test without Docker:

```bash
python3 benchmarks/terminal_bench/ateam_agent.py \
  --instruction "Create hello.txt with 'hello world'" \
  --workdir /tmp/tb-smoke \
  --log-dir /tmp/tb-logs \
  --dry-run
```

Run a multi-task `terminal-bench-core==0.1.1` local sandbox batch with official `tests/test_outputs.py` `pytest` verification:

```bash
python3 benchmarks/terminal_bench/run_local_tb.py \
  --output-dir ~/.cache/ateam-tb/runs/tb-core-5 \
  --timeout 360 \
  --verbose
```

---

## 4. SWE-bench (Verified / Lite) Integration

Runner: [`benchmarks/swe_bench/run_swebench.py`](./swe_bench/run_swebench.py)

```bash
# Dry-run on a local JSONL slice
python3 benchmarks/swe_bench/run_swebench.py \
  --dataset ./instances.jsonl \
  --output-dir ./eval-runs/smoke \
  --dry-run

# Run 20 instances from SWE-bench Verified (resumable, writes predictions.jsonl + JSONL traces)
python3 benchmarks/swe_bench/run_swebench.py \
  --dataset SWE-bench/SWE-bench_Verified \
  --output-dir ./eval-runs/verified-20 \
  --limit 20 \
  --planner codex \
  --worker codex \
  --timeout 1200 \
  --resume

# Score predictions with official SWE-bench harness
python -m swebench.harness.run_evaluation \
  --dataset_name SWE-bench/SWE-bench_Verified \
  --predictions_path ./eval-runs/verified-20/predictions.jsonl \
  --max_workers 4 \
  --run_id verified-20
```

### Ablation Comparison Example

Compare full Planner + Workers + Reviewer against Planner + Workers only (`--no-reviewer`):

```bash
python3 benchmarks/swe_bench/run_swebench.py \
  --dataset SWE-bench/SWE-bench_Verified --limit 20 \
  --output-dir ./eval-runs/no-reviewer --no-reviewer --model-name ateam-no-reviewer
```
