<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import {
  getPipelineSnapshot,
  rowEnd,
  rowsAtCycle,
  stageRoles,
  tokenAt,
  type DependencyType,
  type LogicalStage,
  type PipelineDependency,
  type PipelineRow,
} from "@/core/executor/pipeline.mts";
import { displayedCycle, onSimulatorChange, pinCycle, pinnedCycle } from "./pipelineCycle";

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

// Snapshots are immutable: a shallow ref avoids making thousands of rows reactive.
const snapshot = shallowRef(getPipelineSnapshot());
const timelineContainer = ref<HTMLElement | null>(null);
const isWindowExpanded = ref(false);

defineExpose({
  snapshot,
});

/** Cycle being executed (or revealed while stepping cycle by cycle). */
const currentCycle = computed(() =>
  snapshot.value.phaseSteppingActive && snapshot.value.revealCycleLimit !== null
    ? snapshot.value.revealCycleLimit
    : snapshot.value.counters.totalCycles,
);

function refresh() {
  snapshot.value = getPipelineSnapshot();

  // While the user inspects a past cycle, do not pull the view to the newest one.
  // Same while an instruction is selected: the view stays centred on it.
  if (pinnedCycle.value === null && selectedRowId.value === null) {
    // After the DOM grows to the new size, follow the newest activity.
    nextTick(followNewest);
  }
}

function followNewest() {
  const container = timelineContainer.value;
  if (!container) return;
  const cycle = currentCycle.value;
  if (cycle <= 0) return;

  // Keep the current cycle at the right edge. Not simply the end of the table: while
  // stepping cycle by cycle the simulation is a few cycles ahead of what is shown.
  const { colW } = metrics.value;
  container.scrollLeft = Math.max(0, cycleLeft(cycle) + colW + colW / 2 - container.clientWidth);

  const busy = busyRowIndexes(cycle);
  if (busy.length > 0) {
    const last = busy[busy.length - 1]!;
    container.scrollTop = Math.max(0, centeredTop(container, rowTop(last), rowTop(last) + metrics.value.rowH));
  }
  syncViewport();
}

/** Cycle shown by the stage view; its column is highlighted here. */
const shownCycle = computed(() => displayedCycle(snapshot.value));

function selectCycle(cycle: number) {
  // Clicking the selected cycle again goes back to following the execution.
  pinCycle(pinnedCycle.value === cycle ? null : cycle);
}

/* ------------------------------------------------------------------------- */
/* Virtual table: only the rows and cycles in view are rendered               */
/* ------------------------------------------------------------------------- */

/*
 * Every cell has the same size, so where a row or a cycle is follows from its index:
 * long executions (thousands of rows × cycles) render just what fits on screen, and
 * arrows and centring are computed without looking for cells in the DOM.
 */
const ROW_OVERSCAN = 6;
/** Rows below the rendered ones whose arrows may still start in them. */
const ARROW_REACH = 128;
const COL_OVERSCAN = 4;

/** Measured sizes (px); the defaults are only used until the first render. */
const metrics = ref({ rowH: 29, colW: 41, headerH: 25, stickyW: 281 });

/** Cell width for the longest stage name of the design. */
const cycleWidth = computed(() => {
  const longest = Math.max(5, ...snapshot.value.stages.map(stage => stage.name.length));
  return Math.max(34, Math.ceil(10 + longest * 6.6));
});

const viewport = ref({ top: 0, left: 0, width: 0, height: 0 });
let viewportFrame: number | null = null;

function syncViewport() {
  const container = timelineContainer.value;
  if (!container) return;
  const next = {
    top: container.scrollTop,
    left: container.scrollLeft,
    width: container.clientWidth,
    height: container.clientHeight,
  };
  const cur = viewport.value;
  if (cur.top !== next.top || cur.left !== next.left || cur.width !== next.width || cur.height !== next.height) {
    viewport.value = next;
  }
}

function onScroll() {
  if (viewportFrame !== null) return;
  viewportFrame = requestAnimationFrame(() => {
    viewportFrame = null;
    syncViewport();
  });
}

