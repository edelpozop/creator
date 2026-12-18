<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { getPipelineSnapshot } from "@/core/executor/pipeline.mts";
import { coreEvents, CoreEventTypes } from "@/core/events.mts";

const props = defineProps({
  instructions: {
    type: Array,
    default: () => [],
  },
  instructionDisplayMode: {
    type: String,
    default: "user",
  },
});

const snapshot = ref(getPipelineSnapshot());
const timelineContainer = ref<HTMLElement | null>(null);
const isWindowExpanded = ref(false);

defineExpose({
  snapshot,
});

function refresh() {
  snapshot.value = getPipelineSnapshot();

  if (timelineContainer.value) {
    // Keep focus on newest activity while execution advances.
    timelineContainer.value.scrollLeft = timelineContainer.value.scrollWidth;

    const currentCycle =
      snapshot.value.phaseSteppingActive && snapshot.value.revealCycleLimit !== null
        ? snapshot.value.revealCycleLimit
        : snapshot.value.counters.totalCycles;

    const activeRows = Array.from(
      timelineContainer.value.querySelectorAll("tr[data-active='true']"),
    ) as HTMLElement[];

    if (activeRows.length > 0 && currentCycle > 0) {
      const target = activeRows[activeRows.length - 1]!;
      const top =
        target.offsetTop -
        timelineContainer.value.clientHeight / 2 +
        target.offsetHeight / 2;
      timelineContainer.value.scrollTop = Math.max(0, top);
    }
  }
}

function toggleWindowExpand() {
  isWindowExpanded.value = !isWindowExpanded.value;
}

onMounted(() => {
  coreEvents.on(CoreEventTypes.STATS_UPDATED, refresh);
  // Ensure first render starts from cycle 1 by default.
  refresh();
});

onBeforeUnmount(() => {
  coreEvents.off(CoreEventTypes.STATS_UPDATED, refresh);
});

const maxTimelineCycles = computed(() => {
  let max = 0;
  for (const row of snapshot.value.rows) {
    max = Math.max(max, row.timeline.length);
  }
  return max;
});

const timelineHeaders = computed(() => {
  const max = maxTimelineCycles.value;
  if (max <= 0) return [];
  return Array.from({ length: max }, (_, i) => i + 1);
});

const timelineRows = computed(() => {
  const addressMap = new Map<string, any>();
  for (const ins of props.instructions as any[]) {
    const key = String(ins.Address || "").trim().toLowerCase();
    if (!addressMap.has(key) || ins.visible === true) {
      addressMap.set(key, ins);
    }
  }

  const rows = snapshot.value.rows || [];
  // Join simulated pipeline rows with current instruction metadata by PC.
  const userRows = rows
    .map(row => {
      const key = String(row.pc || "").trim().toLowerCase();
      const mapped = addressMap.get(key);
      if (row.flushed) {
        // Wrong-path instructions are always shown, even without a visible source line.
        const text = mapped
          ? (props.instructionDisplayMode === "loaded"
            ? (mapped.loaded || mapped.user)
            : (mapped.user || mapped.loaded))
          : "";
        return { ...row, asm: text || "(wrong path)" };
      }
      if (!mapped || mapped.visible !== true) return null;

      const asmText = props.instructionDisplayMode === "loaded"
        ? (mapped.loaded || mapped.user || row.asm)
        : (mapped.user || mapped.loaded || row.asm);

      return {
        ...row,
        asm: asmText,
      };
    })
    .filter((row): row is NonNullable<typeof row> => row !== null);
  return userRows;
});

function visibleToken(token: string, cycle: number, _rowId: number): string {
  const limit = snapshot.value.revealCycleLimit;
  // Hide future cycles while phase stepping to keep one-cycle-at-a-time reveal.
  if (snapshot.value.phaseSteppingActive && limit !== null && cycle > limit) {
    return "";
  }
  return token;
}

function timelineCellClass(token: string) {
  switch (token) {
    case "IF":
      return "tl-if";
    case "ID":
      return "tl-id";
    case "EX":
      return "tl-ex";
    case "MEM":
      return "tl-mem";
    case "WB":
      return "tl-wb";
    case "STALL":
      return "tl-stall";
    case "FLUSH":
      return "tl-flush";
    default:
      return "";
  }
}

function rowHasActiveToken(row: any): boolean {
  const currentCycle =
    snapshot.value.phaseSteppingActive && snapshot.value.revealCycleLimit !== null
      ? snapshot.value.revealCycleLimit
      : snapshot.value.counters.totalCycles;
  if (currentCycle <= 0) return false;
  return visibleToken(row.timeline[currentCycle - 1] || "", currentCycle, row.id) !== "";
}
</script>

