#!/usr/bin/env python3
"""Bar chart: functional module groups documented per audited source."""
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt

plt.rcParams["axes.unicode_minus"] = False

ACCENT = "#1B6B7A"   # DM-1 table accent (darkened cyan for white pages)
GRID = "#E0E0E0"
TEXT = "#333333"

sources = ["UTech ERP\n(repo: 38 API route modules)", "ERPNext\n(repo: 21 app modules)", "Mapsoft ERP\n(live: 13 menu module groups)"]
values = [38, 21, 13]

fig, ax = plt.subplots(figsize=(10, 5.2))
bars = ax.bar(sources, values, color=[ACCENT, "#3D8E9E", "#6FB3BF"], width=0.55, edgecolor="white")

for bar, val in zip(bars, values):
    ax.text(bar.get_x() + bar.get_width() / 2, bar.get_height() + max(values) * 0.02,
            str(val), ha="center", va="bottom", fontsize=12, color=TEXT, fontweight="bold")

ax.set_title("Functional module groups documented per audited source", fontsize=14, pad=15, color=TEXT)
ax.set_ylabel("Count of documented functional groups", fontsize=11, color=TEXT)
ax.set_ylim(0, 44)
ax.tick_params(axis="x", labelsize=10)
ax.spines[["top", "right"]].set_visible(False)
ax.grid(axis="y", alpha=0.35, color=GRID)

fig.savefig("/home/z/my-project/audit-evidence/module-coverage.png", dpi=200,
            bbox_inches="tight", pad_inches=0.1, facecolor="white", edgecolor="none")
plt.close(fig)
print("chart saved")
