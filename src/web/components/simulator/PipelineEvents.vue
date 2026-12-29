<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from "vue";
import { getPipelineSnapshot } from "@/core/executor/pipeline.mts";
import { onSimulatorChange } from "./pipelineCycle";

/** Hazards, forwarding and branch outcomes, newest first. */
const events = ref<string[]>([]);

function refresh() {
  const snapshot = getPipelineSnapshot();
  const limit =
    snapshot.phaseSteppingActive && snapshot.revealCycleLimit !== null
      ? snapshot.revealCycleLimit
      : Infinity;
  // Events are prefixed "C<cycle>:"; hide the ones beyond the revealed cycle.
  events.value = snapshot.events
    .filter(e => Number(/^C(\d+):/.exec(e)?.[1] ?? 0) <= limit)
    .reverse();
}

let unsubscribe: (() => void) | null = null;
onMounted(() => {
  // At most once per frame: Run executes many instructions in a row.
  unsubscribe = onSimulatorChange(refresh);
  refresh();
});
onBeforeUnmount(() => unsubscribe?.());
</script>

<template>
  <div v-if="events.length === 0" class="events-empty">
    Hazards, forwarding and branch outcomes will appear here.
  </div>
  <ol v-else class="events-list">
    <li v-for="(event, idx) in events" :key="idx">{{ event }}</li>
  </ol>
</template>

<style scoped lang="scss">
.events-empty {
  font-size: 0.75rem;
  opacity: 0.7;
}

.events-list {
  list-style: none;
  margin: 0;
  padding: 0;
  flex: 1 1 0;
  min-height: 120px;
  max-height: 320px;
  overflow-y: auto;
  font-family: monospace;
  font-size: 0.75rem;

  li {
    padding: 1px 0;
    border-bottom: 1px solid rgba(0, 0, 0, 0.05);
  }
}
</style>
