<script lang="ts">
import { defineComponent, type PropType } from "vue";

import type { StackFrame } from "@/core/memory/StackTracker.mjs";
import { architecture } from "@/core/core.mjs";
import { getPipelineSnapshot, setPipelineConfig } from "@/core/executor/pipeline.mts";
import { onSimulatorChange } from "./simulator/pipelineCycle";

import TableExecution from "./simulator/TableExecution.vue";
import PipelineConfig from "./simulator/PipelineConfig.vue";
import PipelineTimeline from "./simulator/PipelineTimeline.vue";
import PipelineStages from "./simulator/PipelineStages.vue";
import Stats from "./simulator/Stats.vue";

export default defineComponent({
  props: {
    instructions: { type: Array, required: true },
    browser: { type: String, required: true },
    os: { type: String, required: true },
    dark: { type: Boolean, required: true },
    architecture_name: { type: String, required: true },
    data_mode: { type: String, required: true },
    reg_name_representation: { type: String, required: true },
    stat_representation: { type: String, required: true },
    stat_type: { type: String, required: true },
    memory_segment: { type: String, required: true },
    enter: { type: [Boolean, null], required: true },
    display: { type: String, required: true },
    keyboard: { type: String, required: true },
    autoscroll: { type: Boolean, default: false },
    caller_frame: Object as PropType<StackFrame>,
    callee_frame: Object as PropType<StackFrame>,
  },
  components: {
    TableExecution,
    PipelineConfig,
    PipelineTimeline,
    PipelineStages,
    Stats,
  },
  data() {
    return {
      architecture,
      // Controls user/loaded text source for both Instructions and Pipeline panes.
      instructionDisplayMode: "user",
      pipelineEvents: [] as string[],
      unsubscribeEvents: null as (() => void) | null,
    };
  },
  created() {
    // The pipeline is simulated only while the ILP view is open. Runs before the
    // children are set up, so PipelineConfig already reads `enabled: true`.
    setPipelineConfig({ enabled: true });
  },
  mounted() {
    // At most once per frame: Run executes many instructions in a row.
    this.unsubscribeEvents = onSimulatorChange(this.refreshEvents);
    this.refreshEvents();
  },
  beforeUnmount() {
    this.unsubscribeEvents?.();
    setPipelineConfig({ enabled: false });
  },
  methods: {
    refreshEvents() {
      const snapshot = getPipelineSnapshot();
      const limit =
        snapshot.phaseSteppingActive && snapshot.revealCycleLimit !== null
          ? snapshot.revealCycleLimit
          : Infinity;
      // Events are prefixed "C<cycle>:"; hide the ones beyond the revealed cycle.
      this.pipelineEvents = snapshot.events
        .filter(e => Number(/^C(\d+):/.exec(e)?.[1] ?? 0) <= limit)
        .reverse();
    },
    onInstructionDisplayModeChanged(mode: "user" | "loaded") {
      this.instructionDisplayMode = mode;
    },
    async exportIlpPdf() {
      const [{ jsPDF }, autoTableModule] = await Promise.all([
        import("jspdf"),
        import("jspdf-autotable"),
      ]);

      const autoTable = (autoTableModule as any).default;
      const doc = new jsPDF({ unit: "pt", format: "a4" });
      const snapshot = getPipelineSnapshot();
      const instructions = (this.instructions as any[]).filter(
        ins => ins?.visible !== false,
      );
      const rowsById = new Map(
        (snapshot.rows || []).map(row => [row.id, row]),
      );

      const normalizeAddress = (value: unknown): string | null => {
        if (value === null || value === undefined) return null;
        const text = String(value).trim();
        if (!text) return null;

        try {
          if (/^0x[0-9a-f]+$/i.test(text)) {
            return `0x${BigInt(text).toString(16)}`;
          }
          if (/^[0-9]+$/.test(text)) {
            return `0x${BigInt(text).toString(16)}`;
          }
        } catch {
          return text.toLowerCase();
        }

        return text.toLowerCase();
      };

      const instructionIndexByPc = new Map<string, number>();
      instructions.forEach((ins, idx) => {
        const normalized = normalizeAddress(ins?.Address);
        if (normalized) {
          instructionIndexByPc.set(normalized, idx + 1);
        }
      });

      const regAliasMap = new Map<string, string>();
      const regFiles = ((this.architecture as any)?.register_files || []) as any[];
      for (const rf of regFiles) {
        for (const reg of rf?.registers || []) {
          const originalNames = (Array.isArray(reg?.name) ? reg.name : [])
            .map((n: unknown) => String(n));
          const names = originalNames.map((n: string) => n.toLowerCase());
          if (names.length === 0) continue;

          const preferredIndex = names.findIndex(
            (n: string) => !/^(x|f|v)\d+$/.test(n),
          );
          const preferred =
            preferredIndex >= 0 ? originalNames[preferredIndex] : originalNames[0];

          for (const n of names) {
            regAliasMap.set(n, preferred);
          }
        }
      }

      const toAlias = (reg: string) => {
        const key = String(reg || "").toLowerCase();
        return regAliasMap.get(key) || reg;
      };

      const escapeRegExp = (value: string) =>
        value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

      const withInstructionAliases = (asm: string) => {
        const original = String(asm || "");
        if (!original) return "";

        let aliased = original;
        const keys = Array.from(regAliasMap.keys()).sort(
          (a, b) => b.length - a.length,
        );

        for (const key of keys) {
          const alias = regAliasMap.get(key);
          if (!alias || alias.toLowerCase() === key) continue;

          const token = escapeRegExp(key);
          const pattern = new RegExp(
            `(^|[^A-Za-z0-9_])(${token})(?=$|[^A-Za-z0-9_])`,
            "gi",
          );
          aliased = aliased.replace(pattern, `$1${alias}`);
        }

        return aliased;
      };

      const dependencyLabel = (depId: number) => {
        const row = rowsById.get(depId);
        const normalizedPc = normalizeAddress(row?.pc);
        const staticInstructionIndex = normalizedPc
          ? instructionIndexByPc.get(normalizedPc)
          : undefined;

        return staticInstructionIndex
          ? `I${depId} (real I${staticInstructionIndex})`
          : `I${depId}`;
      };

      doc.setFontSize(14);
      doc.text("ILP Execution Report", 40, 40);
      doc.setFontSize(10);
      doc.text(`Generated: ${new Date().toLocaleString()}`, 40, 56);

      autoTable(doc, {
        startY: 74,
        head: [["#", "Address", "User", "Loaded"]],
        body: instructions.map((ins, idx) => [
          String(idx + 1),
          String(ins.Address || ""),
          String(ins.user || ""),
          String(ins.loaded || ""),
        ]),
        styles: { fontSize: 8, cellPadding: 3 },
        headStyles: { fillColor: [45, 45, 45] },
      });

      const afterInstructionsY = ((doc as any).lastAutoTable?.finalY || 74) + 16;
      doc.setFontSize(12);
      doc.text("Dependencies", 40, afterInstructionsY);

      autoTable(doc, {
        startY: afterInstructionsY + 8,
        head: [["Type", "From", "To", "From Instruction", "To Instruction", "Register"]],
        body:
          snapshot.dependencies.length > 0
            ? snapshot.dependencies.map(dep => [
                dep.type,
                dependencyLabel(dep.fromId),
                dependencyLabel(dep.toId),
                withInstructionAliases(String(rowsById.get(dep.fromId)?.asm || "")),
                withInstructionAliases(String(rowsById.get(dep.toId)?.asm || "")),
                toAlias(dep.register),
              ])
            : [["-", "-", "-", "No dependencies recorded", "", "-"]],
        styles: { fontSize: 8, cellPadding: 3 },
        headStyles: { fillColor: [45, 45, 45] },
      });

      const afterDepsY = ((doc as any).lastAutoTable?.finalY || afterInstructionsY) + 16;
      doc.setFontSize(12);
      doc.text("Pipeline Statistics", 40, afterDepsY);

      const counters = snapshot.counters;
      autoTable(doc, {
        startY: afterDepsY + 8,
        head: [["Metric", "Value"]],
        body: [
          ["Total Cycles", String(counters.totalCycles)],
          ["Stalls (total)", String(counters.stallsTotal)],
          ["Stalls RAW", String(counters.stallsRAW)],
          ["Stalls control", String(counters.stallsControl)],
          ["Stalls structural", String(counters.stallsStructural)],
          ["Hazard RAW", String(counters.hazardRAW)],
          ["Hazard WAR", String(counters.hazardWAR)],
          ["Hazard WAW", String(counters.hazardWAW)],
          ["Branches (total)", String(counters.branchTotal)],
          ["Branches taken", String(counters.branchTaken)],
          ["Branch predict wrong", String(counters.branchPredictWrong)],
          ["Jumps", String(counters.jumpTotal)],
          ["Control penalty cycles", String(counters.branchPenaltyCycles)],
          ["Flushed instructions", String(counters.flushCount)],
          ["Forwarding uses", String(counters.forwardingUses)],
        ],
        styles: { fontSize: 8, cellPadding: 3 },
        headStyles: { fillColor: [45, 45, 45] },
      });

      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      doc.save(`ilp-report-${stamp}.pdf`);
    },
  },
});
</script>

