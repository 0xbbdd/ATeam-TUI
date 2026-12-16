#!/usr/bin/env python3
"""
Generate high-DPI benchmark & mainstream agent comparison charts for READMEs:
  - assets/benchmark-results.png
  - assets/agent-comparison.png
"""

from __future__ import annotations

from pathlib import Path

import matplotlib.pyplot as plt
import matplotlib.patches as mpatches
import numpy as np


ROOT = Path(__file__).resolve().parents[1]
ASSETS = ROOT / "assets"
ASSETS.mkdir(parents=True, exist_ok=True)

# Global typography & crisp styling
plt.rcParams.update(
    {
        "font.family": "DejaVu Sans",
        "axes.edgecolor": "#CBD5E1",
        "axes.linewidth": 0.9,
        "xtick.color": "#334155",
        "ytick.color": "#334155",
        "text.color": "#0F172A",
        "figure.facecolor": "#FFFFFF",
        "axes.facecolor": "#F8FAFC",
    }
)


def render_benchmark_results() -> Path:
    fig, (ax1, ax2) = plt.subplots(
        1,
        2,
        figsize=(14.5, 5.8),
        gridspec_kw={"width_ratios": [1.05, 1.15], "wspace": 0.30},
    )
    fig.patch.set_facecolor("#FFFFFF")

    # ── Panel A: SWE-bench Verified Latest Results (3-Instance Pilot) ────────
    instances = [
        "astropy-12907\n(separable.py)",
        "astropy-13033\n(timeseries/core.py)",
        "astropy-13236\n(table/table.py)",
        "Average\n(3-Task Pilot)",
    ]
    swe_times = [410.5, 367.3, 363.4, 380.4]
    swe_tools = ["37 tools · 3.3KB", "57 tools · 4.4KB", "57 tools · 6.3KB", "50.3 avg tools"]
    bar_colors = ["#2563EB", "#2563EB", "#2563EB", "#1E40AF"]

    x = np.arange(len(instances))
    bars_swe = ax1.bar(
        x,
        swe_times,
        width=0.52,
        color=bar_colors,
        edgecolor="#1E3A8A",
        linewidth=0.9,
        zorder=3,
    )

    for bar, sec, meta in zip(bars_swe, swe_times, swe_tools):
        ax1.text(
            bar.get_x() + bar.get_width() / 2,
            bar.get_height() + 10,
            f"{sec:.1f}s\n{meta}\nGold-Match ✓",
            ha="center",
            va="bottom",
            fontsize=8.0,
            fontweight="bold",
            color="#1D4ED8",
            linespacing=1.25,
        )

    ax1.set_title(
        "SWE-bench Verified Pilot (3 / 3 Completed · 3 / 3 Gold-Match)",
        fontsize=11.3,
        fontweight="bold",
        pad=14,
        color="#0F172A",
    )
    ax1.set_ylabel("Wall-Clock Latency (seconds)", fontsize=9.5, color="#334155")
    ax1.set_xticks(x)
    ax1.set_xticklabels(instances, fontsize=8.5)
    ax1.set_ylim(0, 560)
    ax1.grid(axis="y", linestyle=":", color="#CBD5E1", zorder=1)
    ax1.spines["top"].set_visible(False)
    ax1.spines["right"].set_visible(False)
    ax1.legend(
        handles=[
            mpatches.Patch(color="#2563EB", label="Per-instance completion (100% completed, 1 plan task)"),
            mpatches.Patch(color="#1E40AF", label="Pilot average (380.4s · 50.3 unique tools)"),
        ],
        loc="upper right",
        fontsize=8.0,
        frameon=True,
        facecolor="#FFFFFF",
        edgecolor="#E2E8F0",
    )

    # ── Panel B: Terminal-Bench Core 0.1.1 Per-Task Breakdown ────────────────
    tb_tasks = [
        "hello-world\n[Easy · file-ops]",
        "csv-to-parquet\n[Easy · data-sci]",
        "heterogeneous-dates\n[Medium · file-ops]",
        "sqlite-db-truncate\n[Medium · debug]",
        "org-json-generator\n[Hard · file-ops]",
    ]
    tb_times = [41.9, 69.8, 88.2, 150.6, 142.5]
    tb_tools = [4, 9, 11, 14, 15]
    tb_colors = ["#10B981", "#10B981", "#F59E0B", "#F59E0B", "#7C3AED"]

    y = np.arange(len(tb_tasks))[::-1]
    bars_tb = ax2.barh(
        y,
        tb_times,
        height=0.56,
        color=tb_colors,
        edgecolor="#334155",
        linewidth=0.6,
        alpha=0.92,
        zorder=3,
    )

    for bar, sec, tools in zip(bars_tb, tb_times, tb_tools):
        ax2.text(
            bar.get_width() + 4,
            bar.get_y() + bar.get_height() / 2,
            f"{sec:.1f}s  ·  {tools} tools  ·  PASS ✓",
            va="center",
            ha="left",
            fontsize=8.5,
            fontweight="bold",
            color="#0F172A",
        )

    ax2.set_title(
        "Terminal-Bench Core 0.1.1 (5 / 5 = 100% Official pytest PASS)",
        fontsize=11.5,
        fontweight="bold",
        pad=14,
        color="#0F172A",
    )
    ax2.set_xlabel("Wall-Clock Latency (seconds) · Avg 98.6s · Avg 10.6 unique tools", fontsize=9.2, color="#334155")
    ax2.set_yticks(y)
    ax2.set_yticklabels(tb_tasks, fontsize=8.6)
    ax2.set_xlim(0, 260)
    ax2.grid(axis="x", linestyle=":", color="#CBD5E1", zorder=1)
    ax2.spines["top"].set_visible(False)
    ax2.spines["right"].set_visible(False)

    legend_handles = [
        mpatches.Patch(color="#10B981", label="Easy (2/2 PASS)"),
        mpatches.Patch(color="#F59E0B", label="Medium (2/2 PASS)"),
        mpatches.Patch(color="#7C3AED", label="Hard (1/1 PASS)"),
    ]
    ax2.legend(
        handles=legend_handles,
        loc="upper right",
        fontsize=8.3,
        frameon=True,
        facecolor="#FFFFFF",
        edgecolor="#E2E8F0",
    )

    fig.suptitle(
        "ATeam-TUI Headless Benchmark Evaluation  (Planner: agy  →  Worker & Reviewer: codex)",
        fontsize=13.5,
        fontweight="bold",
        y=0.98,
        color="#0F172A",
    )
    fig.text(
        0.5,
        0.015,
        "Measured via `ateam run --workspace shared --permission allow --trace <jsonl>` (ephemeral per-task isolation, 100% completion across both pilot suites).",
        ha="center",
        fontsize=8.2,
        color="#64748B",
    )

    plt.subplots_adjust(top=0.84, bottom=0.15, left=0.07, right=0.97)
    out = ASSETS / "benchmark-results.png"
    fig.savefig(out, dpi=220)
    plt.close(fig)
    return out


