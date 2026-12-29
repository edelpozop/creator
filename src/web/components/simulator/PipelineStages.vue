<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, shallowRef, watch } from "vue";
import {
  getPipelineSnapshot,
  rowsAtCycle,
  stageRoles,
  type LogicalStage,
  type PipelineRow,
} from "@/core/executor/pipeline.mts";
import { displayedCycle, liveCycle, onSimulatorChange, pinCycle, pinnedCycle } from "./pipelineCycle";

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

const ROLE_TITLES: Record<LogicalStage, string> = {
  IF: "Instruction Fetch",
  ID: "Instruction Decode",
  EX: "Execute",
  MEM: "Memory Access",
  WB: "Write Back",
};

// Snapshots are immutable: a shallow ref avoids making thousands of rows reactive.
const snapshot = shallowRef(getPipelineSnapshot());

/** Physical stages of the current design ("IF1", "IF2", "EX/MEM"...), with display data. */
const stages = computed(() =>
  snapshot.value.stages.map(stage => ({
    name: stage.name,
    roles: stage.roles,
    title: stage.roles.map(role => ROLE_TITLES[role]).join(" + "),
    cls: `st-${stage.roles[0]!.toLowerCase()}`,
  })),
);
const stageNames = computed(() => new Set(stages.value.map(stage => stage.name)));
/** First stage that executes: operands are bypassed into it. */
const firstExecuteStage = computed(
  () => stages.value.find(stage => stage.roles.includes("EX"))?.name ?? "",
);
/** Many stages: narrower boxes without the long title. */
const compact = computed(() => stages.value.length > 6);

function refresh() {
  snapshot.value = getPipelineSnapshot();
}

let unsubscribe: (() => void) | null = null;
onMounted(() => {
  unsubscribe = onSimulatorChange(refresh);
  refresh();
});

onBeforeUnmount(() => {
  unsubscribe?.();
});

const live = computed(() => liveCycle(snapshot.value));
const cycle = computed(() => displayedCycle(snapshot.value));
const following = computed(() => pinnedCycle.value === null);

// A reset program starts over: go back to following the execution.
watch(
  () => snapshot.value.rows.length,
  length => {
    if (length === 0) pinCycle(null);
  },
);

function goTo(target: number) {
  const clamped = Math.min(Math.max(1, target), live.value);
  // Reaching the newest cycle means following the execution again.
  pinCycle(clamped >= live.value ? null : clamped);
}

function onSlider(event: Event) {
  goTo(Number((event.target as HTMLInputElement).value));
}

/** Instruction text in the user's chosen form (as written / as loaded), by PC. */
const textByPc = computed(() => {
  const map = new Map<string, string>();
  for (const ins of props.instructions as any[]) {
    const key = String(ins.Address || "").trim().toLowerCase();
    const text =
      props.instructionDisplayMode === "loaded"
        ? ins.loaded || ins.user
        : ins.user || ins.loaded;
    if (text && (!map.has(key) || ins.visible === true)) map.set(key, text);
  }
  return map;
});

function instructionText(row: { pc: string; asm: string; flushed?: boolean }): string {
  const text = textByPc.value.get(String(row.pc || "").trim().toLowerCase());
  if (text) return text;
  return row.flushed ? "(wrong path)" : row.asm;
}

/** Length of the run of `token` around index `idx` of the row's tokens, and the position of `idx` in it. */
function runInfo(tokens: readonly string[], idx: number, token: string) {
  let start = idx;
  while (start > 0 && tokens[start - 1] === token) start -= 1;
  let end = idx;
  while (end + 1 < tokens.length && tokens[end + 1] === token) end += 1;
  return { step: idx - start + 1, total: end - start + 1 };
}

/** Stage the instruction was in before a STALL/FLUSH token at `idx`. */
function stageBefore(tokens: readonly string[], idx: number): string {
  for (let j = idx - 1; j >= 0; j -= 1) {
    const token = tokens[j] ?? "";
    if (stageNames.value.has(token)) return token;
  }
  return stages.value[0]?.name ?? "";
}

/** Last cycle in which the row writes back (0 if it never does). */
function lastWriteBack(row: PipelineRow): number {
  const idx = row.tokens.findLastIndex(token => stageRoles(token).includes("WB"));
  return idx < 0 ? 0 : row.start + idx;
}

type Occupant = {
  id: number;
  pc: string;
  text: string;
  status: "work" | "stall" | "flush";
  step: number;
  total: number;
  reason: string;
  forwards: string[];
};

/** Most recent hazard/structural event for instruction `id` up to the shown cycle. */
function stallReason(id: number, upTo: number): string {
  const mention = new RegExp(`\\bI${id}\\b`);
  let found = "";
  for (const event of snapshot.value.events) {
    const match = /^C(\d+):\s*(.*)$/.exec(event);
    if (!match) continue;
    if (Number(match[1]) > upTo) continue;
    const text = match[2] ?? "";
    if (mention.test(text) && /stall|waits/i.test(text)) found = text;
  }
  return found;
}