<template>
  <div class="timeline-block" :class="{ 'window-expanded': isWindowExpanded }">
    <div class="timeline-header">
      <span>Pipeline Timeline</span>
      <button class="timeline-fullscreen-btn" @click="toggleWindowExpand" title="Expand window">
        <font-awesome-icon
          :icon="isWindowExpanded ? ['fas', 'down-left-and-up-right-to-center'] : ['fas', 'up-right-and-down-left-from-center']"
        />
      </button>
    </div>
    <div v-if="!snapshot.enabled" class="timeline-empty">Enable Pipeline to see temporal table.</div>
    <div v-else-if="timelineRows.length === 0" class="timeline-empty">No executed instructions yet.</div>
    <div ref="timelineContainer" v-else class="timeline-container">
      <table class="timeline-table">
        <thead>
          <tr>
            <th class="sticky-col">Inst</th>
            <th v-for="cycle in timelineHeaders" :key="`h-${cycle}`">{{ cycle }}</th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="row in timelineRows"
            :key="row.id"
            :data-active="rowHasActiveToken(row)"
            :class="{ 'flushed-row': row.flushed }"
          >
            <td
              class="sticky-col inst-cell"
              :title="row.flushed ? `${row.pc} ${row.asm} (flushed: fetched on the wrong path)` : `${row.pc} ${row.asm}`"
            >
              <span class="inst-id-box">{{ row.flushed ? "✕" : `I${row.id}` }}</span>
              <span class="inst-text">{{ row.asm }}</span>
            </td>
            <td
              v-for="cycle in timelineHeaders"
              :key="`c-${row.id}-${cycle}`"
              :class="timelineCellClass(visibleToken(row.timeline[cycle - 1] || '', cycle, row.id))"
            >
              {{ visibleToken(row.timeline[cycle - 1] || '', cycle, row.id) }}
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>

<style scoped lang="scss">
.timeline-block {
  border: 1px solid rgba(0, 0, 0, 0.12);
  border-radius: 8px;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  flex: 1 1 0;
  height: 100%;
  max-height: 100%;
  min-height: 0;
}

.timeline-block.window-expanded {
  position: fixed;
  inset: 5vh 4vw;
  max-height: none;
  height: auto;
  width: auto;
  z-index: 1200;
  border-radius: 10px;
  background: var(--bs-body-bg);
  box-shadow: 0 18px 45px rgba(0, 0, 0, 0.35);
}

.timeline-header {
  padding: 0.4rem 0.6rem;
  font-size: 0.78rem;
  font-weight: 700;
  border-bottom: 1px solid rgba(0, 0, 0, 0.1);
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.timeline-fullscreen-btn {
  border: 1px solid rgba(0, 0, 0, 0.2);
  background: rgba(0, 0, 0, 0.04);
  border-radius: 4px;
  padding: 2px 8px;
  font-size: 0.68rem;
  font-weight: 600;
  width: 28px;
  height: 24px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.timeline-empty {
  padding: 0.7rem;
  font-size: 0.75rem;
  opacity: 0.8;
}

.timeline-container {
  flex: 1 1 auto;
  min-height: 0;
  overflow-x: auto;
  overflow-y: auto;
}

.timeline-table {
  border-collapse: collapse;
  width: max-content;
  min-width: 100%;
  font-size: 0.74rem;

  th,
  td {
    border: 1px solid rgba(0, 0, 0, 0.1);
    padding: 2px 4px;
    text-align: center;
    min-width: 34px;
    white-space: nowrap;
  }

  .sticky-col {
    position: sticky;
    left: 0;
    background: var(--bs-body-bg);
    z-index: 2;
    text-align: left;
    min-width: 280px;
    max-width: 280px;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .inst-cell {
    font-family: inherit;
    font-size: 0.96rem;
    font-weight: 500;
    display: flex;
    align-items: center;
    gap: 0.45rem;
  }

  .inst-id-box {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 2.15rem;
    height: 1.4rem;
    padding: 0 0.35rem;
    border: 1px solid rgba(0, 0, 0, 0.2);
    border-radius: 4px;
    background: rgba(0, 0, 0, 0.04);
    font-size: 0.78rem;
    font-weight: 700;
    line-height: 1;
    flex: 0 0 auto;
  }

  .inst-text {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }
}

.tl-if { background: rgba(13, 110, 253, 0.2); }
.tl-id { background: rgba(111, 66, 193, 0.2); }
.tl-ex { background: rgba(25, 135, 84, 0.2); }
.tl-mem { background: rgba(255, 193, 7, 0.25); }
.tl-wb { background: rgba(13, 202, 240, 0.25); }
.tl-stall { background: rgba(220, 53, 69, 0.2); }
.tl-flush { background: rgba(108, 117, 125, 0.25); }

.flushed-row {
  opacity: 0.6;

  .inst-text {
    text-decoration: line-through;
  }
}
</style>
