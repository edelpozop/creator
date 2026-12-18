# CreatorSim Pipeline/ILP Design (Phase 1)

Date: 2026-05-22
Status: Proposed (user-validated in chat)
Scope: CreatorSim normal simulator mode only (non-Sail backend)

## 1. Goals

Add an educational, configurable pipelined execution mode to CreatorSim for RISC-V teaching, with:

- 5-stage in-order pipeline: IF, ID, EX, MEM, WB.
- Configurable forwarding on/off.
- Configurable per-stage/per-operation latency.
- Hazard detection and accounting: RAW, WAR, WAW, control, structural.
- Configurable branch resolution stage (IF, ID, EX) and branch prediction policy.
- Temporal pipeline table (cycle timeline) and EDUMIPS-style statistics.
- UI experience inspired by Ripes (clear visual pipeline + registers/latches + timeline + event explanations).

Out of scope for this phase:

- Sail SRV32/SRV64 execution backend integration.
- Out-of-order execution, Tomasulo, superscalar issue.
- ISA/extensions changes.

## 2. Product Requirements

### 2.1 Execution Modes

The simulator exposes two execution modes:

1. Sequential mode (existing behavior, default compatibility path).
2. Pipeline mode (new educational microarchitecture mode).

Sequential mode remains unchanged as reference behavior.

### 2.2 Pipeline Configuration

Add a pipeline configuration object persisted in app state (runtime configurable):

- `pipelineEnabled: boolean`
- `forwardingEnabled: boolean`
- `branchResolveStage: "IF" | "ID" | "EX"`
- `branchPredictionPolicy: "static_not_taken" | "static_taken"`
- `stageLatencies`:
  - `ifCycles: number >= 1`
  - `idCycles: number >= 1`
  - `exAluCycles: number >= 1`
  - `exMulCycles: number >= 1` (if unsupported op types appear, map to ALU)
  - `exDivCycles: number >= 1`
  - `memReadCycles: number >= 1`
  - `memWriteCycles: number >= 1`
  - `wbCycles: number >= 1`
- `structuralPolicy`:
  - `unifiedMemory: boolean` (if true, IF and MEM may conflict)

Provide presets:

- `classic_5_stage` (forwarding on, EX/MEM latencies = 1, resolve in EX, static not taken)
- `no_forwarding_lab`
- `high_memory_latency_lab`

### 2.3 Timeline and Stats

The pipeline mode provides:

- Per-instruction timeline by cycle with tokens: `IF ID EX MEM WB STALL FLUSH`.
- Global metrics (EDUMIPS-style):
  - total cycles
  - committed instructions
  - CPI
  - total stalls
  - stalls by cause (`RAW`, `control`, `structural`)
  - hazard counts (`RAW`, `WAR`, `WAW`, `control`, `structural`)
  - total flushes
  - branches: total, taken, not taken, predicted-correct, predicted-wrong
  - accumulated branch penalty cycles
  - forwarding usage count (times a stall was avoided by bypass)

### 2.4 Ripes-Inspired Teaching UX

Add a visual learning workspace with two levels:

- Basic view: controls + timeline + key metrics.
- Advanced view: basic view plus simplified datapath and pipeline latch inspection.

Advanced view includes:

- Stage blocks (IF/ID/EX/MEM/WB) with live instruction highlight.
- Latch panels: IF/ID, ID/EX, EX/MEM, MEM/WB showing instruction, PC, source/dest registers, remaining cycles, control flags.
- Cycle event log in plain language, e.g.:
  - `RAW hazard I5 -> I6 on x10, stall 1 cycle`
  - `Forwarding EX/MEM -> EX applied`
  - `Branch resolved in ID, mispredict, flush 2`

## 3. Architecture Design

### 3.1 High-Level Components

1. `PipelineController` (new)
- Owns cycle advance logic and stage/latch transitions.
- Evaluates hazards and branch policies.
- Emits per-cycle trace events.

2. `PipelineState` (new data model)
- Holds latches, per-stage occupancy, and instruction metadata.
- Holds counters and timeline data structures.

3. `PipelineAnalyzer` (new)
- Computes hazard classifications and counts.
- Computes derived metrics (CPI, penalties, percentages).

4. `PipelineUIAdapters` (new)
- Maps trace/state to timeline table model.
- Maps trace/state to datapath/latch visual model.

5. Existing executor integration
- Existing sequential cycle function remains intact.
- New branch in run/step path dispatches to pipeline controller when `pipelineEnabled`.

### 3.2 Integration Points

Primary integration target is the normal executor path in [src/core/executor/executor.mjs](src/core/executor/executor.mjs).

UI control integration starts in [src/web/components/simulator/SimulatorControls.vue](src/web/components/simulator/SimulatorControls.vue).

Pipeline visual surfaces can be added near existing architecture/simulator views, likely anchored from [src/web/components/ArchitectureView.vue](src/web/components/ArchitectureView.vue) and simulator subcomponents.

## 4. Pipeline Data Model

### 4.1 Core Types

`PipelineInstructionRecord`
- `id: number`
- `pc: bigint | number`
- `asm: string`
- `kind: "ALU" | "LOAD" | "STORE" | "BRANCH" | "JUMP" | "OTHER"`
- `srcRegs: string[]`
- `dstRegs: string[]`
- `stage: "IF" | "ID" | "EX" | "MEM" | "WB" | "DONE"`
- `remainingStageCycles: number`
- `isFlushed: boolean`
- `stallReason?: "RAW" | "CONTROL" | "STRUCTURAL"`