const occupancy = computed(() => {
  const byStage: Record<string, Occupant[]> = {};
  for (const stage of stages.value) byStage[stage.name] = [];
  const c = cycle.value;
  if (c <= 0) return byStage;
  const cfg = snapshot.value.config;
  // Only the instructions in flight in this cycle, not the whole execution.
  const active = rowsAtCycle(snapshot.value.rows, c);
  const activeById = new Map<number, PipelineRow>(active.map(row => [row.id, row]));

  for (const row of active) {
    const idx = c - row.start;
    const token = row.tokens[idx];
    if (!token) continue;

    let stage: string;
    let status: Occupant["status"] = "work";
    let run = { step: 1, total: 1 };
    if (token === "STALL") {
      stage = stageBefore(row.tokens, idx);
      status = "stall";
      run = runInfo(row.tokens, idx, "STALL");
    } else if (token === "FLUSH") {
      stage = stageBefore(row.tokens, idx);
      status = "flush";
    } else if (stageNames.value.has(token)) {
      stage = token;
      run = runInfo(row.tokens, idx, token);
    } else {
      continue;
    }

    // Operands bypassed into EX on its first cycle (producer has not written back yet).
    const forwards: string[] = [];
    if (stage === firstExecuteStage.value && status === "work" && run.step === 1 && cfg.forwardingEnabled) {
      // Dependencies are recorded in program order: only the last ones can be this row's.
      const deps = snapshot.value.dependencies;
      for (let i = deps.length - 1; i >= 0 && deps[i]!.toId >= row.id; i -= 1) {
        const dep = deps[i]!;
        if (dep.type !== "RAW" || dep.toId !== row.id) continue;
        // A producer that has not written back yet is still in flight in this cycle.
        const producer = activeById.get(dep.fromId);
        if (producer && lastWriteBack(producer) >= c) forwards.push(`${dep.register} ← I${dep.fromId}`);
      }
    }

    (byStage[stage] ??= []).push({
      id: row.id,
      pc: row.pc,
      text: instructionText(row),
      status,
      step: run.step,
      total: run.total,
      reason: status === "stall" ? stallReason(row.id, c) : "",
      forwards,
    });
  }
  return byStage;
});

/** An empty stage behind a stalled/flushed one is a bubble, not just idle. */
function isBubble(stageIndex: number): boolean {
  for (let i = 0; i < stageIndex; i += 1) {
    if ((occupancy.value[stages.value[i]!.name] ?? []).some(o => o.status !== "work")) return true;
  }
  return false;
}
</script>

<template>
  <div class="stages-block">
    <div v-if="!snapshot.enabled" class="stages-empty">The pipeline is off.</div>
    <div v-else-if="live === 0" class="stages-empty">
      Run or step the program to see which instruction is in each stage.
    </div>
    <template v-else>
      <!-- Cycle navigation -->
      <div class="cycle-bar">
        <div class="cycle-buttons">
          <button title="First cycle" :disabled="cycle <= 1" @click="goTo(1)">
            <font-awesome-icon :icon="['fas', 'backward-step']" />
          </button>
          <button title="Previous cycle" :disabled="cycle <= 1" @click="goTo(cycle - 1)">
            <font-awesome-icon :icon="['fas', 'chevron-left']" />
          </button>
          <span class="cycle-label">
            Cycle <strong>{{ cycle }}</strong> <span class="cycle-total">/ {{ live }}</span>
          </span>
          <button title="Next cycle" :disabled="cycle >= live" @click="goTo(cycle + 1)">
            <font-awesome-icon :icon="['fas', 'chevron-right']" />
          </button>
        </div>
        <input
          class="cycle-slider"
          type="range"
          min="1"
          :max="live"
          :value="cycle"
          aria-label="Cycle"
          @input="onSlider"
        />
        <button
          class="live-btn"
          :class="{ on: following }"
          title="Follow the execution"
          @click="pinCycle(null)"
        >
          <span class="live-dot" /> Live
        </button>
      </div>

      <!-- The five stages, separated by pipeline registers -->
      <div class="stages-flow" :class="{ compact }">
        <template v-for="(stage, sIdx) in stages" :key="stage.name">
          <div
            class="stage-box"
            :class="[stage.cls, { idle: (occupancy[stage.name] ?? []).length === 0 }]"
          >
            <div class="stage-head" :title="stage.title">
              <span class="stage-name">{{ stage.name }}</span>
              <span class="stage-title">{{ stage.title }}</span>
            </div>

            <div class="stage-body">
              <div
                v-for="occ in occupancy[stage.name] ?? []"
                :key="occ.id"
                class="occupant"
                :class="`is-${occ.status}`"
                :title="`${occ.pc}  ${occ.text}${occ.reason ? '\n' + occ.reason : ''}`"
              >
                <div class="occ-top">
                  <span class="occ-id">{{ occ.id < 0 ? "✕" : `I${occ.id}` }}</span>
                  <span v-if="occ.status === 'stall'" class="badge-stall">
                    stall {{ occ.total > 1 ? `${occ.step}/${occ.total}` : "" }}
                  </span>
                  <span v-else-if="occ.status === 'flush'" class="badge-flush">flush</span>
                  <span v-else-if="occ.total > 1" class="badge-progress">
                    {{ occ.step }}/{{ occ.total }}
                  </span>
                </div>
                <div class="occ-text">{{ occ.text }}</div>
                <div v-if="occ.status === 'work' && occ.total > 1" class="progress">
                  <span :style="{ width: `${(occ.step / occ.total) * 100}%` }" />
                </div>
                <div v-if="occ.reason" class="occ-note">{{ occ.reason }}</div>
                <div v-for="fwd in occ.forwards" :key="fwd" class="occ-fwd">
                  <font-awesome-icon :icon="['fas', 'share']" /> {{ fwd }}
                </div>
              </div>

              <div v-if="(occupancy[stage.name] ?? []).length === 0" class="occ-empty">
                {{ isBubble(sIdx) ? "bubble" : "—" }}
              </div>
            </div>
          </div>

          <div
            v-if="sIdx < stages.length - 1"
            class="latch"
            :title="`Pipeline register ${stage.name} → ${stages[sIdx + 1]!.name}`"
            aria-hidden="true"
          >
            <span class="latch-bar" />
          </div>
        </template>
      </div>
    </template>
  </div>
