/**
 * Cycle shown by the ILP view, shared by the stage view and the timeline so that
 * both point at the same cycle.
 *
 * `pinnedCycle` is null while following the execution live; it holds a cycle number
 * once the user picks one (stage view controls or a timeline column header).
 */
import { ref } from "vue";
import { getPipelineSnapshot, setPipelineConfig } from "@/core/executor/pipeline.mts";
import { coreEvents, CoreEventTypes } from "@/core/events.mts";

export const pinnedCycle = ref<number | null>(null);

type Snapshot = ReturnType<typeof getPipelineSnapshot>;

/** Last cycle that can be shown: the revealed one while stepping cycle by cycle. */
export function liveCycle(snapshot: Snapshot): number {
  return snapshot.phaseSteppingActive && snapshot.revealCycleLimit !== null
    ? snapshot.revealCycleLimit
    : snapshot.counters.totalCycles;
}

/** Cycle to display: the pinned one, never beyond what has been simulated/revealed. */
export function displayedCycle(snapshot: Snapshot): number {
  const live = liveCycle(snapshot);
  return pinnedCycle.value === null ? live : Math.min(Math.max(1, pinnedCycle.value), live);
}

export function pinCycle(cycle: number | null): void {
  pinnedCycle.value = cycle;
}

/**
 * Calls `callback` after the simulator changes, at most once per animation frame.
 *
 * The core notifies every executed instruction, and Run executes them in batches of
 * many in one go: refreshing on each one would redo the views hundreds of times per
 * frame, only the last of which is ever painted. Returns the unsubscribe function.
 */
export function onSimulatorChange(callback: () => void): () => void {
  let frame: number | null = null;
  const schedule =
    typeof requestAnimationFrame === "function"
      ? requestAnimationFrame
      : (fn: FrameRequestCallback) => setTimeout(() => fn(performance.now()), 16) as unknown as number;
  const cancel =
    typeof cancelAnimationFrame === "function" ? cancelAnimationFrame : (id: number) => clearTimeout(id);

  const handler = () => {
    if (frame !== null) return;
    frame = schedule(() => {
      frame = null;
      callback();
    });
  };
  coreEvents.on(CoreEventTypes.STATS_UPDATED, handler);
  return () => {
    coreEvents.off(CoreEventTypes.STATS_UPDATED, handler);
    if (frame !== null) cancel(frame);
    frame = null;
  };
}

/*
 * The pipeline is simulated only while a pipeline view is open (the desktop ILP view
 * or the mobile one). Both may briefly coexist, e.g. rotating a tablet swaps one for
 * the other and the new one can be created before the old one is gone: count the
 * open views so closing the old one does not switch the pipeline off.
 */
let openPipelineViews = 0;

export function acquirePipeline(): void {
  openPipelineViews += 1;
  if (openPipelineViews === 1) setPipelineConfig({ enabled: true });
}

export function releasePipeline(): void {
  openPipelineViews = Math.max(0, openPipelineViews - 1);
  if (openPipelineViews === 0) setPipelineConfig({ enabled: false });
}
