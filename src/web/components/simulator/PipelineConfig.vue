<script setup lang="ts">
import { computed, ref, watch } from "vue";
import {
  getPipelineConfig,
  setPipelineConfig,
  getDefaultPipelineConfig,
  getPipelinePenalties,
  getPipelineStages,
  MAX_STAGE_DEPTH,
  PIPELINE_LAYOUTS,
  PIPELINE_PRESETS,
  type LogicalStage,
  type PipelineConfig,
  type PipelineLayout,
  type PipelinePresetId,
} from "@/core/executor/pipeline.mts";

const emit = defineEmits<{
  (e: "update-instruction-display-mode", mode: "user" | "loaded"): void;
}>();

const COLLAPSED_KEY = "creator-ilp-config-collapsed";

const pipelineConfig = ref(getPipelineConfig());
const instructionDisplayMode = ref<"user" | "loaded">("user");
const selectedPreset = ref<PipelinePresetId | "">("");
// Until the user opens or closes it, start collapsed where screen space is short
// (tablets, phones, low windows): the pipeline itself matters more there.
const savedCollapsed = localStorage.getItem(COLLAPSED_KEY);
const collapsed = ref(
  savedCollapsed === null
    ? window.innerWidth < 1200 || window.innerHeight < 900
    : savedCollapsed === "true",
);
const defaults = getDefaultPipelineConfig();

const presetEntries = Object.entries(PIPELINE_PRESETS) as [
  PipelinePresetId,
  (typeof PIPELINE_PRESETS)[PipelinePresetId],
][];

type LatencyKey =
  | "ifCycles"
  | "idCycles"
  | "exAluCycles"
  | "exMulCycles"
  | "exDivCycles"
  | "memReadCycles"
  | "memWriteCycles"
  | "wbCycles";
type DepthKey = "depthIF" | "depthID" | "depthEX" | "depthMEM" | "depthWB";
type NumberKey = LatencyKey | DepthKey;
type Field = { key: LatencyKey; label: string; title: string };

/** Latency inputs of each function. */
const ROLE_FIELDS: Record<LogicalStage, Field[]> = {
  IF: [{ key: "ifCycles", label: "", title: "Instruction fetch" }],
  ID: [{ key: "idCycles", label: "", title: "Decode / register read" }],
  EX: [
    { key: "exAluCycles", label: "ALU", title: "Integer ALU operations" },
    { key: "exMulCycles", label: "MUL", title: "Multiplications (non-pipelined unit)" },
    { key: "exDivCycles", label: "DIV", title: "Divisions (non-pipelined unit)" },
  ],
  MEM: [
    { key: "memReadCycles", label: "Read", title: "Loads" },
    { key: "memWriteCycles", label: "Write", title: "Stores" },
  ],
  WB: [{ key: "wbCycles", label: "", title: "Register write-back" }],
};

const layoutEntries = Object.entries(PIPELINE_LAYOUTS) as [
  PipelineLayout,
  (typeof PIPELINE_LAYOUTS)[PipelineLayout],
][];

/** Stages of the chosen design, each with its depth and the latencies of its functions. */
const groups = computed(() =>
  PIPELINE_LAYOUTS[pipelineConfig.value.layout].groups.map(roles => {
    const merged = roles.length > 1;
    return {
      name: roles.join("/"),
      cls: `st-${roles[0]!.toLowerCase()}`,
      depthKey: `depth${roles[0]!}` as DepthKey,
      // In a merged stage, unlabeled single inputs get the function name ("WB").
      fields: roles.flatMap(role =>
        ROLE_FIELDS[role].map(field => ({
          ...field,
          label: field.label || (merged ? role : ""),
        })),
      ),
    };
  }),
);

/** Physical stages of the current configuration ("IF1", "IF2", "EX/MEM"...). */
const physicalStages = computed(() => getPipelineStages(pipelineConfig.value));

/** Hazard costs that follow from the current structure, shown under the table. */
const penalties = computed(() => getPipelinePenalties(pipelineConfig.value));
const cycles = (n: number) => `${n} cycle${n === 1 ? "" : "s"}`;