</template>

<style scoped lang="scss">
.stages-block {
  // Layout follows the space this view gets, not the window (phones, split panes).
  container-type: inline-size;
  display: flex;
  flex-direction: column;
  gap: 0.45rem;
  font-size: 0.74rem;
  min-width: 0;
}

.stages-empty {
  padding: 0.7rem;
  font-size: 0.75rem;
  color: var(--bs-secondary-color);
}

/* ---------- Cycle navigation ---------- */
.cycle-bar {
  display: flex;
  align-items: center;
  gap: 0.6rem;
}

.cycle-buttons {
  display: inline-flex;
  align-items: center;
  gap: 0.15rem;

  button {
    width: 24px;
    height: 24px;
    border: 1px solid var(--bs-border-color);
    border-radius: 5px;
    background: var(--bs-body-bg);
    color: inherit;
    font-size: 0.66rem;
    display: inline-flex;
    align-items: center;
    justify-content: center;

    &:hover:not(:disabled) {
      background: var(--bs-tertiary-bg);
    }

    &:disabled {
      opacity: 0.4;
    }
  }
}

.cycle-label {
  min-width: 88px;
  text-align: center;
  font-variant-numeric: tabular-nums;

  strong {
    font-size: 0.9rem;
  }
}

.cycle-total {
  color: var(--bs-secondary-color);
}

.cycle-slider {
  flex: 1 1 auto;
  min-width: 80px;
  accent-color: var(--bs-primary, #0d6efd);
}

.live-btn {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
  border: 1px solid var(--bs-border-color);
  border-radius: 999px;
  background: transparent;
  color: var(--bs-secondary-color);
  padding: 1px 9px;
  font-size: 0.68rem;
  font-weight: 700;

  &.on {
    color: var(--bs-body-color);
    border-color: #2f9e44;
  }
}

.live-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--bs-secondary-color);

  .live-btn.on & {
    background: #2f9e44;
    box-shadow: 0 0 0 3px rgba(47, 158, 68, 0.25);
  }
}

/* ---------- Stages ---------- */
.stages-flow {
  display: flex;
  align-items: stretch;
  overflow-x: auto;
  padding-bottom: 2px;
}

.stage-box {
  --stage-color: 108, 117, 125;
  flex: 1 1 0;
  min-width: 120px;
  border-radius: 8px;
  border: 1px solid rgba(var(--stage-color), 0.5);
  background: rgba(var(--stage-color), 0.08);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  transition: background 0.15s;

  &.st-if { --stage-color: 13, 110, 253; }
  &.st-id { --stage-color: 111, 66, 193; }
  &.st-ex { --stage-color: 25, 135, 84; }
  &.st-mem { --stage-color: 230, 170, 0; }
  &.st-wb { --stage-color: 13, 170, 210; }

  &.idle {
    background: transparent;
    border-style: dashed;
  }
}