def render_agent_comparison() -> Path:
    fig, (ax1, ax2) = plt.subplots(
        1,
        2,
        figsize=(16.6, 6.7),
        gridspec_kw={"width_ratios": [1.08, 1.15], "wspace": 0.62},
    )
    fig.patch.set_facecolor("#FFFFFF")

    # ── Panel A: Mainstream Agents Benchmark Reference vs. ATeam-TUI Pilot ──
    agents = [
        "OpenHands\n(Public Ref.)",
        "Terminus /\nmini-SWE-agent",
        "Claude Code\n(Public Ref.)",
        "Codex CLI\n(Public Ref.)",
        "ATeam-TUI*\n(Pilot Subset)",
    ]
    # Published full-leaderboard reference snapshots (Terminal-Bench & SWE-bench Verified)
    # alongside ATeam-TUI's clearly labeled Pilot Subset (n=5 TB / n=3 SWE-bench).
    tb_scores = [51.9, 57.0, 65.8, 68.2, 100.0]
    swe_scores = [71.0, 75.0, 80.0, 78.0, 100.0]

    x = np.arange(len(agents))
    w = 0.35

    bars_tb = ax1.bar(
        x - w / 2,
        tb_scores,
        width=w,
        color=["#60A5FA", "#60A5FA", "#60A5FA", "#60A5FA", "#2563EB"],
        edgecolor="#1E40AF",
        linewidth=0.8,
        label="Terminal-Bench (Published Full* / ATeam Pilot n=5)",
        zorder=3,
    )
    bars_swe = ax1.bar(
        x + w / 2,
        swe_scores,
        width=w,
        color=["#A78BFA", "#A78BFA", "#A78BFA", "#A78BFA", "#7C3AED"],
        edgecolor="#5B21B6",
        linewidth=0.8,
        label="SWE-bench Verified (Published Full* / ATeam Pilot n=3)",
        zorder=3,
    )

    # Distinct diagonal hatch on ATeam-TUI pilot bars so readers immediately see pilot vs full leaderboard
    bars_tb[-1].set_hatch("//")
    bars_swe[-1].set_hatch("//")
    bars_tb[-1].set_edgecolor("#FFFFFF")
    bars_swe[-1].set_edgecolor("#FFFFFF")

    for i, (b_tb, b_swe) in enumerate(zip(bars_tb, bars_swe)):
        is_pilot = i == len(agents) - 1
        tb_label = "5/5*\n100%" if is_pilot else f"{b_tb.get_height():.1f}%"
        swe_label = "3/3*\n100%" if is_pilot else f"{b_swe.get_height():.0f}%"
        ax1.text(
            b_tb.get_x() + b_tb.get_width() / 2 - (0.04 if is_pilot else 0.0),
            b_tb.get_height() + 1.8,
            tb_label,
            ha="center",
            va="bottom",
            fontsize=7.7,
            fontweight="bold" if is_pilot else "normal",
            color="#1D4ED8" if is_pilot else "#334155",
        )
        ax1.text(
            b_swe.get_x() + b_swe.get_width() / 2 + (0.04 if is_pilot else 0.0),
            b_swe.get_height() + 1.8,
            swe_label,
            ha="center",
            va="bottom",
            fontsize=7.7,
            fontweight="bold" if is_pilot else "normal",
            color="#6D28D9" if is_pilot else "#334155",
        )

    # Vertical divider separating published full-suite references from ATeam-TUI pilot
    ax1.axvline(3.5, color="#94A3B8", linestyle="--", linewidth=1.1, zorder=2)
    ax1.text(
        1.5,
        125,
        "Published Full-Suite References",
        ha="center",
        va="center",
        fontsize=8.2,
        color="#475569",
        bbox=dict(boxstyle="round,pad=0.28", facecolor="#F1F5F9", edgecolor="#CBD5E1"),
    )
    ax1.text(
        4.0,
        125,
        "Pilot*",
        ha="center",
        va="center",
        fontsize=8.2,
        fontweight="bold",
        color="#1D4ED8",
        bbox=dict(boxstyle="round,pad=0.28", facecolor="#DBEAFE", edgecolor="#93C5FD"),
    )

    ax1.set_title(
        "Benchmark Landscape (Reference Leaderboards vs. Pilot)",
        fontsize=11.3,
        fontweight="bold",
        pad=14,
    )
    ax1.set_ylabel("Resolution / Pass Rate (%)", fontsize=9.5, color="#334155")
    ax1.set_xticks(x)
    ax1.set_xticklabels(agents, fontsize=8.3)
    ax1.set_ylim(0, 136)
    ax1.grid(axis="y", linestyle=":", color="#CBD5E1", zorder=1)
    ax1.spines["top"].set_visible(False)
    ax1.spines["right"].set_visible(False)
    ax1.legend(
        loc="upper left",
        bbox_to_anchor=(0.01, 0.85),
        fontsize=7.6,
        frameon=True,
        facecolor="#FFFFFF",
        edgecolor="#E2E8F0",
    )

    # ── Panel B: Mainstream Agent Architecture & Capability Matrix ───────────
    capabilities = [
        "Planner→Worker→Reviewer DAG",
        "Multi-Harness ACP v1/v2 Routing",
        "Live Steer / Queue / /btw Observer",
        "Task Group & Worker Direct Chat",
        "Integrated TUI Docks (Sess/Files/Term)",
        "Hot-Pluggable Plugins + Web UI",
        "Cross-Session Memory & /compact",
        "Headless CLI + JSONL Trace Export",
    ]
    col_names = ["ATeam-TUI", "Claude Code", "Codex CLI", "OpenHands", "mini-SWE"]
    # 2 = Native full support, 1 = Partial / experimental, 0 = Not built-in
    matrix = np.array(
        [
            [2, 1, 1, 1, 0],  # Planner->Worker->Reviewer DAG
            [2, 0, 0, 1, 0],  # Multi-Harness ACP v1/v2
            [2, 1, 1, 1, 0],  # Live Steer / Queue / /btw
            [2, 1, 0, 1, 0],  # Task Group & Worker Direct Chat
            [2, 1, 1, 2, 0],  # Integrated Workbench UI/Docks
            [2, 1, 1, 2, 0],  # Hot-Pluggable Plugins + Web UI
            [2, 2, 1, 1, 0],  # Cross-Session Memory & /compact
            [2, 2, 2, 2, 2],  # Headless CLI + Trace Export
        ]
    )

    ax2.set_facecolor("#FFFFFF")
    n_rows, n_cols = matrix.shape
    for r in range(n_rows):
        row_bg = "#F8FAFC" if r % 2 == 0 else "#FFFFFF"
        ax2.add_patch(
            mpatches.Rectangle(
                (-0.5, r - 0.5),
                n_cols,
                1.0,
                facecolor=row_bg,
                edgecolor="none",
                zorder=0,
            )
        )
    # Highlight ATeam-TUI column softly
    ax2.add_patch(
        mpatches.Rectangle(
            (-0.5, -0.5),
            1.0,
            n_rows,
            facecolor="#EFF6FF",
            edgecolor="#BFDBFE",
            linewidth=1.0,
            zorder=1,
        )
    )

    symbols = {
        2: ("●", "#10B981", 15),
        1: ("◐", "#F59E0B", 14),
        0: ("—", "#CBD5E1", 13),
    }
    for r in range(n_rows):
        for c in range(n_cols):
            val = matrix[r, c]
            sym, color, size = symbols[int(val)]
            ax2.text(
                c,
                r,
                sym,
                ha="center",
                va="center",
                fontsize=size,
                color=color,
                fontweight="bold",
                zorder=3,
            )

    ax2.set_xlim(-0.5, n_cols - 0.5)
    ax2.set_ylim(n_rows - 0.5, -0.5)
    ax2.set_xticks(range(n_cols))
    ax2.set_xticklabels(col_names, fontsize=8.6, fontweight="bold")
    ax2.xaxis.tick_top()
    ax2.set_yticks(range(n_rows))
    ax2.set_yticklabels(capabilities, fontsize=8.4)
    ax2.tick_params(length=0)
    for spine in ax2.spines.values():
        spine.set_color("#E2E8F0")

    ax2.set_title(
        "Agent Workbench & Orchestration Capability Matrix",
        fontsize=11.3,
        fontweight="bold",
        pad=26,
    )
    ax2.text(
        2.0,
        n_rows + 0.05,
        "● Native / Full     ◐ Partial / Single-Harness     — Not Built-in",
        ha="center",
        va="top",
        fontsize=8.2,
        color="#475569",
    )

    fig.suptitle(
        "ATeam-TUI vs. Mainstream CLI & Coding Agents — Benchmarks & Capabilities",
        fontsize=13.5,
        fontweight="bold",
        y=0.98,
        color="#0F172A",
    )
    fig.text(
        0.5,
        0.02,
        "*Transparency Note: Reference bars show published full-leaderboard snapshots (tbench.ai & swebench.com).\n"
        "ATeam-TUI hatched bars reflect pilot subsets (n=5 Terminal-Bench Core 0.1.1 official pytest PASS; n=3 SWE-bench Verified gold-matching patches) and are NOT full-suite scores.",
        ha="center",
        va="bottom",
        fontsize=8.0,
        color="#64748B",
        linespacing=1.35,
    )

    plt.subplots_adjust(top=0.81, bottom=0.16, left=0.055, right=0.98)
    out = ASSETS / "agent-comparison.png"
    fig.savefig(out, dpi=220)
    plt.close(fig)
    return out


if __name__ == "__main__":
    p1 = render_benchmark_results()
    p2 = render_agent_comparison()
    print("Generated:", p1)
    print("Generated:", p2)
