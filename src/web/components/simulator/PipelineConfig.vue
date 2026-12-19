<script setup lang="ts">
import { computed, ref, watch } from "vue";
import {
  getPipelineConfig,
  setPipelineConfig,
  getDefaultPipelineConfig,
  PIPELINE_PRESETS,
  type PipelineConfig,
  type PipelinePresetId,
} from "@/core/executor/pipeline.mts";

const emit = defineEmits<{
  (e: "update-instruction-display-mode", mode: "user" | "loaded"): void;
}>();

const COLLAPSED_KEY = "creator-ilp-config-collapsed";

const pipelineConfig = ref(getPipelineConfig());
const instructionDisplayMode = ref<"user" | "loaded">("user");
const selectedPreset = ref<PipelinePresetId | "">("");
const collapsed = ref(localStorage.getItem(COLLAPSED_KEY) === "true");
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

/** Pipeline stages drawn left to right, each with its latency inputs. */
const stages: {
  name: string;
  cls: string;
  fields: { key: LatencyKey; label: string; title: string }[];
}[] = [
  { name: "IF", cls: "st-if", fields: [{ key: "ifCycles", label: "", title: "Instruction fetch" }] },
  { name: "ID", cls: "st-id", fields: [{ key: "idCycles", label: "", title: "Decode / register read" }] },
  {
    name: "EX",
    cls: "st-ex",
    fields: [
      { key: "exAluCycles", label: "ALU", title: "Integer ALU operations" },
      { key: "exMulCycles", label: "MUL", title: "Multiplications (non-pipelined unit)" },
      { key: "exDivCycles", label: "DIV", title: "Divisions (non-pipelined unit)" },
    ],
  },
  {
    name: "MEM",
    cls: "st-mem",
    fields: [
      { key: "memReadCycles", label: "Read", title: "Loads" },
      { key: "memWriteCycles", label: "Write", title: "Stores" },
    ],
  },
  { name: "WB", cls: "st-wb", fields: [{ key: "wbCycles", label: "", title: "Register write-back" }] },
];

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
    : "Custom values: edit any option below.",
);

/** One-line summary shown in the header while the panel is collapsed. */
const summary = computed(() => {
  const c = pipelineConfig.value;
  return [
    selectedPreset.value ? PIPELINE_PRESETS[selectedPreset.value].label : "Custom",
    c.forwardingEnabled ? "Forwarding" : "No forwarding",
    `Branch ${c.branchResolveStage} · ${c.branchPredictionPolicy === "static_taken" ? "taken" : "not taken"}`,
    ...(c.structuralUnifiedMemory ? ["Unified memory"] : []),
  ];
});

function isChanged(key: LatencyKey): boolean {
  return pipelineConfig.value[key] !== defaults[key];
}

function step(key: LatencyKey, delta: number) {
  const current = Number(pipelineConfig.value[key]) || 1;
  pipelineConfig.value[key] = Math.max(1, current + delta);
}

function sanitize(key: LatencyKey) {
  const value = Math.floor(Number(pipelineConfig.value[key]));
  pipelineConfig.value[key] = Number.isFinite(value) && value >= 1 ? value : 1;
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
          <p class="field-help">{{ presetDescription }}</p>

          <label class="switch">
            <input v-model="pipelineConfig.forwardingEnabled" type="checkbox" />
            <span class="track"><span class="thumb" /></span>
            <span class="switch-text">
              Forwarding
              <small>Bypass results to EX without waiting for WB</small>
            </span>
          </label>
          <label class="switch">
            <input v-model="pipelineConfig.structuralUnifiedMemory" type="checkbox" />
            <span class="track"><span class="thumb" /></span>
            <span class="switch-text">
              Unified memory
              <small>IF and MEM share one port: loads/stores block fetch</small>
            </span>
          </label>
        </section>

        <!-- Branch handling -->
        <section class="cfg-card">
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

        <!-- Stage latencies drawn as the pipeline itself -->
        <section class="cfg-card cfg-latencies">
          <h6>Stage latencies <small>cycles</small></h6>
          <div class="stage-flow">
            <template v-for="(stage, idx) in stages" :key="stage.name">
              <div class="stage" :class="stage.cls">
                <div class="stage-name">{{ stage.name }}</div>
                <div
                  v-for="field in stage.fields"
                  :key="field.key"
                  class="stage-field"
                  :title="field.title"
                >
                  <span v-if="field.label" class="stage-field-label">{{ field.label }}</span>
                  <div class="stepper" :class="{ changed: isChanged(field.key) }">
                    <button
                      :disabled="pipelineConfig[field.key] <= 1"
                      :aria-label="`Decrease ${stage.name} ${field.label}`"
                      @click="step(field.key, -1)"
                    >
                      −
                    </button>
                    <input
                      v-model.number="pipelineConfig[field.key]"
                      type="number"
                      min="1"
                     
                      :aria-label="`${stage.name} ${field.label} cycles`"
                      @blur="sanitize(field.key)"
                    />
                    <button
                     
                      :aria-label="`Increase ${stage.name} ${field.label}`"
                      @click="step(field.key, 1)"
                    >
                      +
                    </button>
                  </div>
                </div>
              </div>
              <font-awesome-icon
                v-if="idx < stages.length - 1"
                class="stage-arrow"
                :icon="['fas', 'chevron-right']"
              />
            </template>
          </div>
          <p class="field-help">Values different from the default are highlighted.</p>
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
  grid-template-columns: minmax(210px, 1fr) minmax(190px, 0.8fr) minmax(380px, 2fr);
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

/* ---------- Stage latencies ---------- */
.stage-flow {
  display: flex;
  align-items: stretch;
  gap: 0.25rem;
  overflow-x: auto;
  padding-bottom: 2px;
}

.stage-arrow {
  align-self: center;
  font-size: 0.6rem;
  color: var(--bs-secondary-color);
  flex: 0 0 auto;
}

.stage {
  --stage-color: 108, 117, 125;
  flex: 1 1 0;
  min-width: 70px;
  border-radius: 6px;
  border: 1px solid rgba(var(--stage-color), 0.45);
  border-top: 3px solid rgb(var(--stage-color));
  background: rgba(var(--stage-color), 0.1);
  padding: 0.25rem 0.3rem 0.35rem;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 0.2rem;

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

  .cfg-latencies {
    grid-column: 1 / -1;
  }
}

@media (max-width: 700px) {
  .cfg-grid {
    grid-template-columns: 1fr;
  }
}
</style>