/** Reads the real cell sizes from the rendered table (fonts and zoom vary). */
function measure() {
  const container = timelineContainer.value;
  const table = container?.querySelector("table.timeline-table");
  if (!table) return;
  const head = table.querySelector("thead") as HTMLElement | null;
  const corner = table.querySelector("thead .corner-head") as HTMLElement | null;
  const heads = table.querySelectorAll("thead th.cycle-head");
  const bodyRows = table.querySelectorAll("tbody tr");
  const next = { ...metrics.value };
  if (head) next.headerH = head.offsetHeight;
  if (corner) next.stickyW = corner.offsetWidth;
  if (heads.length >= 2) {
    next.colW = (heads[1] as HTMLElement).offsetLeft - (heads[0] as HTMLElement).offsetLeft;
  } else if (heads.length === 1) {
    next.colW = (heads[0] as HTMLElement).offsetWidth;
  }
  if (bodyRows.length >= 2) {
    next.rowH = (bodyRows[1] as HTMLElement).offsetTop - (bodyRows[0] as HTMLElement).offsetTop;
  } else if (bodyRows.length === 1) {
    next.rowH = (bodyRows[0] as HTMLElement).offsetHeight;
  }
  const cur = metrics.value;
  if (
    next.rowH > 0 && next.colW > 0 &&
    (cur.rowH !== next.rowH || cur.colW !== next.colW || cur.headerH !== next.headerH || cur.stickyW !== next.stickyW)
  ) {
    metrics.value = next;
    // Positions computed with the old sizes are wrong: follow the execution again.
    if (pinnedCycle.value === null && selectedRowId.value === null) nextTick(followNewest);
  }
}

const totalCycles = computed(() => snapshot.value.counters.totalCycles);

/** Window of rows [r0, r1) and cycles [c0, c1] to render. */
const renderWindow = computed(() => {
  const { rowH, colW, headerH, stickyW } = metrics.value;
  const { top, left, width, height } = viewport.value;
  const rowCount = joined.value.rows.length;
  const cycles = totalCycles.value;
  const r0 = Math.max(0, Math.floor((top - headerH) / rowH) - ROW_OVERSCAN);
  const r1 = Math.min(rowCount, Math.ceil((top + height) / rowH) + ROW_OVERSCAN);
  const c0 = Math.max(1, Math.floor(left / colW) + 1 - COL_OVERSCAN);
  const c1 = Math.min(cycles, Math.ceil((left + Math.max(width - stickyW, 0)) / colW) + 1 + COL_OVERSCAN);
  return { r0, r1: Math.max(r0, r1), c0, c1: Math.max(c0 - 1, c1) };
});

const renderedRows = computed(() =>
  joined.value.rows.slice(renderWindow.value.r0, renderWindow.value.r1),
);

const timelineHeaders = computed(() => {
  const { c0, c1 } = renderWindow.value;
  return Array.from({ length: Math.max(0, c1 - c0 + 1) }, (_, i) => c0 + i);
});

/** Size of the whole (virtual) table, and where the rendered part of it sits. */
const fullSize = computed(() => ({
  width: metrics.value.stickyW + totalCycles.value * metrics.value.colW,
  height: metrics.value.headerH + joined.value.rows.length * metrics.value.rowH,
}));
const windowOffset = computed(() => ({
  left: (renderWindow.value.c0 - 1) * metrics.value.colW,
  top: renderWindow.value.r0 * metrics.value.rowH,
}));

/** Size of the rendered part (arrows to rows out of it overflow, still visible). */
const overlaySize = computed(() => ({
  width: metrics.value.stickyW + timelineHeaders.value.length * metrics.value.colW,
  height: metrics.value.headerH + renderedRows.value.length * metrics.value.rowH,
}));

/** Table coordinates of a row (by index) and a cycle. */
const rowTop = (index: number) => metrics.value.headerH + index * metrics.value.rowH;
const cycleLeft = (cycle: number) => metrics.value.stickyW + (cycle - 1) * metrics.value.colW;


