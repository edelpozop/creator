<!--
Copyright 2018-2026 CREATOR Team.

This file is part of CREATOR.

CREATOR is free software: you can redistribute it and/or modify
it under the terms of the GNU Lesser General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

CREATOR is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU Lesser General Public License for more details.

You should have received a copy of the GNU Lesser General Public License
along with CREATOR.  If not, see <http://www.gnu.org/licenses/>.
-->
<script lang="ts">
import { defineComponent, type PropType } from "vue";
import { stats, type Stat } from "@/core/executor/stats.mts";
import { status } from "@/core/core.mjs";
import { getPipelineSnapshot, type PipelineCounters } from "@/core/executor/pipeline.mts";
import { coreEvents } from "../../../core/events.mts";

export default defineComponent({
  props: {
    dark: { type: Boolean, required: true },
    representation: { type: String, required: true },
    type: { type: String, required: true },
    showSummary: { type: Boolean, default: true },
    showInstructionStats: { type: Boolean, default: true },
    showPipelineStats: { type: Boolean, default: true },
    /** "grid": cards side by side; "column": one compact row per metric. */
    summaryLayout: { type: String as PropType<"grid" | "column">, default: "grid" },
  },

  data() {
    return {
      stats: stats as Map<string, Stat>,
      status,
      render: false, // toggle this to trigger reactive recalculation
      currentRepresentation: this.representation, // Local state for toggle
    };
  },

  mounted() {
    // Subscribe to stats update events from core
    coreEvents.on("stats-updated", this.onStatsUpdated);
  },

  beforeUnmount() {
    // Clean up event listener
    coreEvents.off("stats-updated", this.onStatsUpdated);
  },

  computed: {
    // Get all stats as an array for display
    statsArray(): Array<{ type: string; stat: Stat }> {
      // eslint-disable-next-line @typescript-eslint/no-unused-expressions
      this.render; // Create reactive dependency

      // With the pipeline on, count and cycles come from the simulated pipeline:
      // the architecture's clk_cycles is 1 for every instruction, so it says nothing.
      const pipelineStats = this.pipelineStatsByType;

      const arr: Array<{ type: string; stat: Stat }> = [];
      this.stats.forEach((stat, type) => {
        arr.push({
          type,
          stat: pipelineStats
            ? (pipelineStats.get(type) ?? { instructions: 0, cycles: 0 })
            : stat,
        });
      });
      return arr;
    },

    /**
     * Per instruction type: committed instructions and the cycles they spent in the
     * pipeline (IF to WB, stalls included), up to the revealed cycle while stepping.
     * Null when the pipeline is off.
     */
    pipelineStatsByType(): Map<string, Stat> | null {
      if (!this.isPipelineEnabled) return null;
      const snapshot = this.pipelineSnapshot;
      const limit =
        snapshot.phaseSteppingActive && snapshot.revealCycleLimit !== null
          ? snapshot.revealCycleLimit
          : snapshot.counters.totalCycles;

      const byType = new Map<string, Stat>();
      for (const row of snapshot.rows) {
        if (row.flushed || !row.type) continue;
        const cycles = row.timeline.filter((token, idx) => token !== "" && idx < limit).length;
        if (cycles === 0) continue;
        const entry = byType.get(row.type) ?? { instructions: 0, cycles: 0 };
        entry.instructions += 1;
        entry.cycles += cycles;
        byType.set(row.type, entry);
      }
      return byType;
    },

    countTitle(): string {
      return this.isPipelineEnabled
        ? "Instructions of each type that went through the pipeline"
        : "Executed instructions of each type";
    },

    cyclesTitle(): string {
      return this.isPipelineEnabled
        ? "Cycles each type spent in the pipeline, from IF to WB including stalls. " +
            "Instructions overlap, so the sum is larger than the total cycles."
        : "Clock cycles of each type, as defined by the architecture (clk_cycles)";
    },

    // Total instructions executed
    totalInstructions(): number {
      // eslint-disable-next-line @typescript-eslint/no-unused-expressions
      this.render;
      if (this.isPipelineEnabled) {
        // In cycle-step mode, totals are computed only up to the revealed cycle limit.
        const limit =
          this.pipelineSnapshot.phaseSteppingActive &&
          this.pipelineSnapshot.revealCycleLimit !== null
            ? this.pipelineSnapshot.revealCycleLimit
            : this.pipelineSnapshot.counters.totalCycles;

        return this.pipelineSnapshot.rows.filter(row =>
          !row.flushed &&
          row.timeline.some((token, idx) => token !== "" && idx + 1 <= limit),
        ).length;
      }
      return this.status.executedInstructions;
    },

    // Total cycles
    totalCycles(): number {
      // eslint-disable-next-line @typescript-eslint/no-unused-expressions
      this.render;
      if (this.isPipelineEnabled) {
        // Show the currently revealed cycle while phase stepping is active.
        if (
          this.pipelineSnapshot.phaseSteppingActive &&
          this.pipelineSnapshot.revealCycleLimit !== null
        ) {
          return this.pipelineSnapshot.revealCycleLimit;
        }
        return this.pipelineSnapshot.counters.totalCycles;
      }
      return this.status.clkCycles;
    },

    // CPI (Cycles Per Instruction)
    cpi(): string {
      // eslint-disable-next-line @typescript-eslint/no-unused-expressions
      this.render;
      if (this.totalInstructions === 0) return "0.00";
      return (this.totalCycles / this.totalInstructions).toFixed(2);
    },

    // IPC (Instructions Per Cycle)
    ipc(): string {
      // eslint-disable-next-line @typescript-eslint/no-unused-expressions
      this.render;
      if (this.totalCycles === 0) return "0.00";
      return (this.totalInstructions / this.totalCycles).toFixed(2);
    },

    // Filter based on type prop
    filteredStats(): Array<{ type: string; stat: Stat }> {
      // Show stats for "instruction_stats" or "instructions" (default)
      if (this.type === "instruction_stats" || this.type === "instructions") {
        return this.statsArray;
      }
      return this.statsArray; // Default to showing all stats
    },

    // Display value based on current representation
    displayValue(): (stat: Stat) => number {
      return (stat: Stat) => {
        // Use local state for representation
        if (this.currentRepresentation === "cycles") {
          return stat.cycles;
        }
        // Default to instructions
        return stat.instructions;
      };
    },

    // Get max value for progress bar calculation
    maxValue(): number {
      if (this.filteredStats.length === 0) return 1;

      const values = this.filteredStats.map(item =>
        this.displayValue(item.stat),
      );
      const max = Math.max(...values);
      return max > 0 ? max : 1;
    },

    pipelineSnapshot() {
      // eslint-disable-next-line @typescript-eslint/no-unused-expressions
      this.render;
      return getPipelineSnapshot();
    },

    isPipelineEnabled(): boolean {
      return this.pipelineSnapshot.enabled;
    },

    pipelineCounters(): PipelineCounters {
      return this.pipelineSnapshot.counters;
    },

    pipelineStatRows(): { label: string; value: number; title?: string }[] {
      const c = this.pipelineCounters;
      return [
        { label: "Stalls (total)", value: c.stallsTotal, title: "RAW + structural + control" },
        { label: "Stalls RAW", value: c.stallsRAW },
        { label: "Stalls structural", value: c.stallsStructural },
        { label: "Stalls control", value: c.stallsControl, title: "Cycles lost to branches and jumps" },
        { label: "RAW dependencies", value: c.hazardRAW },
        { label: "WAR dependencies", value: c.hazardWAR, title: "Reported only: no stall in an in-order pipeline" },
        { label: "WAW dependencies", value: c.hazardWAW, title: "Reported only: no stall in an in-order pipeline" },
        { label: "Forwarding uses", value: c.forwardingUses, title: "Operands taken from the bypass network" },
        { label: "Branches (total)", value: c.branchTotal },
        { label: "Branches taken", value: c.branchTaken },
        { label: "Branch mispredicts", value: c.branchPredictWrong },
        { label: "Jumps", value: c.jumpTotal },
        { label: "Control penalty cycles", value: c.branchPenaltyCycles },
        { label: "Flushed instructions", value: c.flushCount },
      ];
    },
  },

  methods: {
    onStatsUpdated() {
      this.refresh();
    },

    refresh() {
      // Toggle to trigger computed property recalculation
      this.render = !this.render;
    },

    // Calculate percentage for progress bar
    getPercentage(value: number): number {
      if (this.maxValue === 0) return 0;
      return (value / this.maxValue) * 100;
    },

    // Format large numbers with commas
    formatNumber(num: number): string {
      return num.toLocaleString();
    },

    // Toggle between instructions and cycles
    setRepresentation(value: string) {
      this.currentRepresentation = value;
    },
  },
});
</script>