`PipelineLatch`
- `name: "IF_ID" | "ID_EX" | "EX_MEM" | "MEM_WB"`
- `instId?: number`
- `valid: boolean`

`PipelineCounters`
- `cycle`
- `committedInstructions`
- `stallsTotal`
- `stallsRAW`
- `stallsControl`
- `stallsStructural`
- `hazardRAW`
- `hazardWAR`
- `hazardWAW`
- `hazardControl`
- `hazardStructural`
- `flushCount`
- `branchTotal`
- `branchTaken`
- `branchNotTaken`
- `branchPredictCorrect`
- `branchPredictWrong`
- `branchPenaltyCycles`
- `forwardingUses`

`PipelineTimeline`
- map `instId -> string[]` where each cycle appends one token (`IF/ID/EX/MEM/WB/STALL/FLUSH/""`).

### 4.2 Hazard Semantics

- RAW:
  - Always detected.
  - If forwarding disabled: consumer waits until producer WB visible.
  - If forwarding enabled: allow when data is available from EX/MEM or MEM/WB according to op type and latency.
- WAR/WAW:
  - Detected and counted for educational reporting.
  - In this in-order design they typically do not force extra stalls at commit, but are still reported.
- Structural:
  - If `unifiedMemory=true`, IF and MEM cannot both use memory in same cycle.
- Control:
  - Branch/jump introduces speculative fetch according to prediction; wrong prediction triggers flush and penalties.

## 5. Branch Modeling

### 5.1 Configurable Resolution Stage

`branchResolveStage` in `{IF, ID, EX}` controls where branch outcome becomes known.

Effect:

- Earlier resolution stage => lower mispredict penalty.
- Later resolution stage => more speculative instructions can be flushed.

### 5.2 Prediction

Initial policies:

- `static_not_taken`
- `static_taken`

Per branch, compute:

- predicted direction
- actual direction
- correct/incorrect
- number of flushed speculative instructions
- penalty cycles contributed

All values are exposed to timeline and metrics.

## 6. Cycle Algorithm

Process each cycle in reverse stage order to avoid write-after-read update artifacts:

1. Commit WB if stage latency completed.
2. Advance MEM -> WB when possible and latency complete.
3. Advance EX -> MEM when possible and latency complete.
4. In ID, perform hazard checks:
   - register dependencies
   - branch evaluation if resolve stage is ID
   - structural availability
5. In IF, fetch next instruction unless blocked/flush, or resolve branch if stage is IF.
6. Apply flush/stall side effects.
7. Append timeline token per active instruction.
8. Emit cycle trace events.

In all transitions, stage latency counters must reach zero before movement.

## 7. UI Specification

### 7.1 Controls Panel

Add pipeline section in simulator controls:

- Toggle pipeline mode.
- Toggle forwarding.
- Branch resolve stage selector (IF/ID/EX).
- Prediction policy selector.
- Numeric latency inputs.
- Preset selector and reset defaults.

### 7.2 Timeline Table

- Rows: instruction IDs + assembly text.
- Columns: cycle numbers.
- Cell token + color by stage/state.
- Sticky first columns and horizontally scrollable cycles.
- Incremental update per step/run chunk.

### 7.3 Datapath & Latches (Advanced)

- Simplified 5-stage datapath diagram with stage occupancy highlights.
- Latch cards showing the decoded info and remaining cycles.
- Event feed with didactic messages.

## 8. Testing Strategy

### 8.1 Unit Tests

Add pipeline-focused tests under unit core executor tests:

- straight-line program, no hazards
- RAW hazard with forwarding on/off
- memory latency impact on load/store
- branch mispredict penalties for resolve stage IF vs ID vs EX
- structural hazard with unified memory
- WAR/WAW accounting correctness

### 8.2 Integration Tests

- timeline consistency with cycle counters
- metrics consistency with trace stream
- step mode and run mode parity for final architectural state

### 8.3 Golden Examples

Add educational example programs in `examples/` covering:

- RAW chain
- branch-heavy control flow
- load-use hazards
- intentional structural conflicts

## 9. Backward Compatibility and Risks

- Default remains sequential mode to avoid regressions.
- Pipeline mode must preserve final architectural correctness for deterministic programs.
- Risk: UI performance with large timelines.
  - Mitigation: windowed rendering/virtualization and cycle range controls.
- Risk: user confusion from too many controls.
  - Mitigation: presets + basic/advanced mode split.

## 10. Delivery Plan

### Phase 1

- Core pipeline engine.
- Forwarding toggle.
- Latency model.
- Branch resolve stage + static prediction policies.
- Core counters.

### Phase 2

- Full timeline table and cycle events.
- Ripes-inspired advanced panel (datapath + latches).
- EDUMIPS-style full statistics panel.

### Phase 3

- Performance polish and virtualization.
- Additional educational presets and docs.

## 11. Acceptance Criteria

Feature is accepted when:

1. User can switch between sequential and pipeline mode without restart.
2. Forwarding ON/OFF changes observed stall behavior for RAW examples.
3. Latency settings visibly affect timeline and CPI.
4. Branch resolution IF/ID/EX produces different, expected mispredict penalties.
5. Hazard counters are internally consistent with event trace.
6. Timeline table and advanced visual mode are usable in class-sized examples.
7. Sequential mode behavior remains unchanged.

## 12. Notes for Implementation Planning

- Keep pipeline logic isolated from instruction decode/execute semantics where possible.
- Reuse existing instruction metadata extraction paths to avoid decoder duplication.
- Define trace event schema early so UI and engine can evolve in parallel.