/** Indexes of the shown rows that are busy in `cycle`. */
function busyRowIndexes(cycle: number): number[] {
  return rowsAtCycle(snapshot.value.rows, cycle)
    .filter(row => visibleToken(row, cycle) !== "")
    .map(row => joined.value.indexById.get(row.id))
    .filter((index): index is number => index !== undefined);
}

/* The sticky instruction column and header row cover part of the scroll area: centre
 * within what is left visible. */

/** scrollLeft that puts the horizontal span [x1, x2] (table coordinates) in the middle. */
function centeredLeft(container: HTMLElement, x1: number, x2: number): number {
  const sticky = metrics.value.stickyW;
  return (x1 + x2) / 2 - sticky - (container.clientWidth - sticky) / 2;
}

/** scrollTop that puts the vertical span [y1, y2] (table coordinates) in the middle. */
function centeredTop(container: HTMLElement, y1: number, y2: number): number {
  const header = metrics.value.headerH;
  return (y1 + y2) / 2 - header - (container.clientHeight - header) / 2;
}

/** Centres the cycle's column and the rows of the instructions busy in that cycle. */
function centerOnCycle(cycle: number) {
  const container = timelineContainer.value;
  if (!container || cycle < 1 || cycle > totalCycles.value) return;

  const busy = busyRowIndexes(cycle);
  let top = container.scrollTop;
  if (busy.length > 0) {
    const first = Math.min(...busy);
    const last = Math.max(...busy);
    top = centeredTop(container, rowTop(first), rowTop(last) + metrics.value.rowH);
  }
  const x = cycleLeft(cycle);
  const left = centeredLeft(container, x, x + metrics.value.colW);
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
  const index = joined.value.indexById.get(rowId);
  if (!container || index === undefined) return;
  const row = joined.value.rows[index]!;

  let left = container.scrollLeft;
  if (row.tokens.length > 0) {
    left = centeredLeft(container, cycleLeft(row.start), cycleLeft(rowEnd(row)) + metrics.value.colW);
  }
  const top = centeredTop(container, rowTop(index), rowTop(index) + metrics.value.rowH);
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

/** Instructions linked to the hovered row, to highlight them. */
const relatedRowIds = computed(() => {
  const related = new Set<number>();
  const hovered = focusRowId.value;
  if (hovered === null) return related;
  for (const dep of joined.value.deps) {
    if (!arrowPrefs.value.show[dep.type]) continue;
    if (dep.fromId === hovered) related.add(dep.toId);
    if (dep.toId === hovered) related.add(dep.fromId);
  }
  return related;
});

/* Cycles where the instruction performs a function, whatever the stage is called
 * ("EX", "EX2", "EX/MEM"...). -1 when it never does. */
function firstCycleOf(row: PipelineRow, role: LogicalStage): number {
  const idx = row.tokens.findIndex(token => stageRoles(token).includes(role));
  return idx < 0 ? -1 : row.start + idx;
}

function lastCycleOf(row: PipelineRow, role: LogicalStage): number {
  const idx = row.tokens.findLastIndex(token => stageRoles(token).includes(role));
  return idx < 0 ? -1 : row.start + idx;
}

/**
 * Cycle where each end of the arrow sits:
 *  - RAW: producer stage where the value becomes available (EX, MEM for loads, or WB
 *    without forwarding) → consumer stage that needs it (EX, or ID for early branches).
 *  - WAR: reader's operand read (EX) → writer's WB.
 *  - WAW: first writer's WB → second writer's WB.
 */
function arrowCycles(dep: PipelineDependency, from: PipelineRow, to: PipelineRow) {
  const cfg = snapshot.value.config;

  let fromCycle: number;
  let toCycle: number;
  if (dep.type === "RAW") {
    fromCycle = cfg.forwardingEnabled
      ? lastCycleOf(from, from.kind === "LOAD" ? "MEM" : "EX")
      : lastCycleOf(from, "WB");
    const needsInId = to.kind === "BRANCH" && cfg.branchResolveStage !== "EX";
    toCycle = firstCycleOf(to, needsInId ? "ID" : "EX");
  } else if (dep.type === "WAR") {
    fromCycle = firstCycleOf(from, "EX");
    toCycle = firstCycleOf(to, "WB");
  } else {
    fromCycle = firstCycleOf(from, "WB");
    toCycle = firstCycleOf(to, "WB");
  }
  if (fromCycle < 0 || toCycle < 0) return null;
  return { fromCycle, toCycle };
}

/**
 * Arrow ends, in coordinates of the rendered part of the table (the overlay sits on
 * it). Only arrows touching a rendered row are built: the rest are off screen.
 */
const arrowGeometry = computed<ArrowGeometry[]>(() => {
  if (!snapshot.value.enabled) return [];
  const { rowH, colW } = metrics.value;
  const { r0, r1 } = renderWindow.value;
  const offset = windowOffset.value;
  const { rows, indexById, deps } = joined.value;
  const limit =
    snapshot.value.phaseSteppingActive && snapshot.value.revealCycleLimit !== null
      ? snapshot.value.revealCycleLimit
      : Infinity;

  // Dependencies are in program order, so their consumer rows only go down: a binary
  // search finds the first one ending in the rendered rows. A producer is still in
  // flight when its consumer is decoded, so it is at most a few rows above it.
  const toIndexOf = (i: number) => indexById.get(deps[i]!.toId)!;
  let lo = 0;
  let hi = deps.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (toIndexOf(mid) < r0) lo = mid + 1;
    else hi = mid;
  }

  const result: ArrowGeometry[] = [];
  for (let i = lo; i < deps.length && toIndexOf(i) < r1 + ARROW_REACH; i += 1) {
    const dep = deps[i]!;
    if (!arrowPrefs.value.show[dep.type]) continue;
    const fromIndex = indexById.get(dep.fromId)!;
    const toIndex = toIndexOf(i);
    if (Math.max(fromIndex, toIndex) < r0 || Math.min(fromIndex, toIndex) >= r1) continue;
    const cycles = arrowCycles(dep, rows[fromIndex]!, rows[toIndex]!);
    // While stepping cycle by cycle, only draw arrows whose end is already revealed.
    if (!cycles || Math.max(cycles.fromCycle, cycles.toCycle) > limit) continue;

    result.push({
      key: `${dep.type}-${dep.fromId}-${dep.toId}-${dep.register}`,
      dep,
      x1: cycleLeft(cycles.fromCycle) + colW - 4 - offset.left,
      y1: rowTop(fromIndex) + rowH / 2 - offset.top,
      x2: cycleLeft(cycles.toCycle) + 4 - offset.left,
      y2: rowTop(toIndex) + rowH / 2 - offset.top,
      title: `${dep.type} I${dep.fromId} → I${dep.toId} on ${dep.register} (drag to move, double-click to reset)`,
    });
  }
  return result;
});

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

