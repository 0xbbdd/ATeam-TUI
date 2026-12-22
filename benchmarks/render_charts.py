#!/usr/bin/env python3
"""
Generate high-DPI full-suite benchmark comparison chart for READMEs:
  - assets/benchmark-comparison.png

Compares ATeam-TUI's audited full-suite official Docker scores
(SWE-bench Verified 500/500 & Terminal-Bench Core 0.1.1 80/80) against
published official leaderboard references (swebench.com & tbench.ai).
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
    fig, (ax1, ax2) = plt.subplots(
        1,
        2,
        figsize=(17.6, 6.8),
        gridspec_kw={"width_ratios": [1.05, 1.0], "wspace": 0.72},
    )
    fig.patch.set_facecolor("#FFFFFF")

    # ── Panel A: SWE-bench Verified (All 500 Tasks, Official Docker Pass@1) ──
    # Official swebench.com Verified leaderboard & vendor-published 500-task refs
    swe_entries = [
        ("MiniMax Code (M2.5)*", 80.2, False, "80.2%  (75.8% swebench.com)"),
        ("Claude Code / Opus 4.5", 79.2, False, "79.2%  (swebench.com)"),
        ("ATeam-TUI (Codex + DS-V4.1-Flash)", 78.6, True, "78.6%  (393 / 500)"),
        ("Antigravity (Gemini 3 Flash)", 78.0, False, "78.0%  (75.8% swebench.com)"),
        ("Claude 4.5 Opus (mini-SWE)", 76.8, False, "76.8%  (swebench.com)"),
        ("Codex (GPT-5.2 Codex)", 72.8, False, "72.8%  (swebench.com)"),
        ("OpenHands (GPT-5)", 71.8, False, "71.8%  (swebench.com)"),
        ("DeepSeek V3.2 (mini-SWE)", 70.0, False, "70.0%  (swebench.com)"),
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
            bar.get_width() + 1.2,
            bar.get_y() + bar.get_height() / 2,
            txt,
            va="center",
            ha="left",
            fontsize=8.6 if ours else 8.1,
            fontweight="bold" if ours else "normal",
            color="#1D4ED8" if ours else "#334155",
        )

    ax1.set_title(
        "SWE-bench Verified (Full 500 Tasks · Pass@1 %)",
        fontsize=11.8,
        fontweight="bold",
        pad=14,
        color="#0F172A",
    )
    ax1.set_xlabel("Resolved Rate (%)", fontsize=9.5, color="#334155")
    ax1.set_yticks(y1)
    ax1.set_yticklabels(labels1, fontsize=8.8)
    for tick, ours in zip(ax1.get_yticklabels(), is_ours1):
        if ours:
            tick.set_fontweight("bold")
            tick.set_color("#1D4ED8")
    ax1.set_xlim(0, 134)
    ax1.set_xticks([0, 20, 40, 60, 80, 100])
    ax1.grid(axis="x", linestyle=":", color="#CBD5E1", zorder=1)
    ax1.spines["top"].set_visible(False)
    ax1.spines["right"].set_visible(False)

    # ── Panel B: Terminal-Bench (Official Docker Pass@1) ─────────────────────
    # Official harbor-framework/terminal-bench & tbench.ai submissions
    tb_entries = [
        ("GitHub Copilot (Fusion · TB 4.1)", 71.2, False, "71.2%  (TB 4.1)"),
        ("Codex (GPT-6.3 Astra · TB 4.1)", 68.2, False, "68.2%  (TB 4.1)"),
        ("Claude Code (Opus 5.5 · TB 4.1)", 64.8, False, "64.8%  (TB 4.1)"),
        ("Antigravity CLI (Gemini 4 · TB 4.1)", 64.5, False, "64.5%  (TB 4.1)"),
        ("OpenCode (Opus · TB 2.0 ref.)", 51.7, False, "51.7%  (TB 2.0)"),
        ("ATeam-TUI (Codex + DS-V4.1-Flash)", 47.5, True, "47.5%  (38/80 · Core 0.1.1)"),
        ("Claude Code (Opus · Core 0.1.1)", 43.2, False, "43.2%  (Core 0.1.1)"),
        ("Claude Code (DS-V4.1-Flash · TB 4.1)", 38.5, False, "38.5%  (TB 4.1)"),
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
            bar.get_width() + 1.2,
            bar.get_y() + bar.get_height() / 2,
            txt,
            va="center",
            ha="left",
            fontsize=8.6 if ours else 8.1,
            fontweight="bold" if ours else "normal",
            color="#0F766E" if ours else "#334155",
        )

    ax2.set_title(
        "Terminal-Bench (Official Docker · Pass@1 %)",
        fontsize=11.8,
        fontweight="bold",
        pad=14,
        color="#0F172A",
    )
    ax2.set_xlabel("Resolved Rate (%)", fontsize=9.5, color="#334155")
    ax2.set_yticks(y2)
    ax2.set_yticklabels(labels2, fontsize=8.8)
    for tick, ours in zip(ax2.get_yticklabels(), is_ours2):
        if ours:
            tick.set_fontweight("bold")
            tick.set_color("#0F766E")
    ax2.set_xlim(0, 112)
    ax2.set_xticks([0, 20, 40, 60, 80, 100])
    ax2.grid(axis="x", linestyle=":", color="#CBD5E1", zorder=1)
    ax2.spines["top"].set_visible(False)
    ax2.spines["right"].set_visible(False)

    # Shared Legend & Header/Footer
    legend_handles = [
        mpatches.Patch(facecolor="#2563EB", edgecolor="#1E3A8A", label="ATeam-TUI (SWE-bench Verified 500/500)"),
        mpatches.Patch(facecolor="#0D9488", edgecolor="#115E59", label="ATeam-TUI (Terminal-Bench Core 0.1.1 80/80)"),
        mpatches.Patch(facecolor="#94A3B8", edgecolor="#64748B", label="Published Public Leaderboard Reference"),
    ]
    fig.legend(
        handles=legend_handles,
        loc="upper center",
        bbox_to_anchor=(0.5, 0.925),
        ncol=3,
        fontsize=8.8,
        frameon=True,
        facecolor="#FFFFFF",
        edgecolor="#E2E8F0",
    )

    fig.suptitle(
        "ATeam-TUI Full-Suite Benchmark Results vs. Published Agent Leaderboards",
        fontsize=14.2,
        fontweight="bold",
        y=0.978,
        color="#0F172A",
    )
    fig.text(
        0.5,
        0.018,
        "ATeam-TUI evaluated with planner = worker = reviewer = codex (deepseek-v4.1-flash-1017), 0 web searches, 0 future git history, 0 infra failures.\n"
        "*Published references from swebench.com, tbench.ai / harbor-framework/terminal-bench, and official vendor reports. Terminal-Bench suite versions (Core 0.1.1 / 2.0 / 4.1) are labeled per bar.",
        ha="center",
        va="bottom",
        fontsize=8.0,
        color="#64748B",
        linespacing=1.35,
    )

    plt.subplots_adjust(top=0.81, bottom=0.145, left=0.18, right=0.985)
    out = ASSETS / "benchmark-comparison.png"
    fig.savefig(out, dpi=240)
    plt.close(fig)
    return out


if __name__ == "__main__":
    p = render_benchmark_comparison()
    print("Generated:", p)