<template>
  <div class="stats-container">
    <div class="stats-content">
      <!-- Summary Section -->
      <div
        v-if="showSummary"
        class="stats-summary"
        :class="{ 'summary-column': summaryLayout === 'column' }"
      >
        <div class="summary-card">
          <div class="summary-label">Total Instructions</div>

          <div class="summary-value">{{ formatNumber(totalInstructions) }}</div>
        </div>

        <div class="summary-card">
          <div class="summary-label">Total Cycles</div>

          <div class="summary-value">{{ formatNumber(totalCycles) }}</div>
        </div>

        <div class="summary-card">
          <div class="summary-label">CPI</div>

          <div class="summary-value">{{ cpi }}</div>
        </div>

        <div class="summary-card">
          <div class="summary-label">IPC</div>

          <div class="summary-value">{{ ipc }}</div>
        </div>
      </div>

      <!-- Instruction Type Statistics -->
      <div v-if="showInstructionStats" class="stats-section">
        <div class="section-header">
          <h6 class="section-title">Instruction Statistics</h6>

          <div class="view-toggle">
            <button
              class="toggle-btn"
              :class="{ active: currentRepresentation === 'instructions' }"
              :title="countTitle"
              @click="setRepresentation('instructions')"
            >
              Count
            </button>
            <button
              class="toggle-btn"
              :class="{ active: currentRepresentation === 'cycles' }"
              :title="cyclesTitle"
              @click="setRepresentation('cycles')"
            >
              Cycles
            </button>
          </div>
        </div>

        <div class="stats-list">
          <div v-for="item in filteredStats" :key="item.type" class="stat-item">
            <div class="stat-info">
              <div class="stat-name">{{ item.type }}</div>

              <div class="stat-value">
                {{ formatNumber(displayValue(item.stat)) }}
              </div>
            </div>

            <div class="stat-bar-container">
              <div
                class="stat-bar"
                :style="{ width: getPercentage(displayValue(item.stat)) + '%' }"
              ></div>
            </div>
          </div>
        </div>
      </div>

      <div v-if="showPipelineStats" class="stats-section">
        <div class="section-header">
          <h6 class="section-title">Pipeline Statistics</h6>
        </div>

        <div class="stats-list">
          <div v-for="stat in pipelineStatRows" :key="stat.label" class="stat-item" :title="stat.title">
            <div class="stat-info"><div class="stat-name">{{ stat.label }}</div><div class="stat-value">{{ formatNumber(stat.value) }}</div></div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style lang="scss" scoped>