let unsubscribe: (() => void) | null = null;
let resizeObserver: ResizeObserver | null = null;

// The scroll box appears/disappears with the rows (v-if): observe whichever exists.
watch(timelineContainer, el => {
  resizeObserver?.disconnect();
  if (el) {
    resizeObserver = new ResizeObserver(() => {
      syncViewport();
      measure();
    });
    resizeObserver.observe(el);
    nextTick(() => {
      syncViewport();
      measure();
    });
  }
});

onMounted(() => {
  // At most once per frame: Run executes many instructions in a row.
  unsubscribe = onSimulatorChange(refresh);
  refresh();
});

onBeforeUnmount(() => {
  unsubscribe?.();
  resizeObserver?.disconnect();
  if (viewportFrame !== null) cancelAnimationFrame(viewportFrame);
});

type TimelineRow = PipelineRow & { asm: string };

/*
 * Rows joined with the instruction text by PC. Rows never change once simulated, so
 * the joined row is cached per row and only rebuilt when the instructions or the
 * display mode change: each refresh only joins the new rows.
 */
let joinCache = new WeakMap<PipelineRow, TimelineRow | null>();
let joinCacheInputs: { map: Map<string, any>; mode: string } | null = null;

const addressMap = computed(() => {
  const map = new Map<string, any>();
  for (const ins of props.instructions as any[]) {
    const key = String(ins.Address || "").trim().toLowerCase();
    if (!map.has(key) || ins.visible === true) {
      map.set(key, ins);
    }
  }
  return map;
});

