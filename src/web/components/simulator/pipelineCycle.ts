/**
 * Cycle shown by the ILP view, shared by the stage view and the timeline so that
 * both point at the same cycle.
 *
 * `pinnedCycle` is null while following the execution live; it holds a cycle number
 * once the user picks one (stage view controls or a timeline column header).
 */
import { ref } from "vue";
import { getPipelineSnapshot } from "@/core/executor/pipeline.mts";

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