<template>
  <b-container fluid align-h="center" id="ilp-view">
    <div class="ilp-layout">
      <b-row class="g-2 ilp-config-row">
        <b-col cols="12">
          <div class="ilp-config-wrap">
            <PipelineConfig
              @update-instruction-display-mode="onInstructionDisplayModeChanged"
            />
          </div>
        </b-col>
      </b-row>

      <b-row class="g-2 ilp-actions-row">
        <b-col cols="12" class="ilp-actions-col">
          <button class="ilp-export-btn" @click="exportIlpPdf">Export PDF</button>
        </b-col>
      </b-row>

      <b-row class="g-2 ilp-main-row">
        <!-- Left (narrow): the program, at least 20 instructions tall -->
        <b-col cols="12" lg="3" class="ilp-stack-col">
          <div class="ilp-block ilp-instructions">
            <div class="section-title">Instructions</div>
            <TableExecution
              :instructions="instructions"
              :enter="enter"
              :autoscroll="autoscroll"
              :show-loaded-instructions="false"
              :show-pipeline-stage-colors="true"
              :instruction-display-mode="instructionDisplayMode"
            />
          </div>
        </b-col>

        <!-- Right (wide): whole execution over time, and the detail of one cycle -->
        <b-col cols="12" lg="9" class="ilp-stack-col">
          <div class="ilp-block ilp-timeline">
            <PipelineTimeline
              :instructions="instructions"
              :instruction-display-mode="instructionDisplayMode"
            />
          </div>
          <div class="ilp-block">
            <div class="section-title">Pipeline Stages</div>
            <PipelineStages
              :instructions="instructions"
              :instruction-display-mode="instructionDisplayMode"
            />
          </div>
        </b-col>
      </b-row>

      <!-- Bottom: global numbers, event log and detailed statistics side by side -->
      <b-row class="g-2 ilp-stats-row">
        <b-col cols="12" md="6" lg="2" class="ilp-stats-col">
          <div class="ilp-block">
            <div class="section-title">Global Stats</div>
            <Stats
              ref="globalStats"
              :dark="dark"
              :representation="stat_representation"
              :type="stat_type"
              :show-summary="true"
              :show-instruction-stats="false"
              :show-pipeline-stats="false"
              summary-layout="column"
            />
          </div>
        </b-col>
        <b-col cols="12" md="6" lg="4" class="ilp-stats-col">
          <div class="ilp-block">
            <div class="section-title">Pipeline Events</div>
            <div v-if="pipelineEvents.length === 0" class="events-empty">
              Hazards, forwarding and branch outcomes will appear here.
            </div>
            <ol v-else class="events-list">
              <li v-for="(event, idx) in pipelineEvents" :key="idx">{{ event }}</li>
            </ol>
          </div>
        </b-col>
        <b-col cols="12" md="6" lg="3" class="ilp-stats-col">
          <div class="ilp-block">
            <div class="section-title">Instruction Stats</div>
            <Stats
              ref="instructionStats"
              :dark="dark"
              :representation="stat_representation"
              :type="stat_type"
              :show-summary="false"
              :show-instruction-stats="true"
              :show-pipeline-stats="false"
            />
          </div>
        </b-col>
        <b-col cols="12" md="6" lg="3" class="ilp-stats-col">
          <div class="ilp-block">
            <div class="section-title">Pipeline Stats</div>
            <Stats
              ref="pipelineStats"
              :dark="dark"
              :representation="stat_representation"
              :type="stat_type"
              :show-summary="false"
              :show-instruction-stats="false"
              :show-pipeline-stats="true"
            />
          </div>
        </b-col>
      </b-row>
    </div>
  </b-container>