function joinRow(row: PipelineRow): TimelineRow | null {
  const mapped = addressMap.value.get(String(row.pc || "").trim().toLowerCase());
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
  return { ...row, asm: asmText };
}

type JoinedState = {
  rows: TimelineRow[];
  /** Index in `rows` of each row id. */
  indexById: Map<number, number>;
  /** Dependencies whose two instructions are shown, in program order. */
  deps: PipelineDependency[];
  counts: Record<DependencyType, number>;
  /** Source rows/dependencies already processed. */
  rowCount: number;
  lastRow: PipelineRow | null;
  depCount: number;
};

const emptyJoined = (): JoinedState => ({
  rows: [],
  indexById: new Map(),
  deps: [],
  counts: { RAW: 0, WAR: 0, WAW: 0 },
  rowCount: 0,
  lastRow: null,
  depCount: 0,
});
let joinedState = emptyJoined();

/*
 * Shown rows, their indexes and the dependencies between them. Rows and dependencies
 * are only ever appended (until a reset), so each refresh only processes the new
 * ones instead of the whole execution. A new object is returned every time so that
 * everything depending on it updates.
 */
const joined = computed(() => {
  const source = snapshot.value.rows;
  const deps = snapshot.value.dependencies;
  const inputs = { map: addressMap.value, mode: props.instructionDisplayMode };
  let state = joinedState;
  const inputsChanged = joinCacheInputs?.map !== inputs.map || joinCacheInputs.mode !== inputs.mode;
  const restarted =
    source.length < state.rowCount ||
    deps.length < state.depCount ||
    (state.rowCount > 0 && source[state.rowCount - 1] !== state.lastRow);
  if (inputsChanged) {
    joinCache = new WeakMap();
    joinCacheInputs = inputs;
  }
  if (inputsChanged || restarted) state = joinedState = emptyJoined();

  for (let i = state.rowCount; i < source.length; i += 1) {
    const row = source[i]!;
    let shown = joinCache.get(row);
    if (shown === undefined) {
      shown = joinRow(row);
      joinCache.set(row, shown);
    }
    if (shown) {
      state.indexById.set(shown.id, state.rows.length);
      state.rows.push(shown);
    }
  }
  state.rowCount = source.length;
  state.lastRow = source[source.length - 1] ?? null;

  for (let i = state.depCount; i < deps.length; i += 1) {
    const dep = deps[i]!;
    if (state.indexById.has(dep.fromId) && state.indexById.has(dep.toId)) {
      state.deps.push(dep);
      state.counts[dep.type] += 1;
    }
  }
  state.depCount = deps.length;

  return { rows: state.rows, indexById: state.indexById, deps: state.deps, counts: { ...state.counts } };
});

watch(joined, ({ rows, indexById }) => {
  if (rows.length === 0) resetAllArcs();
  if (selectedRowId.value !== null && !indexById.has(selectedRowId.value)) {
    selectedRowId.value = null;
  }
});

// The stage names (and so the cell width) or the window size changed: measure again.
watch([cycleWidth, isWindowExpanded], () => {
  nextTick(() => {
    syncViewport();
    measure();
  });
});
// First rows rendered: real sizes are known now.
watch(
  () => joined.value.rows.length > 0 && totalCycles.value > 1,
  ready => {
    if (ready) nextTick(measure);
  },
);

/** Token shown in a cycle: future cycles stay hidden while stepping cycle by cycle. */
function visibleToken(row: PipelineRow, cycle: number): string {
  const limit = snapshot.value.revealCycleLimit;
  if (snapshot.value.phaseSteppingActive && limit !== null && cycle > limit) {
    return "";
  }
  return tokenAt(row, cycle);
}