/** Sub-stage names of one design group, shown when it is split. */
function subStageNames(groupIndex: number): string[] {
  return physicalStages.value.filter(stage => stage.group === groupIndex).map(stage => stage.name);
}

const branchStages: PipelineConfig["branchResolveStage"][] = ["IF", "ID", "EX"];
const predictionPolicies: {
  value: PipelineConfig["branchPredictionPolicy"];
  label: string;
}[] = [
  { value: "static_not_taken", label: "Not taken" },
  { value: "static_taken", label: "Taken" },
];

const presetDescription = computed(() =>
  selectedPreset.value
    ? PIPELINE_PRESETS[selectedPreset.value].description
    : "Custom values.",
);

/** One-line summary shown in the header while the panel is collapsed. */
const summary = computed(() => {
  const c = pipelineConfig.value;
  return [
    selectedPreset.value ? PIPELINE_PRESETS[selectedPreset.value].label : "Custom",
    `${physicalStages.value.length} stages`,
    c.forwardingEnabled ? "Forwarding" : "No forwarding",
    `Branch ${c.branchResolveStage} · ${c.branchPredictionPolicy === "static_taken" ? "taken" : "not taken"}`,
    ...(c.structuralUnifiedMemory ? ["Unified memory"] : []),
  ];
});

const maxFor = (key: NumberKey) => (key.startsWith("depth") ? MAX_STAGE_DEPTH : 64);

function isChanged(key: NumberKey): boolean {
  return pipelineConfig.value[key] !== defaults[key];
}

function step(key: NumberKey, delta: number) {
  const current = Number(pipelineConfig.value[key]) || 1;
  pipelineConfig.value[key] = Math.min(maxFor(key), Math.max(1, current + delta));
}

function sanitize(key: NumberKey) {
  const value = Math.floor(Number(pipelineConfig.value[key]));
  pipelineConfig.value[key] =
    Number.isFinite(value) && value >= 1 ? Math.min(maxFor(key), value) : 1;
}

function applyPreset(presetId: PipelinePresetId | "") {
  if (!presetId) return;
  pipelineConfig.value = {
    ...pipelineConfig.value,
    ...PIPELINE_PRESETS[presetId].config,
  };
}

function resetPipelineDefaults() {
  selectedPreset.value = "";
  pipelineConfig.value = {
    ...getDefaultPipelineConfig(),
    // On/off is owned by the ILP view (on while it is open), not by this panel.
    enabled: pipelineConfig.value.enabled,
  };
}

function toggleCollapsed() {
  collapsed.value = !collapsed.value;
  localStorage.setItem(COLLAPSED_KEY, String(collapsed.value));
}

watch(
  pipelineConfig,
  () => {
    // Never send `enabled`: the ILP view turns the pipeline on/off with the tab.
    const { enabled: _enabled, ...timing } = pipelineConfig.value;
    setPipelineConfig(timing);
    // Fall back to "Custom" once the user edits a value away from the preset.
    if (selectedPreset.value) {
      const preset = PIPELINE_PRESETS[selectedPreset.value].config;
      const matches = (Object.keys(preset) as (keyof typeof preset)[]).every(
        key => pipelineConfig.value[key] === preset[key],
      );
      if (!matches) selectedPreset.value = "";
    }
  },
  { deep: true },
);

watch(selectedPreset, applyPreset);

watch(instructionDisplayMode, mode => {
  // Parent ILP view uses this to synchronize instruction text in both tables.
  emit("update-instruction-display-mode", mode);
});
</script>