.stats-container {
  height: 100%;
  width: 100%;
  overflow-y: auto;
  overflow-x: hidden;
  scrollbar-width: thin;
  scrollbar-color: rgba(139, 148, 158, 0.3) transparent;
  padding: 8px;
}

.stats-container::-webkit-scrollbar {
  width: 8px;
}

.stats-container::-webkit-scrollbar-track {
  background: transparent;
}

.stats-container::-webkit-scrollbar-thumb {
  background-color: rgba(139, 148, 158, 0.3);
  border-radius: 4px;
}

.stats-container::-webkit-scrollbar-thumb:hover {
  background-color: rgba(139, 148, 158, 0.5);
}

.stats-content {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

/* Summary Cards */
.stats-summary {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(120px, 1fr));
  gap: 6px;
}

.summary-card {
  padding: 8px 10px;
  border-radius: 6px;
  background-color: rgba(var(--bs-secondary-rgb), 0.08);
  border: 1px solid rgba(0, 0, 0, 0.1);
  transition: all 150ms cubic-bezier(0.25, 0.46, 0.45, 0.94);
}

.summary-label {
  font-size: 0.65rem;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: rgba(var(--bs-body-color-rgb), 0.7);
  margin-bottom: 3px;
}

.summary-value {
  font-size: 1.125rem;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  font-family:
    ui-monospace, "SF Mono", "Cascadia Code", "Source Code Pro", Menlo,
    Consolas, "DejaVu Sans Mono", monospace;
  color: rgba(var(--bs-body-color-rgb), 1);
}

/* Single column: label and value on one line, to save space */
.stats-summary.summary-column {
  grid-template-columns: 1fr;
  gap: 4px;

  .summary-card {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 0.5rem;
    padding: 5px 9px;
  }

  .summary-label {
    margin-bottom: 0;
  }

  .summary-value {
    font-size: 1rem;
  }
}

/* Stats Section */
.stats-section {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.section-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding-bottom: 4px;
  border-bottom: 1px solid rgba(0, 0, 0, 0.1);
}

.section-title {
  margin: 0;
  font-size: 0.75rem;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: rgba(var(--bs-body-color-rgb), 0.8);
}