function timelineCellClass(token: string) {
  if (token === "STALL") return "tl-stall";
  if (token === "FLUSH") return "tl-flush";
  // Sub-stages and merged stages ("EX2", "EX/MEM") take the colour of their first function.
  const role = stageRoles(token)[0];
  return role ? `tl-${role.toLowerCase()}` : "";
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
            <span class="dep-count">{{ joined.counts[type] }}</span>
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
    <div v-else-if="joined.rows.length === 0" class="timeline-empty">No executed instructions yet.</div>
    <div
      ref="timelineContainer"
      v-else
      class="timeline-container"
      :style="{ '--cycle-w': `${cycleWidth}px` }"
      @scroll.passive="onScroll"
    >
      <!-- Full size of the table; only the part in view is rendered, at its place. -->
      <div class="table-sizer" :style="{ width: `${fullSize.width}px`, height: `${fullSize.height}px` }">
      <div
        class="table-wrap"
        :style="{ left: `${windowOffset.left}px`, top: `${windowOffset.top}px` }"
      >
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
            v-for="row in renderedRows"
            :key="row.id"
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
              <div class="inst-inner">
                <span class="inst-id-box">{{ row.flushed ? "✕" : `I${row.id}` }}</span>
                <span class="inst-text">{{ row.asm }}</span>
              </div>
            </td>
            <td
              v-for="cycle in timelineHeaders"
              :key="cycle"
              :class="[
                timelineCellClass(visibleToken(row, cycle)),
                { 'cycle-selected': cycle === shownCycle },
              ]"
            >
              {{ visibleToken(row, cycle) }}
            </td>
          </tr>
        </tbody>
      </table>

      <!-- Dependency arrows, positioned over the rendered cells -->
      <svg
        class="dep-overlay"
        :width="overlaySize.width"
        :height="overlaySize.height"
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
  </div>
</template>

<style scoped lang="scss">
.timeline-block {
  // Layout follows the space this view gets, not the window (phones, split panes).
  container-type: inline-size;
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

.table-sizer {
  position: relative;
  min-width: 100%;
}

/* Rendered part of the table, placed where it belongs in the full-size table. */
.table-wrap {
  position: absolute;
  width: max-content;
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
  table-layout: fixed;
  width: max-content;
  font-size: 0.74rem;

  /* Every cycle cell has the same size: positions follow from row and cycle numbers. */
  th,
  td {
    border: 1px solid rgba(0, 0, 0, 0.1);
    padding: 2px 4px;
    text-align: center;
    width: var(--cycle-w, 41px);
    min-width: var(--cycle-w, 41px);
    max-width: var(--cycle-w, 41px);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: clip;
  }

  tbody tr {
    height: 29px;
  }

  .sticky-col {
    position: sticky;
    left: 0;
    background: var(--bs-body-bg);
    z-index: 3;
    text-align: left;
    width: 280px;
    min-width: 280px;
    max-width: 280px;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  /* A real table cell (a flex one would not stick to the left while scrolling). */
  .inst-cell {
    font-family: inherit;
    font-size: 0.96rem;
    font-weight: 500;
  }

  .inst-inner {
    display: flex;
    align-items: center;
    gap: 0.45rem;
    min-width: 0;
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

/*
 * Narrow (phones): a thinner instruction column leaves room for the cycles, and the
 * tools wrap under the title. Positions are measured, so nothing else changes.
 */
@container (max-width: 640px) {
  .timeline-header {
    flex-wrap: wrap;
    row-gap: 0.3rem;
  }

  .timeline-tools {
    flex: 1 1 100%;
    justify-content: space-between;
  }

  .tools-label {
    display: none;
  }

  .timeline-table .sticky-col {
    width: 150px;
    min-width: 150px;
    max-width: 150px;
  }

  .timeline-table .inst-cell {
    font-size: 0.8rem;
  }

  .timeline-table .inst-inner {
    gap: 0.3rem;
  }

  .timeline-table .inst-id-box {
    min-width: 1.8rem;
    height: 1.25rem;
    font-size: 0.7rem;
  }
}
</style>