<template>
  <div class="ilp-config" :class="{ collapsed }">
    <!-- Header: title, collapse, master switch, reset -->
    <div class="cfg-header">
      <button
        class="icon-btn"
        :title="collapsed ? 'Show configuration' : 'Hide configuration'"
        @click="toggleCollapsed"
      >
        <font-awesome-icon :icon="['fas', collapsed ? 'chevron-right' : 'chevron-down']" />
      </button>
      <span class="cfg-title">
        <font-awesome-icon :icon="['fas', 'sliders']" />
        ILP Configuration
      </span>
      <button class="ghost-btn" title="Restore default values" @click="resetPipelineDefaults">
        <font-awesome-icon :icon="['fas', 'rotate-left']" />
        Defaults
      </button>

      <div v-if="collapsed" class="cfg-summary">
        <span v-for="item in summary" :key="item" class="chip">{{ item }}</span>
      </div>
    </div>

    <div v-show="!collapsed" class="cfg-body">
      <div class="cfg-grid">
        <!-- Execution model -->
        <section class="cfg-card">
          <h6>Execution</h6>

          <label class="field-label" for="ilp-preset">Preset</label>
          <select id="ilp-preset" v-model="selectedPreset" class="cfg-select">
            <option value="">Custom</option>
            <option v-for="[id, preset] in presetEntries" :key="id" :value="id">
              {{ preset.label }}
            </option>
          </select>
          <p class="field-help clamp" :title="presetDescription">{{ presetDescription }}</p>

          <label class="switch">
            <input v-model="pipelineConfig.forwardingEnabled" type="checkbox" />
            <span class="track"><span class="thumb" /></span>
            <span class="switch-text">
              Forwarding
              <small>Bypass results without waiting for WB</small>
            </span>
          </label>
          <label class="switch">
            <input v-model="pipelineConfig.structuralUnifiedMemory" type="checkbox" />
            <span class="track"><span class="thumb" /></span>
            <span class="switch-text">
              Unified memory
              <small>IF and MEM share one port</small>
            </span>
          </label>
        </section>

        <!-- Branch handling and what the tables show -->
        <section class="cfg-card cfg-branches">
          <h6>Branches</h6>

          <span class="field-label">Resolved in</span>
          <div class="segmented" role="radiogroup" aria-label="Branch resolve stage">
            <button
              v-for="stage in branchStages"
              :key="stage"
              role="radio"
              :aria-checked="pipelineConfig.branchResolveStage === stage"
              :class="{ active: pipelineConfig.branchResolveStage === stage }"
              @click="pipelineConfig.branchResolveStage = stage"
            >
              {{ stage }}
            </button>
          </div>

          <span class="field-label">Static prediction</span>
          <div class="segmented" role="radiogroup" aria-label="Branch prediction">
            <button
              v-for="policy in predictionPolicies"
              :key="policy.value"
              role="radio"
              :aria-checked="pipelineConfig.branchPredictionPolicy === policy.value"
              :class="{ active: pipelineConfig.branchPredictionPolicy === policy.value }"
              @click="pipelineConfig.branchPredictionPolicy = policy.value"
            >
              {{ policy.label }}
            </button>
          </div>

          <span class="field-label">Instruction text</span>
          <div class="segmented" role="radiogroup" aria-label="Instruction text">
            <button
              role="radio"
              :aria-checked="instructionDisplayMode === 'user'"
              :class="{ active: instructionDisplayMode === 'user' }"
              @click="instructionDisplayMode = 'user'"
            >
              User
            </button>
            <button
              role="radio"
              :aria-checked="instructionDisplayMode === 'loaded'"
              :class="{ active: instructionDisplayMode === 'loaded' }"
              @click="instructionDisplayMode = 'loaded'"
            >
              Loaded
            </button>
          </div>
        </section>

        <!-- Pipeline structure: one column per stage, fixed rows -->
        <section class="cfg-card cfg-structure">
          <div class="structure-head">
            <h6>Pipeline structure</h6>
            <div class="segmented small" role="radiogroup" aria-label="Pipeline design">
              <button
                v-for="[id, layout] in layoutEntries"
                :key="id"
                role="radio"
                :aria-checked="pipelineConfig.layout === id"
                :class="{ active: pipelineConfig.layout === id }"
                :title="layout.description"
                @click="pipelineConfig.layout = id"
              >
                {{ layout.label }}
              </button>
            </div>
            <span class="stage-count" :title="physicalStages.map(st => st.name).join(' · ')">
              {{ physicalStages.length }} physical stages
            </span>
          </div>

          <div class="structure-scroll">
            <div
              class="structure-table"
              :style="{
                gridTemplateColumns: `auto repeat(${groups.length}, minmax(max-content, 1fr))`,
                '--st-rows': groups.length + 1,
              }"
            >
              <!-- Row 1: stage and its sub-stages -->
              <span />
              <div
                v-for="(group, gIdx) in groups"
                :key="`h-${group.name}`"
                class="st-head"
                :class="group.cls"
              >
                <span class="stage-name">{{ group.name }}</span>
                <span v-if="pipelineConfig[group.depthKey] > 1" class="substages">
                  <span v-for="name in subStageNames(gIdx)" :key="name">{{ name }}</span>
                </span>
              </div>

              <!-- Row 2: depth (pipelined sub-stages) -->
              <span
                class="row-label"
                title="Split the stage into pipelined sub-stages of one cycle each: they overlap"
              >
                Depth
              </span>
              <div
                v-for="group in groups"
                :key="`d-${group.name}`"
                class="st-cell"
                :class="group.cls"
              >
                <div class="stepper depth" :class="{ changed: isChanged(group.depthKey) }">
                  <button
                    :disabled="pipelineConfig[group.depthKey] <= 1"
                    :aria-label="`Fewer ${group.name} sub-stages`"
                    @click="step(group.depthKey, -1)"
                  >
                    −
                  </button>
                  <input
                    v-model.number="pipelineConfig[group.depthKey]"
                    type="number"
                    min="1"
                    :max="MAX_STAGE_DEPTH"
                    :aria-label="`${group.name} sub-stages`"
                    @blur="sanitize(group.depthKey)"
                  />
                  <button
                    :disabled="pipelineConfig[group.depthKey] >= MAX_STAGE_DEPTH"
                    :aria-label="`More ${group.name} sub-stages`"
                    @click="step(group.depthKey, 1)"
                  >
                    +
                  </button>
                </div>
              </div>

              <!-- Row 3: cycles of each function, side by side -->
              <span
                class="row-label"
                title="Cycles the stage takes: slower, without overlap (non-pipelined)"
              >
                Cycles
              </span>
              <div
                v-for="group in groups"
                :key="`c-${group.name}`"
                class="st-cell st-fields"
                :class="group.cls"
              >
                <div
                  v-for="field in group.fields"
                  :key="field.key"
                  class="stage-field"
                  :title="`${field.title}: cycles`"
                >
                  <span v-if="field.label" class="stage-field-label">{{ field.label }}</span>
                  <div class="stepper" :class="{ changed: isChanged(field.key) }">
                    <button
                      :disabled="pipelineConfig[field.key] <= 1"
                      :aria-label="`Decrease ${group.name} ${field.label}`"
                      @click="step(field.key, -1)"
                    >
                      −
                    </button>
                    <input
                      v-model.number="pipelineConfig[field.key]"
                      type="number"
                      min="1"
                      :aria-label="`${group.name} ${field.label} cycles`"
                      @blur="sanitize(field.key)"
                    />
                    <button
                      :aria-label="`Increase ${group.name} ${field.label}`"
                      @click="step(field.key, 1)"
                    >
                      +
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <!-- What this structure costs, computed live -->
          <div class="penalties" aria-live="polite">
            <span class="penalties-label">With this structure</span>
            <span
              class="penalty"
              :class="{ zero: penalties.loadUse === 0 }"
              title="Stalls of an instruction that uses the value loaded by the instruction right before it"
            >
              Load-use <strong>{{ cycles(penalties.loadUse) }}</strong>
            </span>
            <span
              class="penalty"
              :class="{ zero: penalties.aluToAlu === 0 }"
              title="Stalls between two dependent ALU instructions in a row"
            >
              ALU → ALU <strong>{{ cycles(penalties.aluToAlu) }}</strong>
            </span>
            <span
              class="penalty"
              :class="{ zero: penalties.mispredict === 0 }"
              title="Cycles lost by a mispredicted branch"
            >
              Mispredict <strong>{{ cycles(penalties.mispredict) }}</strong>
            </span>
            <span
              class="penalty neutral"
              title="Extra cycles until the first instruction completes: N instructions take N + this"
            >
              Fill <strong>{{ cycles(penalties.fill) }}</strong>
            </span>
          </div>
        </section>
      </div>
    </div>
  </div>