.view-toggle {
  display: flex;
  gap: 4px;
  background-color: rgba(var(--bs-secondary-rgb), 0.1);
  padding: 2px;
  border-radius: 6px;
}

.toggle-btn {
  padding: 4px 12px;
  border: none;
  background: transparent;
  color: rgba(var(--bs-body-color-rgb), 0.7);
  font-size: 0.75rem;
  font-weight: 600;
  border-radius: 4px;
  cursor: pointer;
  transition: all 150ms cubic-bezier(0.25, 0.46, 0.45, 0.94);
  user-select: none;
}

.toggle-btn:hover:not(:disabled) {
  background-color: rgba(var(--bs-primary-rgb), 0.1);
  color: rgba(var(--bs-body-color-rgb), 1);
}

.toggle-btn.active {
  background-color: rgba(var(--bs-primary-rgb), 0.15);
  color: rgba(var(--bs-primary-rgb), 1);
  font-weight: 700;
}

.toggle-btn:disabled {
  cursor: not-allowed;
  opacity: 0.5;
}

/* Stats List */
.stats-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.stat-item {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 6px 8px;
  border-radius: 4px;
  background-color: rgba(var(--bs-light-rgb), 0.3);
  border: 1px solid rgba(0, 0, 0, 0.08);
  transition: all 150ms cubic-bezier(0.25, 0.46, 0.45, 0.94);
}

.stat-item:hover {
  background-color: rgba(var(--bs-light-rgb), 0.5);
  border-color: rgba(0, 0, 0, 0.12);
}

.stat-info {
  display: flex;
  justify-content: space-between;
  align-items: center;
}

.stat-name {
  font-size: 0.8rem;
  font-weight: 600;
  color: rgba(var(--bs-body-color-rgb), 0.9);
}

.stat-value {
  font-size: 0.8rem;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  font-family:
    ui-monospace, "SF Mono", "Cascadia Code", "Source Code Pro", Menlo,
    Consolas, "DejaVu Sans Mono", monospace;
  color: rgba(var(--bs-primary-rgb), 1);
}

.stat-bar-container {
  width: 100%;
  height: 4px;
  background-color: rgba(var(--bs-secondary-rgb), 0.15);
  border-radius: 2px;
  overflow: hidden;
}

.stat-bar {
  height: 100%;
  background: linear-gradient(
    90deg,
    rgba(var(--bs-primary-rgb), 0.8) 0%,
    rgba(var(--bs-primary-rgb), 1) 100%
  );
  border-radius: 2px;
  transition: width 300ms cubic-bezier(0.25, 0.46, 0.45, 0.94);
}

/* Dark mode adjustments */
[data-bs-theme="dark"] {
  .summary-card {
    background-color: rgba(255, 255, 255, 0.05);
    border-color: rgba(255, 255, 255, 0.1);
  }

  .summary-card:hover {
    background-color: rgba(255, 255, 255, 0.08);
  }

  .summary-label {
    color: rgba(255, 255, 255, 0.7);
  }

  .summary-value {
    color: rgba(255, 255, 255, 1);
  }

  .section-header {
    border-bottom-color: rgba(255, 255, 255, 0.1);
  }

  .section-title {
    color: rgba(255, 255, 255, 0.8);
  }

  .view-toggle {
    background-color: rgba(255, 255, 255, 0.05);
  }

  .toggle-btn {
    color: rgba(255, 255, 255, 0.7);
  }

  .toggle-btn:hover:not(:disabled) {
    background-color: rgba(var(--bs-primary-rgb), 0.15);
    color: rgba(255, 255, 255, 1);
  }

  .stat-item {
    background-color: rgba(0, 0, 0, 0.2);
    border-color: rgba(255, 255, 255, 0.08);
  }

  .stat-item:hover {
    background-color: rgba(0, 0, 0, 0.3);
    border-color: rgba(255, 255, 255, 0.12);
  }

  .stat-name {
    color: rgba(255, 255, 255, 0.9);
  }

  .stat-bar-container {
    background-color: rgba(255, 255, 255, 0.1);
  }
}

/* Responsive adjustments */
@media (max-width: 767px) {
  .stats-container {
    padding: 6px;
  }

  .stats-summary {
    grid-template-columns: repeat(2, 1fr);
  }

  .summary-card {
    padding: 6px 8px;
  }

  .summary-value {
    font-size: 1rem;
  }

  .section-header {
    flex-direction: column;
    gap: 4px;
    align-items: flex-start;
  }
}
</style>