</template>

<style scoped lang="scss">
#ilp-view {
  padding-top: 10px;
  height: calc(95vh);
  overflow: auto;
}

.ilp-layout {
  min-height: 100%;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.ilp-config-row {
  flex: 0 0 auto;
}

.ilp-config-wrap {
  width: 100%;
}

.ilp-main-row {
  flex: 0 0 auto;
  min-height: 320px;
}

.ilp-actions-row {
  flex: 0 0 auto;
}

.ilp-actions-col {
  display: flex;
  justify-content: flex-end;
}

.ilp-export-btn {
  border: 1px solid rgba(0, 0, 0, 0.2);
  border-radius: 6px;
  padding: 5px 10px;
  background: rgba(0, 0, 0, 0.04);
  font-size: 0.75rem;
  font-weight: 600;
}

.ilp-stats-row {
  flex: 0 0 auto;
  min-height: 260px;
}

/* Two blocks stacked in one column: natural height unless told otherwise */
.ilp-stack-col {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  min-height: 0;

  > .ilp-block {
    flex: 0 0 auto;
  }
}

/*
 * Instructions: a scrolling window of at least 20 rows. Rows get a fixed height so the
 * minimum is exact: 20 rows + table header + section title + block padding.
 */
.ilp-instructions {
  --inst-row-height: 28px;
}

.ilp-stack-col > .ilp-block.ilp-instructions {
  flex: 1 1 0;
  min-height: calc(21 * var(--inst-row-height) + 50px);
}

.ilp-instructions :deep(.instructions_table tr) {
  height: var(--inst-row-height);
}

.ilp-instructions :deep(.instructions_table td),
.ilp-instructions :deep(.instructions_table th) {
  padding-top: 2px;
  padding-bottom: 2px;
  line-height: 1.3;
  vertical-align: middle;
}

/* Fixed height the user can stretch from the bottom-right corner */
.ilp-stack-col > .ilp-block.ilp-timeline {
  flex: 1 1 auto;
  height: 380px;
  min-height: 200px;
  resize: vertical;
  padding: 0;
  border: 0;
}

.ilp-instructions :deep(.instructions_table) {
  font-size: 0.9rem;
}

.events-empty {
  font-size: 0.75rem;
  opacity: 0.7;
}

.events-list {
  list-style: none;
  margin: 0;
  padding: 0;
  flex: 1 1 0;
  min-height: 120px;
  max-height: 320px;
  overflow-y: auto;
  font-family: monospace;
  font-size: 0.75rem;

  li {
    padding: 1px 0;
    border-bottom: 1px solid rgba(0, 0, 0, 0.05);
  }
}

.ilp-stats-col {
  display: flex;
  min-height: 0;
}

.ilp-block {
  flex: 1 1 auto;
  border: 1px solid rgba(0, 0, 0, 0.1);
  border-radius: 8px;
  padding: 8px;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  min-height: 0;
}

@media (max-width: 991.98px) {
  #ilp-view {
    height: auto;
    overflow: auto;
  }

  .ilp-layout {
    min-height: 0;
  }

  .ilp-main-row {
    min-height: 260px;
  }

  .ilp-stats-row {
    min-height: 0;
  }
}

.section-title {
  font-size: 0.8rem;
  font-weight: 700;
  margin-bottom: 6px;
  opacity: 0.9;
}

:deep(.stats-container) {
  padding: 0;
}

:deep(.instructions_table) {
  height: 100%;
  font-size: 1.02rem;
}
</style>