</template>

<style scoped lang="scss">
$accent: var(--bs-primary, #0d6efd);

.ilp-config {
  border: 1px solid var(--bs-border-color);
  border-radius: 10px;
  background: var(--bs-body-bg);
  font-size: 0.74rem;
}

/* ---------- Header ---------- */
.cfg-header {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  padding: 0.4rem 0.6rem;
  flex-wrap: wrap;
}

.ilp-config:not(.collapsed) .cfg-header {
  border-bottom: 1px solid var(--bs-border-color);
}

.cfg-title {
  font-weight: 700;
  font-size: 0.8rem;
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
}

.cfg-summary {
  margin-left: auto;
  display: flex;
  flex-wrap: wrap;
  gap: 0.3rem;
  min-width: 0;
}

.chip {
  padding: 1px 8px;
  border-radius: 999px;
  background: var(--bs-tertiary-bg);
  border: 1px solid var(--bs-border-color);
  font-size: 0.66rem;
  color: var(--bs-secondary-color);
  white-space: nowrap;
}

.icon-btn,
.ghost-btn {
  border: 1px solid transparent;
  background: transparent;
  color: inherit;
  border-radius: 6px;
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
  font-size: 0.7rem;
  font-weight: 600;

  &:hover {
    background: var(--bs-tertiary-bg);
    border-color: var(--bs-border-color);
  }
}

.icon-btn {
  width: 24px;
  height: 24px;
  justify-content: center;
}

.ghost-btn {
  padding: 3px 8px;
}

/* ---------- Body ---------- */
.cfg-body {
  padding: 0.55rem 0.6rem 0.6rem;
}

.cfg-grid {
  display: grid;
  // Room for the controls to breathe; the structure table takes the rest.
  grid-template-columns: minmax(210px, 1fr) minmax(170px, 0.65fr) minmax(0, 2.8fr);
  gap: 0.55rem;
}

.cfg-card {
  border: 1px solid var(--bs-border-color);
  border-radius: 8px;
  padding: 0.5rem 0.6rem;
  background: var(--bs-tertiary-bg);
  display: flex;
  flex-direction: column;
  gap: 0.3rem;
  min-width: 0;
  transition: opacity 0.15s;

  h6 {
    margin: 0 0 0.15rem;
    font-size: 0.64rem;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--bs-secondary-color);

    small {
      text-transform: none;
      letter-spacing: 0;
      font-weight: 500;
      opacity: 0.8;
    }
  }
}

