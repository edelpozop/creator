<!--
Copyright 2018-2026 CREATOR Team.

This file is part of CREATOR.

CREATOR is free software: you can redistribute it and/or modify
it under the terms of the GNU Lesser General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

CREATOR is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU Lesser General Public License for more details.

You should have received a copy of the GNU Lesser General Public License
along with CREATOR.  If not, see <http://www.gnu.org/licenses/>.
-->
<script lang="ts">
import { defineComponent, type PropType } from "vue";
import type { Instruction } from "@/core/assembler/assembler";
import SimulatorControls from "@/web/components/simulator/SimulatorControls.vue";
import PipelineConfig from "@/web/components/simulator/PipelineConfig.vue";
import PipelineTimeline from "@/web/components/simulator/PipelineTimeline.vue";
import PipelineStages from "@/web/components/simulator/PipelineStages.vue";
import PipelineEvents from "@/web/components/simulator/PipelineEvents.vue";
import Stats from "@/web/components/simulator/Stats.vue";
import {
  acquirePipeline,
  releasePipeline,
} from "@/web/components/simulator/pipelineCycle";

type IlpTab = "timeline" | "stages" | "stats" | "config";

const TAB_KEY = "creator-mobile-ilp-tab";
const TABS: { id: IlpTab; label: string; icon: string[] }[] = [
  { id: "timeline", label: "Timeline", icon: ["fas", "table-cells"] },
  { id: "stages", label: "Stages", icon: ["fas", "layer-group"] },
  { id: "stats", label: "Stats", icon: ["fas", "chart-line"] },
  { id: "config", label: "Config", icon: ["fas", "sliders"] },
];

/**
 * Pipeline (ILP) view for phones: the same pieces as the desktop ILP view, one at a
 * time, with the execution controls (including Cycle Step) always at hand.
 */
export default defineComponent({
  props: {
    instructions: Array as PropType<Instruction[]>,
    browser: { type: String, required: true },
    os: { type: String, required: true },
    dark: { type: Boolean, required: true },
    stat_representation: { type: String, required: true },
    stat_type: { type: String, required: true },
  },

  components: {
    SimulatorControls,
    PipelineConfig,
    PipelineTimeline,
    PipelineStages,
    PipelineEvents,
    Stats,
  },

  data() {
    const saved = localStorage.getItem(TAB_KEY) as IlpTab | null;
    return {
      tabs: TABS,
      tab: (TABS.some(t => t.id === saved) ? saved : "timeline") as IlpTab,
      instructionDisplayMode: "user",
    };
  },

  watch: {
    tab(value: IlpTab) {
      localStorage.setItem(TAB_KEY, value);
    },
  },

  created() {
    // As on desktop: the pipeline is simulated while this view is open.
    acquirePipeline();
  },

  beforeUnmount() {
    releasePipeline();
  },

  computed: {
    hasProgram(): boolean {
      return (this.instructions?.length ?? 0) > 0;
    },
  },
});
</script>