.stage-head {
  display: flex;
  align-items: baseline;
  gap: 0.35rem;
  padding: 0.25rem 0.45rem;
  background: rgba(var(--stage-color), 0.22);
  border-bottom: 1px solid rgba(var(--stage-color), 0.35);
  white-space: nowrap;
  overflow: hidden;
}

.stage-name {
  font-weight: 800;
  font-size: 0.8rem;
}

.stage-title {
  font-size: 0.6rem;
  color: var(--bs-secondary-color);
  overflow: hidden;
  text-overflow: ellipsis;
}

.stage-body {
  flex: 1 1 auto;
  padding: 0.35rem 0.4rem;
  display: flex;
  flex-direction: column;
  gap: 0.3rem;
  min-height: 72px;
}

.occupant {
  border-radius: 6px;
  padding: 0.3rem 0.4rem;
  background: var(--bs-body-bg);
  border: 1px solid rgba(var(--stage-color), 0.45);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.06);
  min-width: 0;

  &.is-stall {
    border-color: rgba(220, 53, 69, 0.7);
    background: rgba(220, 53, 69, 0.08);
  }

  &.is-flush {
    opacity: 0.65;

    .occ-text {
      text-decoration: line-through;
    }
  }
}

.occ-top {
  display: flex;
  align-items: center;
  gap: 0.3rem;
  margin-bottom: 0.15rem;
}

.occ-id {
  font-weight: 800;
  font-size: 0.68rem;
  padding: 0 5px;
  border-radius: 4px;
  border: 1px solid var(--bs-border-color);
  background: var(--bs-tertiary-bg);
}

%badge {
  margin-left: auto;
  font-size: 0.58rem;
  font-weight: 800;
  text-transform: uppercase;
  letter-spacing: 0.03em;
  padding: 0 5px;
  border-radius: 999px;
}

.badge-stall {
  @extend %badge;
  color: #fff;
  background: #dc3545;
}

.badge-flush {
  @extend %badge;
  color: #fff;
  background: #6c757d;
}

.badge-progress {
  @extend %badge;
  background: rgba(var(--stage-color), 0.2);
}

.occ-text {
  font-family: ui-monospace, "SF Mono", "Cascadia Code", Menlo, Consolas, monospace;
  font-size: 0.72rem;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.progress {
  height: 3px;
  margin-top: 0.25rem;
  border-radius: 999px;
  background: rgba(var(--stage-color), 0.15);
  overflow: hidden;

  span {
    display: block;
    height: 100%;
    background: rgb(var(--stage-color));
    transition: width 0.15s;
  }
}

.occ-note {
  margin-top: 0.2rem;
  font-size: 0.6rem;
  color: #dc3545;
  line-height: 1.25;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.occ-fwd {
  margin-top: 0.15rem;
  font-size: 0.62rem;
  font-weight: 700;
  color: rgb(var(--stage-color));
}

.occ-empty {
  flex: 1 1 auto;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 0.66rem;
  font-style: italic;
  color: var(--bs-secondary-color);
}

/* Deep pipelines: narrower boxes, no long titles */
.stages-flow.compact {
  .stage-box {
    min-width: 92px;
  }

  .stage-title {
    display: none;
  }

  .latch {
    flex-basis: 12px;
  }
}

/* Pipeline registers between stages */
.latch {
  flex: 0 0 18px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 0.25rem;
}

.latch-bar {
  width: 6px;
  flex: 1 1 auto;
  max-height: 60px;
  border-radius: 2px;
  background: var(--bs-secondary-bg);
  border: 1px solid var(--bs-border-color);
}

/*
 * Narrow (phones): stages stacked top to bottom, each one a row with its name on the
 * left, and the pipeline registers as horizontal bars between them.
 */
@container (max-width: 560px) {
  .cycle-bar {
    flex-wrap: wrap;
    row-gap: 0.35rem;
  }

  .cycle-slider {
    order: 3;
    flex-basis: 100%;
  }

  .live-btn {
    margin-left: auto;
  }

  .stages-flow,
  .stages-flow.compact {
    flex-direction: column;
    overflow-x: visible;

    .stage-box {
      flex: 0 0 auto;
      min-width: 0;
      flex-direction: row;
    }

    .stage-head {
      flex: 0 0 72px;
      flex-direction: column;
      align-items: flex-start;
      justify-content: center;
      border-bottom: 0;
      border-right: 1px solid rgba(var(--stage-color), 0.35);
      white-space: normal;
    }

    .stage-title {
      display: block;
      font-size: 0.6rem;
      line-height: 1.15;
    }

    .stage-body {
      min-width: 0;
      min-height: 0;
    }

    .latch {
      flex: 0 0 10px;
      flex-direction: row;
    }

    .latch-bar {
      width: auto;
      height: 4px;
      flex: 0 1 60px;
    }
  }
}
</style>