.field-label {
  font-size: 0.68rem;
  font-weight: 600;
  margin-top: 0.15rem;
}

.field-help {
  margin: 0;
  font-size: 0.64rem;
  color: var(--bs-secondary-color);
  line-height: 1.3;
}

.cfg-select {
  padding: 3px 6px;
  border-radius: 6px;
  border: 1px solid var(--bs-border-color);
  background: var(--bs-body-bg);
  color: var(--bs-body-color);
  font-size: 0.72rem;
}

/* ---------- Switch ---------- */
.switch {
  display: flex;
  align-items: center;
  gap: 0.45rem;
  cursor: pointer;
  margin-top: 0.2rem;

  input {
    position: absolute;
    opacity: 0;
    pointer-events: none;
  }

  .track {
    flex: 0 0 auto;
    width: 28px;
    height: 16px;
    border-radius: 999px;
    background: var(--bs-secondary-bg);
    border: 1px solid var(--bs-border-color);
    position: relative;
    transition: background 0.15s;
  }

  .thumb {
    position: absolute;
    top: 1px;
    left: 1px;
    width: 12px;
    height: 12px;
    border-radius: 50%;
    background: var(--bs-body-bg);
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.3);
    transition: transform 0.15s;
  }

  input:checked + .track {
    background: $accent;
    border-color: $accent;
  }

  input:checked + .track .thumb {
    transform: translateX(12px);
  }

  input:focus-visible + .track {
    outline: 2px solid $accent;
    outline-offset: 2px;
  }

  input:disabled + .track {
    opacity: 0.5;
  }

  &:has(input:disabled) {
    cursor: not-allowed;
  }
}

