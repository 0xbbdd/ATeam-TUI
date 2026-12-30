#!/usr/bin/env python3
"""
Generate high-DPI full-suite benchmark comparison chart for READMEs:
  - assets/benchmark-comparison.png

Compares ATeam-TUI's audited official Docker scores across three suites:
  1. SWE-bench Verified (500/500)
  2. Terminal-Bench Core 0.1.1 (80/80)
  3. ProgramBench Paper 5 Cleanroom (1h single-wave vs 2h multi-wave)
"""

from __future__ import annotations

from pathlib import Path

import matplotlib.pyplot as plt
import matplotlib.patches as mpatches
import numpy as np


ROOT = Path(__file__).resolve().parents[1]
ASSETS = ROOT / "assets"
ASSETS.mkdir(parents=True, exist_ok=True)

plt.rcParams.update(
    {
        "font.family": "DejaVu Sans",
        "axes.edgecolor": "#CBD5E1",
        "axes.linewidth": 0.9,
        "xtick.color": "#334155",
        "ytick.color": "#1E293B",
        "text.color": "#0F172A",
        "figure.facecolor": "#FFFFFF",
        "axes.facecolor": "#F8FAFC",
    }
)


def render_benchmark_comparison() -> Path:
    fig, (ax1, ax2, ax3) = plt.subplots(
        1,
        3,
        figsize=(21.5, 6.8),
        gridspec_kw={"width_ratios": [1.08, 1.05, 0.92], "wspace": 0.68},
    )
    fig.patch.set_facecolor("#FFFFFF")

    # ── Panel A: SWE-bench Verified (All 500 Tasks, Official Docker Pass@1) ──
    swe_entries = [
        ("MiniMax Code (M2.5)*", 80.2, False, "80.2%"),
        ("Claude Code / Opus 4.5", 79.2, False, "79.2%"),
        ("ATeam-TUI (Codex + DS-V4.1-Flash)", 78.6, True, "78.6% (393/500)"),
        ("Antigravity (Gemini 3 Flash)", 78.0, False, "78.0%"),
        ("Claude 4.5 Opus (mini-SWE)", 76.8, False, "76.8%"),
        ("Codex (GPT-5.2 Codex)", 72.8, False, "72.8%"),
        ("OpenHands (GPT-5)", 71.8, False, "71.8%"),
        ("DeepSeek V3.2 (mini-SWE)", 70.0, False, "70.0%"),
    ]

    y1 = np.arange(len(swe_entries))[::-1]
    labels1 = [e[0] for e in swe_entries]
    vals1 = [e[1] for e in swe_entries]
    is_ours1 = [e[2] for e in swe_entries]
    annots1 = [e[3] for e in swe_entries]
    colors1 = ["#2563EB" if ours else "#94A3B8" for ours in is_ours1]
    edges1 = ["#1E3A8A" if ours else "#64748B" for ours in is_ours1]

    bars1 = ax1.barh(
        y1,
        vals1,
        height=0.58,
        color=colors1,
        edgecolor=edges1,
        linewidth=1.0,
        zorder=3,
    )

    for bar, ours, txt in zip(bars1, is_ours1, annots1):
        ax1.text(
            bar.get_width() + 1.4,
            bar.get_y() + bar.get_height() / 2,
            txt,
            va="center",
            ha="left",
            fontsize=8.4 if ours else 8.0,
            fontweight="bold" if ours else "normal",
            color="#1D4ED8" if ours else "#334155",
        )

    ax1.set_title(
        "SWE-bench Verified (500 Tasks · Pass@1 %)",
        fontsize=11.0,
        fontweight="bold",
        pad=12,
        color="#0F172A",
    )
    ax1.set_xlabel("Resolved Rate (%)", fontsize=9.2, color="#334155")
    ax1.set_yticks(y1)
    ax1.set_yticklabels(labels1, fontsize=8.4)
    for tick, ours in zip(ax1.get_yticklabels(), is_ours1):
        if ours:
            tick.set_fontweight("bold")
            tick.set_color("#1D4ED8")
    ax1.set_xlim(0, 122)
    ax1.set_xticks([0, 20, 40, 60, 80, 100])
    ax1.grid(axis="x", linestyle=":", color="#CBD5E1", zorder=1)
    ax1.spines["top"].set_visible(False)
    ax1.spines["right"].set_visible(False)

    # ── Panel B: Terminal-Bench (Official Docker Pass@1) ─────────────────────
    tb_entries = [
        ("GitHub Copilot (Fusion · TB 4.1)", 71.2, False, "71.2%"),
        ("Codex (GPT-6.3 Astra · TB 4.1)", 68.2, False, "68.2%"),
        ("Claude Code (Opus 5.5 · TB 4.1)", 64.8, False, "64.8%"),
        ("Antigravity CLI (Gemini 4 · TB 4.1)", 64.5, False, "64.5%"),
        ("ATeam-TUI (Codex + DS-V4.1-Flash)", 52.5, True, "52.5% (42/80 · Core)"),
        ("OpenCode (Opus · TB 2.0 ref.)", 51.7, False, "51.7%"),
        ("Claude Code (Opus · Core 0.1.1)", 43.2, False, "43.2%"),
        ("Claude Code (DS-V4.1-Flash · TB 4.1)", 38.5, False, "38.5%"),
    ]

    y2 = np.arange(len(tb_entries))[::-1]
    labels2 = [e[0] for e in tb_entries]
    vals2 = [e[1] for e in tb_entries]
    is_ours2 = [e[2] for e in tb_entries]
    annots2 = [e[3] for e in tb_entries]
    colors2 = ["#0D9488" if ours else "#94A3B8" for ours in is_ours2]
    edges2 = ["#115E59" if ours else "#64748B" for ours in is_ours2]

    bars2 = ax2.barh(
        y2,
        vals2,
        height=0.58,
        color=colors2,
        edgecolor=edges2,
        linewidth=1.0,
        zorder=3,
    )

    for bar, ours, txt in zip(bars2, is_ours2, annots2):
        ax2.text(
            bar.get_width() + 1.4,
            bar.get_y() + bar.get_height() / 2,
            txt,
            va="center",
            ha="left",
            fontsize=8.4 if ours else 8.0,
            fontweight="bold" if ours else "normal",
            color="#0F766E" if ours else "#334155",
        )

    ax2.set_title(
        "Terminal-Bench (Official Docker · Pass@1 %)",
        fontsize=11.0,
        fontweight="bold",
        pad=12,
        color="#0F172A",
    )
    ax2.set_xlabel("Resolved Rate (%)", fontsize=9.2, color="#334155")
    ax2.set_yticks(y2)
    ax2.set_yticklabels(labels2, fontsize=8.4)
    for tick, ours in zip(ax2.get_yticklabels(), is_ours2):
        if ours:
            tick.set_fontweight("bold")
            tick.set_color("#0F766E")
    ax2.set_xlim(0, 114)
    ax2.set_xticks([0, 20, 40, 60, 80, 100])
    ax2.grid(axis="x", linestyle=":", color="#CBD5E1", zorder=1)
    ax2.spines["top"].set_visible(False)
    ax2.spines["right"].set_visible(False)

    # ── Panel C: ProgramBench Paper 5 Cleanroom (1h vs 2h Multi-Wave) ────────
    pb_labels = [
        "pandoc",
        "ctags",
        "gromacs",
        "ffmpeg",
        "php-src",
        "Paper 5 Avg",
    ]
    pb_1h = [21, 8, 8, 10, 10, 11]
    pb_2h = [26, 21, 15, 11, 11, 17]

    y3 = np.arange(len(pb_labels))[::-1]
    h = 0.34
    bars3_1h = ax3.barh(
        y3 - h / 2,
        pb_1h,
        height=h,
        color="#CBD5E1",
        edgecolor="#64748B",
        linewidth=0.9,
        zorder=3,
        label="1h Single-Wave",
    )
    bars3_2h = ax3.barh(
        y3 + h / 2,
        pb_2h,
        height=h,
        color="#7C3AED",
        edgecolor="#4C1D95",
        linewidth=0.9,
        zorder=3,
        label="2h Multi-Wave",
    )

    for b1, b2, v1, v2 in zip(bars3_1h, bars3_2h, pb_1h, pb_2h):
        ax3.text(
            b1.get_width() + 0.6,
            b1.get_y() + b1.get_height() / 2,
            f"{v1}",
            va="center",
            ha="left",
            fontsize=7.8,
            color="#475569",
        )
        delta = v2 - v1
        ax3.text(
            b2.get_width() + 0.6,
            b2.get_y() + b2.get_height() / 2,
            f"{v2} (+{delta})",
            va="center",
            ha="left",
            fontsize=8.3,
            fontweight="bold",
            color="#5B21B6",
        )

    ax3.set_title(
        "ProgramBench Paper 5 (Cleanroom · Score)",
        fontsize=11.0,
        fontweight="bold",
        pad=12,
        color="#0F172A",
    )
    ax3.set_xlabel("Official Score (0-100)", fontsize=9.2, color="#334155")
    ax3.set_yticks(y3)
    ax3.set_yticklabels(pb_labels, fontsize=8.6)
    ax3.get_yticklabels()[-1].set_fontweight("bold")
    ax3.get_yticklabels()[-1].set_color("#5B21B6")
    ax3.set_xlim(0, 38)
    ax3.set_xticks([0, 10, 20, 30])
    ax3.grid(axis="x", linestyle=":", color="#CBD5E1", zorder=1)
    ax3.spines["top"].set_visible(False)
    ax3.spines["right"].set_visible(False)

    # Shared Legend & Header/Footer
    legend_handles = [
        mpatches.Patch(facecolor="#2563EB", edgecolor="#1E3A8A", label="ATeam-TUI (SWE-bench 500/500)"),
        mpatches.Patch(facecolor="#0D9488", edgecolor="#115E59", label="ATeam-TUI (TB Core 0.1.1 80/80)"),
        mpatches.Patch(facecolor="#7C3AED", edgecolor="#4C1D95", label="ATeam-TUI (ProgramBench 2h Multi-Wave)"),
        mpatches.Patch(facecolor="#CBD5E1", edgecolor="#64748B", label="ATeam-TUI (ProgramBench 1h 1-Wave)"),
        mpatches.Patch(facecolor="#94A3B8", edgecolor="#64748B", label="Published Public Leaderboard Ref."),
    ]
    fig.legend(
        handles=legend_handles,
        loc="upper center",
        bbox_to_anchor=(0.5, 0.925),
        ncol=5,
        fontsize=8.3,
        frameon=True,
        facecolor="#FFFFFF",
        edgecolor="#E2E8F0",
    )

    fig.suptitle(
        "ATeam-TUI Official Docker Benchmark Suite (SWE-bench Verified · Terminal-Bench Core · ProgramBench Paper 5)",
        fontsize=13.8,
        fontweight="bold",
        y=0.978,
        color="#0F172A",
    )
    fig.text(
        0.5,
        0.016,
        "ATeam-TUI evaluated with planner = worker = reviewer = codex (deepseek-v4.1-flash-1017), 0 web searches, 0 future git history, non-root offline cleanroom isolation for ProgramBench.\n"
        "*Published references from swebench.com, tbench.ai / harbor-framework/terminal-bench, and official vendor reports. ProgramBench scores evaluated by official `programbench eval` (v6 cleanroom).",
        ha="center",
        va="bottom",
        fontsize=8.0,
        color="#64748B",
        linespacing=1.35,
    )

    plt.subplots_adjust(top=0.81, bottom=0.145, left=0.145, right=0.985)
    out = ASSETS / "benchmark-comparison.png"
    fig.savefig(out, dpi=240)
    plt.close(fig)
    return out


if __name__ == "__main__":
    p = render_benchmark_comparison()
    print("Generated:", p)
