<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import {
  getPipelineSnapshot,
  stageRoles,
  type DependencyType,
  type LogicalStage,
  type PipelineDependency,
} from "@/core/executor/pipeline.mts";
import { coreEvents, CoreEventTypes } from "@/core/events.mts";
import { displayedCycle, pinCycle, pinnedCycle } from "./pipelineCycle";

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

  // While the user inspects a past cycle, do not pull the view to the newest one.
  // Same while an instruction is selected: the view stays centred on it.
  if (timelineContainer.value && pinnedCycle.value === null && selectedRowId.value === null) {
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

/** Cycle shown by the stage view; its column is highlighted here. */
const shownCycle = computed(() => displayedCycle(snapshot.value));

function selectCycle(cycle: number) {
  // Clicking the selected cycle again goes back to following the execution.
  pinCycle(pinnedCycle.value === cycle ? null : cycle);
}

/* The sticky instruction column and header row cover part of the scroll area: centre
 * within what is left visible. */
function stickyWidth(container: HTMLElement): number {
  return (container.querySelector("thead .sticky-col") as HTMLElement | null)?.offsetWidth ?? 0;
}

function headerHeight(container: HTMLElement): number {
  return (container.querySelector("thead") as HTMLElement | null)?.offsetHeight ?? 0;
}

/** scrollLeft that puts the horizontal span [x1, x2] (table coordinates) in the middle. */
function centeredLeft(container: HTMLElement, x1: number, x2: number): number {
  const sticky = stickyWidth(container);
  return (x1 + x2) / 2 - sticky - (container.clientWidth - sticky) / 2;
}

/** scrollTop that puts the vertical span [y1, y2] (table coordinates) in the middle. */
function centeredTop(container: HTMLElement, y1: number, y2: number): number {
  const header = headerHeight(container);
  return (y1 + y2) / 2 - header - (container.clientHeight - header) / 2;
}

/** Centres the cycle's column and the rows of the instructions busy in that cycle. */
function centerOnCycle(cycle: number) {
  const container = timelineContainer.value;
  const th = container?.querySelector(`th[data-cycle="${cycle}"]`) as HTMLElement | null;
  if (!container || !th) return;

  const busyRows = timelineRows.value
    .filter(row => visibleToken(row.timeline[cycle - 1] || "", cycle, row.id) !== "")
    .map(row => container.querySelector(`tr[data-row-id="${row.id}"]`) as HTMLElement | null)
    .filter((tr): tr is HTMLElement => tr !== null);

  let top = container.scrollTop;
  if (busyRows.length > 0) {
    const first = busyRows[0]!;
    const last = busyRows[busyRows.length - 1]!;
    top = centeredTop(container, first.offsetTop, last.offsetTop + last.offsetHeight);
  }
  const left = centeredLeft(container, th.offsetLeft, th.offsetLeft + th.offsetWidth);
  container.scrollTo({ left: Math.max(0, left), top: Math.max(0, top), behavior: "smooth" });
}

// A cycle picked here or in the stage view: bring it and its instructions to the centre.
watch(pinnedCycle, cycle => {
  if (cycle === null) return;
  nextTick(() => centerOnCycle(cycle));
});

function selectRow(rowId: number) {
  if (selectedRowId.value === rowId) {
    selectedRowId.value = null;
    return;
  }
  selectedRowId.value = rowId;
  nextTick(() => centerOnRow(rowId));
}

/** Scrolls so the instruction's row and the span of its stages sit in the middle. */
function centerOnRow(rowId: number) {
  const container = timelineContainer.value;
  const row = timelineRows.value.find(r => r.id === rowId);
  const tr = container?.querySelector(`tr[data-row-id="${rowId}"]`) as HTMLElement | null;
  if (!container || !row || !tr) return;

  const used = row.timeline
    .map((token: string, idx: number) => (token ? idx + 1 : 0))
    .filter((cycle: number) => cycle > 0);
  const first = container.querySelector(`td[data-cell="${rowId}:${used[0]}"]`) as HTMLElement | null;
  const last = container.querySelector(
    `td[data-cell="${rowId}:${used[used.length - 1]}"]`,
  ) as HTMLElement | null;
  let left = container.scrollLeft;
  if (first && last) {
    left = centeredLeft(container, first.offsetLeft, last.offsetLeft + last.offsetWidth);
  }
  const top = centeredTop(container, tr.offsetTop, tr.offsetTop + tr.offsetHeight);
  container.scrollTo({ left: Math.max(0, left), top: Math.max(0, top), behavior: "smooth" });
}

function toggleWindowExpand() {
  isWindowExpanded.value = !isWindowExpanded.value;
}

/* ------------------------------------------------------------------------- */
/* Dependency arrows drawn over the timeline                                 */
/* ------------------------------------------------------------------------- */

const DEP_TYPES: DependencyType[] = ["RAW", "WAR", "WAW"];
const DEP_STYLE: Record<DependencyType, { color: string; dash: string; help: string }> = {
  RAW: {
    color: "var(--dep-raw)",
    dash: "",
    help: "Read after write: from where the value is available to where it is consumed",
  },
  WAR: {
    color: "var(--dep-war)",
    dash: "5 3",
    help: "Write after read: from the operand read to the later write-back (no stall in order)",
  },
  WAW: {
    color: "var(--dep-waw)",
    dash: "1.5 3",
    help: "Write after write: between both write-backs (no stall in order)",
  },
};
const ARROW_PREFS_KEY = "creator-ilp-arrows";

type ArrowPrefs = { show: Record<DependencyType, boolean>; style: "curve" | "straight"; labels: boolean };

function loadArrowPrefs(): ArrowPrefs {
  const fallback: ArrowPrefs = {
    show: { RAW: true, WAR: true, WAW: true },
    style: "curve",
    labels: true,
  };
  try {
    const saved = JSON.parse(localStorage.getItem(ARROW_PREFS_KEY) || "null");
    return saved ? { ...fallback, ...saved, show: { ...fallback.show, ...saved.show } } : fallback;
  } catch {
    return fallback;
  }
}

const arrowPrefs = ref<ArrowPrefs>(loadArrowPrefs());
watch(arrowPrefs, prefs => localStorage.setItem(ARROW_PREFS_KEY, JSON.stringify(prefs)), {
  deep: true,
});

// Unique per instance: the expanded window and other views must not share marker ids.
const markerPrefix = `dep-arrow-${Math.random().toString(36).slice(2, 9)}`;

const tableWrap = ref<HTMLElement | null>(null);
const overlaySize = ref({ width: 0, height: 0 });
const hoveredRowId = ref<number | null>(null);
/** Instruction clicked in the timeline: kept highlighted and centred. */
const selectedRowId = ref<number | null>(null);
/** Row whose dependencies are highlighted: the hovered one, else the selected one. */
const focusRowId = computed(() => hoveredRowId.value ?? selectedRowId.value);
const hoveredArrowKey = ref<string | null>(null);

/** Arrow ends measured from the table cells (no user offset applied). */
type ArrowGeometry = {
  key: string;
  dep: PipelineDependency;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  title: string;
};
type Arrow = ArrowGeometry & {
  d: string;
  midX: number;
  midY: number;
};
const arrowGeometry = ref<ArrowGeometry[]>([]);

/** How far the user dragged the middle of each arrow, in pixels. */
const arcOffsets = ref<Record<string, { dx: number; dy: number }>>({});
const dragging = ref<{
  key: string;
  startX: number;
  startY: number;
  baseDx: number;
  baseDy: number;
} | null>(null);
const hasArcOffsets = computed(() => Object.keys(arcOffsets.value).length > 0);

/** Dependencies whose two instructions are currently drawn in the table. */
const visibleDependencies = computed(() => {
  const ids = new Set(timelineRows.value.map(row => row.id));
  return (snapshot.value.dependencies || []).filter(
    dep => ids.has(dep.fromId) && ids.has(dep.toId),
  );
});

const dependencyCounts = computed(() => {
  const counts: Record<DependencyType, number> = { RAW: 0, WAR: 0, WAW: 0 };
  for (const dep of visibleDependencies.value) counts[dep.type] += 1;
  return counts;
});

/** Instructions linked to the hovered row, to highlight them. */
const relatedRowIds = computed(() => {
  const related = new Set<number>();
  const hovered = focusRowId.value;
  if (hovered === null) return related;
  for (const dep of visibleDependencies.value) {
    if (!arrowPrefs.value.show[dep.type]) continue;
    if (dep.fromId === hovered) related.add(dep.toId);
    if (dep.toId === hovered) related.add(dep.fromId);
  }
  return related;
});

/* Cycles where the instruction performs a function, whatever the stage is called
 * ("EX", "EX2", "EX/MEM"...). -1 when it never does. */
function firstCycleOf(timeline: string[], role: LogicalStage): number {
  const idx = timeline.findIndex(token => stageRoles(token).includes(role));
  return idx < 0 ? -1 : idx + 1;
}

function lastCycleOf(timeline: string[], role: LogicalStage): number {
  const idx = timeline.findLastIndex(token => stageRoles(token).includes(role));
  return idx < 0 ? -1 : idx + 1;
}

/**
 * Cycle where each end of the arrow sits:
 *  - RAW: producer stage where the value becomes available (EX, MEM for loads, or WB
 *    without forwarding) → consumer stage that needs it (EX, or ID for early branches).
 *  - WAR: reader's operand read (EX) → writer's WB.
 *  - WAW: first writer's WB → second writer's WB.
 */
function arrowCycles(dep: PipelineDependency, rowsById: Map<number, any>) {
  const from = rowsById.get(dep.fromId);
  const to = rowsById.get(dep.toId);
  if (!from || !to) return null;
  const cfg = snapshot.value.config;

  let fromCycle: number;
  let toCycle: number;
  if (dep.type === "RAW") {
    fromCycle = cfg.forwardingEnabled
      ? lastCycleOf(from.timeline, from.kind === "LOAD" ? "MEM" : "EX")
      : lastCycleOf(from.timeline, "WB");
    const needsInId = to.kind === "BRANCH" && cfg.branchResolveStage !== "EX";
    toCycle = firstCycleOf(to.timeline, needsInId ? "ID" : "EX");
  } else if (dep.type === "WAR") {
    fromCycle = firstCycleOf(from.timeline, "EX");
    toCycle = firstCycleOf(to.timeline, "WB");
  } else {
    fromCycle = firstCycleOf(from.timeline, "WB");
    toCycle = firstCycleOf(to.timeline, "WB");
  }
  if (fromCycle < 0 || toCycle < 0) return null;
  return { fromCycle, toCycle };
}

function computeArrows() {
  const wrap = tableWrap.value;
  const table = wrap?.querySelector("table");
  if (!wrap || !table || !snapshot.value.enabled) {
    arrowGeometry.value = [];
    return;
  }
  overlaySize.value = { width: table.offsetWidth, height: table.offsetHeight };
  const origin = table.getBoundingClientRect();

  const rowsById = new Map(timelineRows.value.map(row => [row.id, row]));
  const limit =
    snapshot.value.phaseSteppingActive && snapshot.value.revealCycleLimit !== null
      ? snapshot.value.revealCycleLimit
      : Infinity;

  const cellBox = (id: number, cycle: number) => {
    const cell = wrap.querySelector(`td[data-cell="${id}:${cycle}"]`);
    if (!cell) return null;
    const rect = cell.getBoundingClientRect();
    return {
      left: rect.left - origin.left,
      right: rect.right - origin.left,
      cy: rect.top - origin.top + rect.height / 2,
    };
  };

  const result: ArrowGeometry[] = [];
  for (const dep of visibleDependencies.value) {
    if (!arrowPrefs.value.show[dep.type]) continue;
    const cycles = arrowCycles(dep, rowsById);
    // While stepping cycle by cycle, only draw arrows whose end is already revealed.
    if (!cycles || Math.max(cycles.fromCycle, cycles.toCycle) > limit) continue;
    const a = cellBox(dep.fromId, cycles.fromCycle);
    const b = cellBox(dep.toId, cycles.toCycle);
    if (!a || !b) continue;

    result.push({
      key: `${dep.type}-${dep.fromId}-${dep.toId}-${dep.register}`,
      dep,
      x1: a.right - 4,
      y1: a.cy,
      x2: b.left + 4,
      y2: b.cy,
      title: `${dep.type} I${dep.fromId} → I${dep.toId} on ${dep.register} (drag to move, double-click to reset)`,
    });
  }
  arrowGeometry.value = result;
}

/**
 * Builds each path from its measured ends plus the user's drag offset. The offset
 * moves the middle point of the arrow exactly under the pointer:
 *  - cubic curve: B(½) moves ¾ of what both control points move, so they move 4/3·offset;
 *  - straight line: becomes a quadratic curve whose B(½) moves ½ of its control point.
 */
const arrows = computed<Arrow[]>(() =>
  arrowGeometry.value.map(g => {
    const { dx, dy } = arcOffsets.value[g.key] ?? { dx: 0, dy: 0 };
    const { x1, y1, x2, y2 } = g;
    if (arrowPrefs.value.style === "straight") {
      const mx = (x1 + x2) / 2;
      const my = (y1 + y2) / 2;
      const d =
        dx === 0 && dy === 0
          ? `M${x1},${y1} L${x2},${y2}`
          : `M${x1},${y1} Q${mx + 2 * dx},${my + 2 * dy} ${x2},${y2}`;
      return { ...g, d, midX: mx + dx, midY: my + dy };
    }
    const k = Math.max(16, Math.abs(x2 - x1) / 2);
    const ox = (4 / 3) * dx;
    const oy = (4 / 3) * dy;
    const c1x = x1 + k + ox;
    const c1y = y1 + oy;
    const c2x = x2 - k + ox;
    const c2y = y2 + oy;
    return {
      ...g,
      d: `M${x1},${y1} C${c1x},${c1y} ${c2x},${c2y} ${x2},${y2}`,
      midX: (x1 + 3 * c1x + 3 * c2x + x2) / 8,
      midY: (y1 + 3 * c1y + 3 * c2y + y2) / 8,
    };
  }),
);

function startArcDrag(event: PointerEvent, arrow: Arrow) {
  if (event.button !== 0) return;
  event.preventDefault();
  (event.currentTarget as Element).setPointerCapture(event.pointerId);
  const current = arcOffsets.value[arrow.key] ?? { dx: 0, dy: 0 };
  dragging.value = {
    key: arrow.key,
    startX: event.clientX,
    startY: event.clientY,
    baseDx: current.dx,
    baseDy: current.dy,
  };
}

function moveArcDrag(event: PointerEvent) {
  const drag = dragging.value;
  if (!drag) return;
  arcOffsets.value[drag.key] = {
    dx: drag.baseDx + event.clientX - drag.startX,
    dy: drag.baseDy + event.clientY - drag.startY,
  };
}

function endArcDrag() {
  dragging.value = null;
}

function resetArc(arrow: Arrow) {
  delete arcOffsets.value[arrow.key];
}

function resetAllArcs() {
  arcOffsets.value = {};
}

function arrowClass(arrow: Arrow) {
  const hoveredRow = focusRowId.value;
  const hoveredArrow = hoveredArrowKey.value;
  const focused =
    hoveredArrow === arrow.key ||
    dragging.value?.key === arrow.key ||
    (hoveredRow !== null && (arrow.dep.fromId === hoveredRow || arrow.dep.toId === hoveredRow));
  const somethingHovered = hoveredRow !== null || hoveredArrow !== null;
  return {
    [`dep-${arrow.dep.type.toLowerCase()}`]: true,
    focused,
    dragging: dragging.value?.key === arrow.key,
    dimmed: somethingHovered && !focused,
  };
}

function scheduleArrows() {
  nextTick(computeArrows);
}

let resizeObserver: ResizeObserver | null = null;
watch(tableWrap, el => {
  resizeObserver?.disconnect();
  const table = el?.querySelector("table");
  if (table) {
    resizeObserver = new ResizeObserver(scheduleArrows);
    resizeObserver.observe(table);
  }
  scheduleArrows();
});

onMounted(() => {
  coreEvents.on(CoreEventTypes.STATS_UPDATED, refresh);
  // Ensure first render starts from cycle 1 by default.
  refresh();
});

onBeforeUnmount(() => {
  coreEvents.off(CoreEventTypes.STATS_UPDATED, refresh);
  resizeObserver?.disconnect();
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

watch([timelineRows, isWindowExpanded], ([rows]) => {
  if (rows.length === 0) resetAllArcs();
  if (selectedRowId.value !== null && !rows.some(row => row.id === selectedRowId.value)) {
    selectedRowId.value = null;
  }
  scheduleArrows();
});
watch(arrowPrefs, scheduleArrows, { deep: true });

function visibleToken(token: string, cycle: number, _rowId: number): string {
  const limit = snapshot.value.revealCycleLimit;
  // Hide future cycles while phase stepping to keep one-cycle-at-a-time reveal.
  if (snapshot.value.phaseSteppingActive && limit !== null && cycle > limit) {
    return "";
  }
  return token;
}

function timelineCellClass(token: string) {
  if (token === "STALL") return "tl-stall";
  if (token === "FLUSH") return "tl-flush";
  // Sub-stages and merged stages ("EX2", "EX/MEM") take the colour of their first function.
  const role = stageRoles(token)[0];
  return role ? `tl-${role.toLowerCase()}` : "";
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
      <div class="timeline-tools">
        <div v-if="snapshot.enabled" class="dep-filters" role="group" aria-label="Dependency arrows">
          <span class="tools-label">Arrows</span>
          <button
            v-for="type in DEP_TYPES"
            :key="type"
            class="dep-chip"
            :class="{ on: arrowPrefs.show[type] }"
            :style="{ '--dep-color': DEP_STYLE[type].color }"
            :aria-pressed="arrowPrefs.show[type]"
            :title="DEP_STYLE[type].help"
            @click="arrowPrefs.show[type] = !arrowPrefs.show[type]"
          >
            <svg width="18" height="8" aria-hidden="true">
              <line
                x1="1" y1="4" x2="17" y2="4"
                :style="{ stroke: DEP_STYLE[type].color }"
                stroke-width="2"
                :stroke-dasharray="DEP_STYLE[type].dash"
              />
            </svg>
            {{ type }}
            <span class="dep-count">{{ dependencyCounts[type] }}</span>
          </button>
          <span class="tools-sep" />
          <button
            class="tool-btn"
            :class="{ on: arrowPrefs.style === 'curve' }"
            title="Curved arrows"
            @click="arrowPrefs.style = 'curve'"
          >
            <font-awesome-icon :icon="['fas', 'bezier-curve']" />
          </button>
          <button
            class="tool-btn"
            :class="{ on: arrowPrefs.style === 'straight' }"
            title="Straight arrows"
            @click="arrowPrefs.style = 'straight'"
          >
            <font-awesome-icon :icon="['fas', 'arrow-right-long']" />
          </button>
          <button
            class="tool-btn"
            :class="{ on: arrowPrefs.labels }"
            title="Show register names on arrows"
            @click="arrowPrefs.labels = !arrowPrefs.labels"
          >
            <font-awesome-icon :icon="['fas', 'tag']" />
          </button>
          <button
            v-if="hasArcOffsets"
            class="tool-btn on"
            title="Put every dragged arrow back in place"
            @click="resetAllArcs"
          >
            <font-awesome-icon :icon="['fas', 'rotate-left']" />
          </button>
        </div>
        <button class="timeline-fullscreen-btn" @click="toggleWindowExpand" title="Expand window">
          <font-awesome-icon
            :icon="isWindowExpanded ? ['fas', 'down-left-and-up-right-to-center'] : ['fas', 'up-right-and-down-left-from-center']"
          />
        </button>
      </div>
    </div>
    <div v-if="!snapshot.enabled" class="timeline-empty">Enable Pipeline to see temporal table.</div>
    <div v-else-if="timelineRows.length === 0" class="timeline-empty">No executed instructions yet.</div>
    <div ref="timelineContainer" v-else class="timeline-container">
      <div ref="tableWrap" class="table-wrap">
      <table class="timeline-table">
        <thead>
          <tr>
            <th class="sticky-col corner-head">Inst</th>
            <th
              v-for="cycle in timelineHeaders"
              :key="`h-${cycle}`"
              :data-cycle="cycle"
              class="cycle-head"
              :class="{ 'cycle-selected': cycle === shownCycle }"
              :title="`Show cycle ${cycle} in the stage view`"
              @click="selectCycle(cycle)"
            >
              {{ cycle }}
            </th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="row in timelineRows"
            :key="row.id"
            :data-active="rowHasActiveToken(row)"
            :data-row-id="row.id"
            :class="{
              'flushed-row': row.flushed,
              'hovered-row': hoveredRowId === row.id,
              'selected-row': selectedRowId === row.id,
              'related-row': relatedRowIds.has(row.id),
            }"
            @mouseenter="hoveredRowId = row.id"
            @mouseleave="hoveredRowId = null"
          >
            <td
              class="sticky-col inst-cell"
              @click="selectRow(row.id)"
              :title="row.flushed ? `${row.pc} ${row.asm} (flushed: fetched on the wrong path)` : `${row.pc} ${row.asm}`"
            >
              <span class="inst-id-box">{{ row.flushed ? "✕" : `I${row.id}` }}</span>
              <span class="inst-text">{{ row.asm }}</span>
            </td>
            <td
              v-for="cycle in timelineHeaders"
              :key="`c-${row.id}-${cycle}`"
              :data-cell="`${row.id}:${cycle}`"
              :class="[
                timelineCellClass(visibleToken(row.timeline[cycle - 1] || '', cycle, row.id)),
                { 'cycle-selected': cycle === shownCycle },
              ]"
            >
              {{ visibleToken(row.timeline[cycle - 1] || '', cycle, row.id) }}
            </td>
          </tr>
        </tbody>
      </table>

      <!-- Dependency arrows, positioned over the table cells -->
      <svg
        class="dep-overlay"
        :width="overlaySize.width"
        :height="overlaySize.height"
        :viewBox="`0 0 ${overlaySize.width} ${overlaySize.height}`"
        aria-hidden="true"
      >
        <defs>
          <marker
            v-for="type in DEP_TYPES"
            :id="`${markerPrefix}-${type}`"
            :key="type"
            viewBox="0 0 10 10"
            refX="9"
            refY="5"
            markerWidth="7"
            markerHeight="7"
            orient="auto-start-reverse"
          >
            <path d="M0,0 L10,5 L0,10 z" :style="{ fill: DEP_STYLE[type].color }" />
          </marker>
        </defs>
        <g
          v-for="arrow in arrows"
          :key="arrow.key"
          class="dep-arrow"
          :class="arrowClass(arrow)"
          @mouseenter="hoveredArrowKey = arrow.key"
          @mouseleave="hoveredArrowKey = null"
          @pointermove="moveArcDrag"
          @pointerup="endArcDrag"
          @pointercancel="endArcDrag"
          @dblclick="resetArc(arrow)"
        >
          <title>{{ arrow.title }}</title>
          <path class="dep-hit" :d="arrow.d" @pointerdown="startArcDrag($event, arrow)" />
          <path
            class="dep-line"
            :d="arrow.d"
            :style="{ stroke: DEP_STYLE[arrow.dep.type].color }"
            :stroke-dasharray="DEP_STYLE[arrow.dep.type].dash"
            :marker-end="`url(#${markerPrefix}-${arrow.dep.type})`"
          />
          <text
            v-if="arrowPrefs.labels"
            class="dep-label"
            :x="arrow.midX"
            :y="arrow.midY - 7"
            :style="{ fill: DEP_STYLE[arrow.dep.type].color }"
          >
            {{ arrow.dep.register }}
          </text>
          <circle
            class="dep-handle"
            :cx="arrow.midX"
            :cy="arrow.midY"
            r="4.5"
            :style="{ fill: DEP_STYLE[arrow.dep.type].color }"
            @pointerdown="startArcDrag($event, arrow)"
          />
        </g>
      </svg>
      </div>
    </div>
  </div>
</template>

<style scoped lang="scss">
.timeline-block {
  /* Dependency colours: saturated on light backgrounds… */
  --dep-raw: #e03131;
  --dep-war: #1971c2;
  --dep-waw: #9c36b5;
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

.timeline-tools {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  font-weight: 600;
}

.dep-filters {
  display: flex;
  align-items: center;
  gap: 0.25rem;
  flex-wrap: wrap;
}

.tools-label {
  font-size: 0.64rem;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--bs-secondary-color);
  margin-right: 0.1rem;
}

.tools-sep {
  width: 1px;
  height: 16px;
  background: var(--bs-border-color);
  margin: 0 0.15rem;
}

.dep-chip {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  padding: 1px 7px;
  border-radius: 999px;
  border: 1px solid var(--bs-border-color);
  background: transparent;
  color: var(--bs-secondary-color);
  font-size: 0.66rem;
  font-weight: 700;
  opacity: 0.6;

  &.on {
    opacity: 1;
    color: var(--bs-body-color);
    border-color: var(--dep-color);
    background: color-mix(in srgb, var(--dep-color) 12%, transparent);
  }
}

.dep-count {
  min-width: 1.1rem;
  padding: 0 4px;
  border-radius: 999px;
  background: var(--bs-tertiary-bg);
  font-size: 0.6rem;
  text-align: center;
}

.tool-btn {
  width: 24px;
  height: 22px;
  border-radius: 4px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--bs-secondary-color);
  font-size: 0.7rem;
  display: inline-flex;
  align-items: center;
  justify-content: center;

  &.on {
    color: var(--bs-body-color);
    border-color: var(--bs-border-color);
    background: var(--bs-tertiary-bg);
  }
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

.table-wrap {
  position: relative;
  width: max-content;
  min-width: 100%;
}

.dep-overlay {
  position: absolute;
  top: 0;
  left: 0;
  pointer-events: none;
  overflow: visible;
  // Above the cells, below the sticky instruction column.
  z-index: 1;
}

/* …and lighter, brighter tints on dark ones, where saturated hues get lost. */
:global([data-bs-theme="dark"] .timeline-block) {
  --dep-raw: #ff8787;
  --dep-war: #74c0fc;
  --dep-waw: #e599f7;
}

.dep-arrow {
  transition: opacity 0.12s;

  &.dimmed {
    opacity: 0.12;
  }

  &.focused .dep-line {
    stroke-width: 2.6;
  }

  &:hover .dep-handle,
  &.focused .dep-handle {
    opacity: 1;
  }

  &.dragging .dep-hit,
  &.dragging .dep-handle {
    cursor: grabbing;
  }
}

.dep-handle {
  stroke: var(--bs-body-bg);
  stroke-width: 1.5;
  opacity: 0;
  pointer-events: all;
  cursor: grab;
  transition: opacity 0.12s;
}

.dep-hit {
  fill: none;
  stroke: transparent;
  stroke-width: 10;
  pointer-events: stroke;
  cursor: grab;
  touch-action: none;
}

.dep-line {
  fill: none;
  stroke-width: 1.6;
  stroke-linecap: round;
}

.dep-label {
  font-size: 10px;
  font-weight: 700;
  text-anchor: middle;
  dominant-baseline: middle;
  paint-order: stroke;
  stroke: var(--bs-body-bg);
  stroke-width: 3px;
  stroke-linejoin: round;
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
    z-index: 3;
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

.timeline-table tbody tr.hovered-row .sticky-col,
.timeline-table tbody tr.related-row .sticky-col {
  box-shadow: inset 3px 0 0 var(--bs-primary, #0d6efd);
}

.timeline-table tbody tr.hovered-row td:not(.sticky-col) {
  outline: 1px solid rgba(13, 110, 253, 0.25);
  outline-offset: -1px;
}

.inst-cell {
  cursor: pointer;
}

.timeline-table tbody tr.selected-row .sticky-col {
  background: color-mix(in srgb, var(--bs-primary, #0d6efd) 14%, var(--bs-body-bg));
  box-shadow: inset 4px 0 0 var(--bs-primary, #0d6efd);
}

.timeline-table tbody tr.selected-row td:not(.sticky-col) {
  outline: 1px solid rgba(13, 110, 253, 0.45);
  outline-offset: -1px;
}

.timeline-table tbody tr.selected-row .inst-id-box {
  background: var(--bs-primary, #0d6efd);
  border-color: var(--bs-primary, #0d6efd);
  color: #fff;
}

/*
 * Header row stays at the top while scrolling vertically. Stacking: arrows (1) < body
 * cells < sticky instruction column (3) < header row (4) < "Inst" corner (5).
 */
.timeline-table thead th {
  position: sticky;
  top: 0;
  z-index: 4;
  background: var(--bs-body-bg);
  // Collapsed borders do not travel with sticky cells: draw the bottom edge here.
  box-shadow: inset 0 -1px 0 var(--bs-border-color);
}

.timeline-table thead th.corner-head {
  left: 0;
  z-index: 5;
}

.cycle-head {
  cursor: pointer;
  user-select: none;

  &:hover {
    background: var(--bs-tertiary-bg);
  }
}

/* Column of the cycle shown in the stage view */
.timeline-table th.cycle-selected {
  background: var(--bs-primary, #0d6efd);
  color: #fff;
}

.timeline-table td.cycle-selected {
  box-shadow:
    inset 2px 0 0 var(--bs-primary, #0d6efd),
    inset -2px 0 0 var(--bs-primary, #0d6efd);
}

.flushed-row {
  opacity: 0.6;

  .inst-text {
    text-decoration: line-through;
  }
}
</style>