.switch-text {
  display: flex;
  flex-direction: column;
  font-weight: 600;
  line-height: 1.2;

  small {
    font-weight: 400;
    font-size: 0.63rem;
    color: var(--bs-secondary-color);
  }
}

/* ---------- Segmented control ---------- */
.segmented {
  display: inline-flex;
  border: 1px solid var(--bs-border-color);
  border-radius: 6px;
  overflow: hidden;
  background: var(--bs-body-bg);
  align-self: flex-start;

  button {
    border: 0;
    background: transparent;
    color: inherit;
    padding: 3px 10px;
    font-size: 0.7rem;
    font-weight: 600;

    & + button {
      border-left: 1px solid var(--bs-border-color);
    }

    &:hover:not(:disabled):not(.active) {
      background: var(--bs-tertiary-bg);
    }

    &.active {
      background: $accent;
      color: #fff;
    }

    &:disabled {
      cursor: not-allowed;
    }
  }
}

/* ---------- Stage colours (shared by the structure table cells) ---------- */
.st-head,
.st-cell {
  --stage-color: 108, 117, 125;

  &.st-if { --stage-color: 13, 110, 253; }
  &.st-id { --stage-color: 111, 66, 193; }
  &.st-ex { --stage-color: 25, 135, 84; }
  &.st-mem { --stage-color: 230, 170, 0; }
  &.st-wb { --stage-color: 13, 170, 210; }
}

.stage-name {
  font-weight: 800;
  font-size: 0.72rem;
  letter-spacing: 0.03em;
}

.stage-field {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 1px;
}

.stage-field-label {
  font-size: 0.58rem;
  font-weight: 700;
  color: var(--bs-secondary-color);
  line-height: 1.1;
}

.stepper {
  display: inline-flex;
  align-items: center;
  border: 1px solid var(--bs-border-color);
  border-radius: 5px;
  background: var(--bs-body-bg);
  overflow: hidden;

  &.changed {
    border-color: $accent;
    box-shadow: 0 0 0 1px $accent;

    input {
      font-weight: 800;
      color: $accent;
    }
  }

  button {
    border: 0;
    background: transparent;
    color: inherit;
    width: 16px;
    height: 20px;
    padding: 0;
    font-size: 0.75rem;
    line-height: 1;

    &:hover:not(:disabled) {
      background: var(--bs-tertiary-bg);
    }

    &:disabled {
      opacity: 0.35;
    }
  }

  input {
    width: 26px;
    border: 0;
    text-align: center;
    background: transparent;
    color: inherit;
    font-size: 0.72rem;
    font-weight: 600;
    padding: 0;
    -moz-appearance: textfield;
    appearance: textfield;

    &::-webkit-outer-spin-button,
    &::-webkit-inner-spin-button {
      -webkit-appearance: none;
      margin: 0;
    }
  }
}

@media (max-width: 1200px) {
  .cfg-grid {
    grid-template-columns: 1fr 1fr;
  }

  .cfg-structure {
    grid-column: 1 / -1;
  }
}

