<script setup lang="ts">
import { ref, watch } from "vue";
import {
  getPipelineConfig,
  setPipelineConfig,
  getDefaultPipelineConfig,
  PIPELINE_PRESETS,
  type PipelinePresetId,
} from "@/core/executor/pipeline.mts";

const emit = defineEmits<{
  (e: "update-instruction-display-mode", mode: "user" | "loaded"): void;
}>();

const pipelineConfig = ref(getPipelineConfig());
const instructionDisplayMode = ref<"user" | "loaded">("user");
const selectedPreset = ref<PipelinePresetId | "">("");
const presetEntries = Object.entries(PIPELINE_PRESETS) as [
  PipelinePresetId,
  (typeof PIPELINE_PRESETS)[PipelinePresetId],
][];

function applyPipelineConfig() {
  setPipelineConfig({ ...pipelineConfig.value });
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
    // Keep the pipeline on/off switch as the user left it.
    enabled: pipelineConfig.value.enabled,
  };
}

watch(
  pipelineConfig,
  () => {
    applyPipelineConfig();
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
  <div class="pipeline-config-panel">
    <div class="panel-header">
      <h6>ILP Configuration</h6>
      <button class="btn-reset" @click="resetPipelineDefaults">Defaults</button>
    </div>

    <div class="pipeline-config-body">
      <div class="pipeline-config-left">
        <div class="section-label">Instruction View</div>
        <div class="pipeline-config-row compact source-select-row">
          <label for="instruction-view-source">Source</label>
          <select
            id="instruction-view-source"
            class="source-select"
            v-model="instructionDisplayMode"
          >
            <option value="user">User Instructions</option>
            <option value="loaded">Loaded Instructions</option>
          </select>
        </div>

        <div class="section-label">Mode</div>
        <div class="pipeline-config-row compact">
          <label><input v-model="pipelineConfig.enabled" type="checkbox" /> Pipeline</label>
          <label><input v-model="pipelineConfig.forwardingEnabled" type="checkbox" :disabled="!pipelineConfig.enabled" /> Forwarding</label>
          <label title="IF and MEM share a single memory port: loads/stores block instruction fetch">
            <input v-model="pipelineConfig.structuralUnifiedMemory" type="checkbox" :disabled="!pipelineConfig.enabled" /> Unified memory
          </label>
        </div>

        <div class="section-label">Preset</div>
        <div class="pipeline-config-row">
          <select
            v-model="selectedPreset"
            :disabled="!pipelineConfig.enabled"
            :title="selectedPreset ? PIPELINE_PRESETS[selectedPreset].description : ''"
          >
            <option value="">Custom</option>
            <option v-for="[id, preset] in presetEntries" :key="id" :value="id">
              {{ preset.label }}
            </option>
          </select>
        </div>

        <div class="section-label">Branch</div>
        <div class="pipeline-config-row">
          <label>
            Branch Stage
            <select v-model="pipelineConfig.branchResolveStage" :disabled="!pipelineConfig.enabled">
              <option value="IF">IF</option>
              <option value="ID">ID</option>
              <option value="EX">EX</option>
            </select>
          </label>
          <label>
            Prediction
            <select v-model="pipelineConfig.branchPredictionPolicy" :disabled="!pipelineConfig.enabled">
              <option value="static_not_taken">Not Taken</option>
              <option value="static_taken">Taken</option>
            </select>
          </label>
        </div>
      </div>

      <div class="pipeline-config-right">
        <div class="section-label">Latencies</div>
        <div class="pipeline-config-grid">
          <label>IF <input v-model.number="pipelineConfig.ifCycles" type="number" min="1" :disabled="!pipelineConfig.enabled" /></label>
          <label>ID <input v-model.number="pipelineConfig.idCycles" type="number" min="1" :disabled="!pipelineConfig.enabled" /></label>
          <label>EX ALU <input v-model.number="pipelineConfig.exAluCycles" type="number" min="1" :disabled="!pipelineConfig.enabled" /></label>
          <label>EX MUL <input v-model.number="pipelineConfig.exMulCycles" type="number" min="1" :disabled="!pipelineConfig.enabled" /></label>
          <label>EX DIV <input v-model.number="pipelineConfig.exDivCycles" type="number" min="1" :disabled="!pipelineConfig.enabled" /></label>
          <label>MEM R <input v-model.number="pipelineConfig.memReadCycles" type="number" min="1" :disabled="!pipelineConfig.enabled" /></label>
          <label>MEM W <input v-model.number="pipelineConfig.memWriteCycles" type="number" min="1" :disabled="!pipelineConfig.enabled" /></label>
          <label>WB <input v-model.number="pipelineConfig.wbCycles" type="number" min="1" :disabled="!pipelineConfig.enabled" /></label>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped lang="scss">
.pipeline-config-panel {
  border: 1px solid rgba(0, 0, 0, 0.1);
  border-radius: 8px;
  padding: 0.45rem 0.55rem;
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
  background: linear-gradient(180deg, rgba(0, 0, 0, 0.02), rgba(0, 0, 0, 0));
}

.pipeline-config-body {
  display: grid;
  grid-template-columns: minmax(240px, 1fr) minmax(320px, 2fr);
  gap: 0.45rem 0.9rem;
  align-items: start;
}

.pipeline-config-left,
.pipeline-config-right {
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
}

.panel-header {
  display: flex;
  align-items: center;
  justify-content: space-between;

  h6 {
    margin: 0;
    font-size: 0.78rem;
    font-weight: 700;
  }
}

.btn-reset {
  border: 1px solid rgba(0, 0, 0, 0.18);
  background: rgba(0, 0, 0, 0.03);
  border-radius: 4px;
  padding: 2px 7px;
  font-size: 0.64rem;
  font-weight: 600;
}

.section-label {
  font-size: 0.63rem;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  opacity: 0.75;
  font-weight: 700;
}

.pipeline-config-row {
  display: flex;
  flex-wrap: wrap;
  gap: 0.45rem 0.7rem;
  align-items: center;
  font-size: 0.72rem;

  &.compact {
    gap: 0.28rem 0.5rem;
  }

  label {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    font-size: 0.69rem;
  }

  input[type="number"] {
    width: 54px;
    padding: 2px 4px;
    border-radius: 4px;
    border: 1px solid rgba(0, 0, 0, 0.2);
  }

  select {
    padding: 2px 4px;
    border-radius: 4px;
    border: 1px solid rgba(0, 0, 0, 0.2);
    font-size: 0.7rem;
  }
}

.source-select-row {
  align-items: center;

  label {
    min-width: 52px;
  }

  .source-select {
    min-width: 175px;
    pointer-events: auto;
    position: relative;
    z-index: 2;
    background: var(--bs-body-bg, #fff);
  }
}

.pipeline-config-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0.28rem 0.55rem;

  label {
    display: inline-flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.35rem;
    font-size: 0.69rem;
  }

  input[type="number"] {
    width: 50px;
    padding: 2px 4px;
    border-radius: 4px;
    border: 1px solid rgba(0, 0, 0, 0.2);
  }
}

@media (max-width: 1100px) {
  .pipeline-config-body {
    grid-template-columns: 1fr;
  }
}
</style>