<template>
  <div class="mobile-ilp-view">
    <div class="mobile-ilp-header">
      <div class="title-row">
        <h3 class="ilp-title">
          <font-awesome-icon :icon="['fas', 'diagram-project']" /> Pipeline
        </h3>
        <div class="execution-controls">
          <SimulatorControls
            :browser="browser"
            :os="os"
            :dark="dark"
            :instructions="instructions || []"
            :autoscroll="true"
            :show-cycle-step="true"
            :show-stop-button="false"
            mode="toolbar"
          />
        </div>
      </div>

      <div class="ilp-tabs" role="tablist">
        <button
          v-for="item in tabs"
          :key="item.id"
          class="ilp-tab"
          :class="{ active: tab === item.id }"
          role="tab"
          :aria-selected="tab === item.id"
          @click="tab = item.id"
        >
          <font-awesome-icon :icon="item.icon" />
          <span>{{ item.label }}</span>
        </button>
      </div>
    </div>

    <div class="mobile-ilp-content" :class="`tab-${tab}`">
      <div v-if="!hasProgram && tab !== 'config'" class="no-program">
        <font-awesome-icon :icon="['fas', 'diagram-project']" class="no-program-icon" />
        <h4>No program</h4>
        <p>Assemble your code, then step or run it to see it go through the pipeline.</p>
      </div>

      <!-- Whole execution over time: fills the screen, scrolls both ways -->
      <PipelineTimeline
        v-else-if="tab === 'timeline'"
        :instructions="instructions"
        :instruction-display-mode="instructionDisplayMode"
      />

      <!-- One cycle in detail -->
      <div v-else-if="tab === 'stages'" class="ilp-section">
        <PipelineStages
          :instructions="instructions"
          :instruction-display-mode="instructionDisplayMode"
        />
      </div>

      <div v-else-if="tab === 'stats'" class="ilp-section ilp-stats">
        <div class="ilp-card">
          <div class="section-title">Global Stats</div>
          <Stats
            :dark="dark"
            :representation="stat_representation"
            :type="stat_type"
            :show-summary="true"
            :show-instruction-stats="false"
            :show-pipeline-stats="false"
          />
        </div>
        <div class="ilp-card">
          <div class="section-title">Pipeline Stats</div>
          <Stats
            :dark="dark"
            :representation="stat_representation"
            :type="stat_type"
            :show-summary="false"
            :show-instruction-stats="false"
            :show-pipeline-stats="true"
          />
        </div>
        <div class="ilp-card">
          <div class="section-title">Pipeline Events</div>
          <PipelineEvents />
        </div>
        <div class="ilp-card">
          <div class="section-title">Instruction Stats</div>
          <Stats
            :dark="dark"
            :representation="stat_representation"
            :type="stat_type"
            :show-summary="false"
            :show-instruction-stats="true"
            :show-pipeline-stats="false"
          />
        </div>
      </div>

      <!-- Kept alive while hidden: it owns the display mode of the instruction text -->
      <div v-show="tab === 'config'" class="ilp-section">
        <PipelineConfig
          @update-instruction-display-mode="instructionDisplayMode = $event"
        />
      </div>
    </div>
  </div>
</template>

<style lang="scss" scoped>
.mobile-ilp-view {
  position: fixed;
  top: env(safe-area-inset-top);
  left: 0;
  right: 0;
  bottom: calc(56px + env(safe-area-inset-bottom)); // Above the bottom navbar

  @media (max-width: 320px) {
    bottom: calc(48px + env(safe-area-inset-bottom));
  }

  background-color: var(--bs-body-bg);
  z-index: 1000;
  display: flex;
  flex-direction: column;
  overflow: hidden;

  [data-bs-theme="dark"] & {
    background-color: hsl(214, 9%, 12%);
  }
}

.mobile-ilp-header {
  padding: 0.5rem 0.5rem 0;
  border-bottom: 1px solid var(--bs-border-color);
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
  flex-shrink: 0;
}

.title-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  flex-wrap: wrap;
}

.ilp-title {
  margin: 0;
  font-size: 1.15rem;
  font-weight: 600;
  display: flex;
  align-items: center;
  gap: 0.5rem;

  svg {
    color: var(--bs-primary);
  }
}

.execution-controls {
  margin-left: auto;
  min-width: 0;
}

/* Sub-views, as a segmented bar under the title */
.ilp-tabs {
  display: flex;
}

.ilp-tab {
  flex: 1 1 0;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 0.35rem;
  min-height: 40px; // Touch target
  border: 0;
  border-bottom: 3px solid transparent;
  background: transparent;
  color: var(--bs-secondary-color);
  font-size: 0.8rem;
  font-weight: 600;

  &.active {
    color: var(--bs-primary);
    border-bottom-color: var(--bs-primary);
  }
}

.mobile-ilp-content {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow-y: auto;
  -webkit-overflow-scrolling: touch;

  // The timeline scrolls by itself and takes all the height.
  &.tab-timeline {
    overflow: hidden;
    padding: 0.4rem;
  }
}

.ilp-section {
  padding: 0.5rem;
}

.ilp-stats {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
}

.ilp-card {
  border: 1px solid var(--bs-border-color);
  border-radius: 8px;
  padding: 0.5rem;
  display: flex;
  flex-direction: column;
  min-width: 0;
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

.no-program {
  margin: auto;
  padding: 2rem 1.5rem;
  text-align: center;
  color: var(--bs-secondary-color);

  h4 {
    font-size: 1.1rem;
    margin: 0.5rem 0;
    color: var(--bs-body-color);
  }

  p {
    font-size: 0.85rem;
    margin: 0;
  }
}

.no-program-icon {
  font-size: 2.2rem;
  color: var(--bs-primary);
  opacity: 0.6;
}
</style>