.field-help.clamp {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.segmented.small {
  align-self: center;

  button {
    padding: 2px 7px;
    font-size: 0.66rem;
  }
}

/* Branches: options stretch over the whole card width */
.cfg-branches .segmented {
  display: flex;
  align-self: stretch;

  button {
    flex: 1 1 0;
    text-align: center;
  }
}

/* ---------- Pipeline structure ---------- */
.structure-head {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  flex-wrap: wrap;
  margin-bottom: 0.1rem;

  h6 {
    margin: 0;
  }
}

.stage-count {
  font-size: 0.68rem;
  font-weight: 700;
  color: var(--bs-secondary-color);
}

.substages {
  display: flex;
  justify-content: center;
  gap: 2px;

  span {
    font-size: 0.55rem;
    font-weight: 700;
    padding: 0 3px;
    border-radius: 3px;
    background: rgba(var(--stage-color), 0.2);
  }
}

/* One column per stage, fixed rows: the table grows sideways, never downwards. */
.structure-scroll {
  overflow-x: auto;
  padding-bottom: 2px;
}

.structure-table {
  display: grid;
  column-gap: 4px;
  row-gap: 0;
  align-items: stretch;
}

.row-label {
  align-self: center;
  padding-right: 0.4rem;
  font-size: 0.64rem;
  font-weight: 700;
  color: var(--bs-secondary-color);
  cursor: help;
}

.st-head {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
  padding: 0.2rem 0.35rem;
  border-radius: 6px 6px 0 0;
  border-top: 3px solid rgb(var(--stage-color));
  background: rgba(var(--stage-color), 0.18);
}

.st-cell {
  display: flex;
  justify-content: center;
  align-items: center;
  padding: 0.25rem 0.35rem;
  background: rgba(var(--stage-color), 0.07);
  border-left: 1px solid rgba(var(--stage-color), 0.25);
  border-right: 1px solid rgba(var(--stage-color), 0.25);

  &.st-fields {
    gap: 0.4rem;
    align-items: flex-end;
    border-bottom: 1px solid rgba(var(--stage-color), 0.25);
    border-radius: 0 0 6px 6px;
  }
}

/*
 * Narrow (phones): the same table transposed, one row per stage. The cells come in
 * rows (heads, depths, cycles); filling the grid by columns turns each of those into
 * a column, so the markup stays the same.
 */
.cfg-structure {
  container-type: inline-size;
}

@container (max-width: 480px) {
  .structure-table {
    grid-template-columns: auto auto minmax(0, 1fr) !important;
    grid-template-rows: repeat(var(--st-rows), auto);
    grid-auto-flow: column;
    row-gap: 4px;
    column-gap: 0;
  }

  .row-label {
    text-align: center;
    padding: 0 0.4rem;
  }

  .st-head {
    justify-content: center;
    border-radius: 6px 0 0 6px;
    border-top: 0;
    border-left: 3px solid rgb(var(--stage-color));
    min-width: 64px;
  }

  .st-cell {
    border-left: 0;
    border-right: 0;
    border-top: 1px solid rgba(var(--stage-color), 0.25);
    border-bottom: 1px solid rgba(var(--stage-color), 0.25);

    &.st-fields {
      justify-content: flex-start;
      flex-wrap: wrap;
      border-right: 1px solid rgba(var(--stage-color), 0.25);
      border-radius: 0 6px 6px 0;
    }
  }
}

/* ---------- Penalties derived from the structure ---------- */
.penalties {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.35rem;
  margin-top: 0.4rem;
  padding-top: 0.4rem;
  border-top: 1px dashed var(--bs-border-color);
}

.penalties-label {
  font-size: 0.64rem;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--bs-secondary-color);
  margin-right: 0.15rem;
}

.penalty {
  padding: 1px 8px;
  border-radius: 999px;
  font-size: 0.68rem;
  border: 1px solid rgba(220, 53, 69, 0.45);
  background: rgba(220, 53, 69, 0.08);
  cursor: help;

  strong {
    font-variant-numeric: tabular-nums;
  }

  &.zero {
    border-color: rgba(25, 135, 84, 0.45);
    background: rgba(25, 135, 84, 0.08);
  }

  &.neutral {
    border-color: var(--bs-border-color);
    background: var(--bs-body-bg);
  }
}

.stepper.depth {
  border-style: dashed;
}

@media (max-width: 700px) {
  .cfg-grid {
    grid-template-columns: 1fr;
  }
}
</style>
