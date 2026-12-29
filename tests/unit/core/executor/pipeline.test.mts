import { assertEquals } from "https://deno.land/std/assert/mod.ts";
import fs from "node:fs";
import yaml from "js-yaml";
import * as creator from "../../../../src/core/core.mjs";
import { logger } from "../../../../src/core/utils/creator_logger.mjs";
import {
    getDefaultPipelineConfig,
    getPipelinePenalties,
    expandTimeline,
    getPipelineSnapshot,
    PIPELINE_PRESETS,
    recordPipelineInstruction,
    resetPipelineState,
    setPipelineConfig,
    type PipelineConfig,
} from "../../../../src/core/executor/pipeline.mts";

/*
 * Tests the pipeline timing model in isolation: committed instructions are fed
 * directly to the scheduler (no assembler needed), with the real RV32 register
 * file so ABI aliases resolve as in the simulator.
 */

function loadRV32(): void {
    logger.disable();
    const content = fs.readFileSync(
        new URL("../../../../architecture/RISCV/RV32IMFD.yml", import.meta.url),
        "utf8",
    );
    const arch = yaml.load(content) as { config: { plugin: string } };
    creator.initCAPI(arch.config.plugin);
    const result = creator.loadArchitecture(content) as { status: string };
    if (result.status !== "ok") throw new Error("Could not load RV32IMFD");
}

loadRV32();

/** Program entry: assembly text, and the target PC when the instruction jumps. */
type Entry = [asm: string, target?: number];

function simulate(program: Entry[], cfg: Partial<PipelineConfig> = {}) {
    resetPipelineState();
    setPipelineConfig({ ...getDefaultPipelineConfig(), ...cfg, enabled: true });
    let pc = 0n;
    for (const [asm, target] of program) {
        const pcAfter = target !== undefined ? BigInt(target) : pc + 4n;
        recordPipelineInstruction({ asm, pcBefore: pc, pcAfter, nwords: 1 });
        pc = pcAfter;
    }
    const snapshot = getPipelineSnapshot();
    return {
        ...snapshot,
        committed: snapshot.rows.filter(r => !r.flushed),
        flushed: snapshot.rows.filter(r => r.flushed),
        line: (id: number) =>
            expandTimeline(snapshot.rows.find(r => r.id === id)!).map(t => t || ".").join(" "),
    };
}

const independent: Entry[] = [
    ["add x1, x2, x3"],
    ["add x4, x5, x6"],
    ["add x7, x8, x9"],
    ["add x10, x11, x12"],
];

Deno.test("pipeline: independent instructions take N + 4 cycles", () => {
    const s = simulate(independent);
    assertEquals(s.counters.totalCycles, 8);
    assertEquals(s.counters.stallsTotal, 0);
    assertEquals(s.line(2), ". IF ID EX MEM WB");
});

const rawChain: Entry[] = [["add x1, x2, x3"], ["sub x4, x1, x5"], ["and x6, x1, x7"]];

Deno.test("pipeline: forwarding removes ALU→ALU RAW stalls", () => {
    const s = simulate(rawChain, { forwardingEnabled: true });
    assertEquals(s.counters.stallsRAW, 0);
    assertEquals(s.counters.forwardingUses, 2);
    assertEquals(s.counters.totalCycles, 7);
});

Deno.test("pipeline: without forwarding the consumer waits for WB", () => {
    const s = simulate(rawChain, { forwardingEnabled: false });
    assertEquals(s.counters.stallsRAW, 2);
    assertEquals(s.counters.forwardingUses, 0);
    assertEquals(s.line(2), ". IF ID STALL STALL EX MEM WB");
    // The next instruction is held in IF while I2 is stalled in ID (no overtaking).
    assertEquals(s.line(3), ". . IF STALL STALL ID EX MEM WB");
});

Deno.test("pipeline: load-use costs one stall with forwarding, ABI aliases resolved", () => {
    const s = simulate([["lw a0, 0(sp)"], ["add x11, x10, x12"]]);
    assertEquals(s.counters.stallsRAW, 1);
    assertEquals(s.dependencies[0]?.register, "x10");
});

Deno.test("pipeline: immediates and similar register names are not confused", () => {
    // 0x1000 is not x1; s10 is not s1.
    const s = simulate([["lui x5, 0x1000"], ["add x6, x1, x7"], ["addi s10, s10, 1"], ["add t0, s1, s1"]]);
    assertEquals(s.counters.hazardRAW, 0);
    assertEquals(s.counters.stallsTotal, 0);
});

Deno.test("pipeline: non-pipelined multiplier causes structural stalls", () => {
    const s = simulate([["mul x1, x2, x3"], ["mul x4, x5, x6"]], { exMulCycles: 3 });
    assertEquals(s.counters.stallsStructural, 2);
    assertEquals(s.line(2), ". IF ID STALL STALL EX EX EX MEM WB");
});

Deno.test("pipeline: unified memory only conflicts with loads/stores", () => {
    const alu = simulate(independent, { structuralUnifiedMemory: true });
    assertEquals(alu.counters.stallsStructural, 0);

    const withLoad = simulate(
        [["lw x1, 0(x2)"], ["add x4, x5, x6"], ["add x7, x8, x9"], ["add x10, x11, x12"]],
        { structuralUnifiedMemory: true },
    );
    assertEquals(withLoad.counters.stallsStructural, 1);
    assertEquals(withLoad.line(4), ". . . . IF ID EX MEM WB");
});

Deno.test("pipeline: fetch waiting for memory while the pipeline is stalled is not counted twice", () => {
    const s = simulate(
        [["lw x1, 0(x2)"], ["sw x3, 0(x2)"], ["add x4, x1, x5"], ["add x6, x7, x8"], ["add x9, x10, x11"]],
        { structuralUnifiedMemory: true, forwardingEnabled: false },
    );
    // I4 cannot fetch in C4 (lw in MEM) nor C5 (sw in MEM), but in C5 it would be held
    // anyway behind the RAW stall of I3: only one cycle is caused by the memory port.
    assertEquals(s.line(3), ". . IF ID STALL EX MEM WB");
    assertEquals(s.line(4), ". . . . . IF ID EX MEM WB");
    assertEquals(s.counters.stallsRAW, 1);
    assertEquals(s.counters.stallsStructural, 1);
    assertEquals(s.counters.totalCycles, 5 + 4 + s.counters.stallsTotal);
});

const takenBranch: Entry[] = [["beq x1, x2, 16", 16], ["add x3, x4, x5"]];

Deno.test("pipeline: mispredict penalty depends on resolve stage", () => {
    const penalties = (["IF", "ID", "EX"] as const).map(stage => {
        const s = simulate(takenBranch, { branchResolveStage: stage });
        return [s.counters.branchPenaltyCycles, s.counters.flushCount];
    });
    assertEquals(penalties, [[0, 0], [1, 1], [2, 2]]);
});

Deno.test("pipeline: correctly predicted not-taken branch has no penalty", () => {
    const s = simulate([["beq x1, x2, 16"], ["add x3, x4, x5"]]);
    assertEquals(s.counters.branchPredictCorrect, 1);
    assertEquals(s.counters.stallsControl, 0);
});

Deno.test("pipeline: branch RAW stall is not double-counted as control penalty", () => {
    const s = simulate([["addi x1, x0, 1"], ["beq x1, x1, 16", 20], ["add x3, x4, x5"]], {
        branchResolveStage: "ID",
    });
    assertEquals(s.counters.stallsRAW, 1);
    assertEquals(s.counters.stallsControl, 1);
    // Total cycles = ideal (N + 4) + all stalls.
    assertEquals(s.counters.totalCycles, 3 + 4 + s.counters.stallsTotal);
});

Deno.test("pipeline: flushed rows do not count as committed instructions", () => {
    const s = simulate(takenBranch, { branchResolveStage: "EX" });
    assertEquals(s.committed.length, 2);
    assertEquals(s.counters.committedInstructions, 2);
    assertEquals(s.flushed.length, 2);
    assertEquals(s.flushed[0]?.pc, "0x4");
});

Deno.test("pipeline: WAR and WAW are reported without stalls", () => {
    const s = simulate([["add x1, x2, x3"], ["add x2, x4, x5"], ["add x1, x6, x7"]]);
    assertEquals(s.counters.hazardWAR, 1);
    assertEquals(s.counters.hazardWAW, 1);
    assertEquals(s.counters.stallsTotal, 0);
});

Deno.test("pipeline: rows keep the instruction kind and statistics type", () => {
    resetPipelineState();
    setPipelineConfig({ ...getDefaultPipelineConfig(), enabled: true });
    recordPipelineInstruction({
        asm: "lw x1, 0(x2)",
        instructionType: "Memory access",
        pcBefore: 0n,
        pcAfter: 4n,
        nwords: 1,
    });
    recordPipelineInstruction({
        asm: "add x3, x1, x4",
        instructionType: "Arithmetic integer",
        pcBefore: 4n,
        pcAfter: 8n,
        nwords: 1,
    });
    const [load, add] = getPipelineSnapshot().rows;
    assertEquals([load!.kind, load!.type], ["LOAD", "Memory access"]);
    assertEquals([add!.kind, add!.type], ["ALU", "Arithmetic integer"]);
});

/* ---------- Stage designs and sub-stages ---------- */

const loadUse: Entry[] = [["lw a0, 0(sp)"], ["add x11, x10, x12"]];

Deno.test("pipeline: 4-stage design forwards loads like ALU results (no load-use stall)", () => {
    const s = simulate(loadUse, { layout: "merged4" });
    assertEquals(s.stages.map(st => st.name), ["IF", "ID", "EX/MEM", "WB"]);
    assertEquals(s.counters.stallsRAW, 0);
    assertEquals(s.line(1), "IF ID EX/MEM WB");
});

Deno.test("pipeline: 3-stage design takes N + 2 cycles without stalls", () => {
    const s = simulate(independent, { layout: "merged3" });
    assertEquals(s.counters.totalCycles, 4 + 2);
    assertEquals(s.counters.stallsTotal, 0);
    assertEquals(s.line(2), ". IF ID EX/MEM/WB");
});

Deno.test("pipeline: splitting EX in two adds an ALU→ALU stall even with forwarding", () => {
    const s = simulate(rawChain, { depthEX: 2 });
    assertEquals(s.line(1), "IF ID EX1 EX2 MEM WB");
    // I2 needs x1 at the start of EX1, but I1 only produces it at the end of EX2.
    assertEquals(s.counters.stallsRAW, 1);
    assertEquals(s.line(2), ". IF ID STALL EX1 EX2 MEM WB");
});

Deno.test("pipeline: a deeper fetch makes mispredicted branches cost more", () => {
    const classic = simulate(takenBranch, { branchResolveStage: "EX" });
    const deep = simulate(takenBranch, { branchResolveStage: "EX", depthIF: 2 });
    assertEquals(classic.counters.branchPenaltyCycles, 2);
    assertEquals(deep.counters.branchPenaltyCycles, 3);
    assertEquals(deep.counters.flushCount, 3);
});

Deno.test("pipeline: R4000-like preset has 8 stages and a 3-cycle load-use delay", () => {
    const s = simulate(loadUse, PIPELINE_PRESETS.r4000_8_stage.config);
    assertEquals(s.stages.map(st => st.name), ["IF1", "IF2", "ID", "EX", "MEM1", "MEM2", "MEM3", "WB"]);
    assertEquals(s.counters.stallsRAW, 3);
});

Deno.test("pipeline: stage depth is limited to 4 sub-stages", () => {
    setPipelineConfig({ ...getDefaultPipelineConfig(), depthEX: 9 });
    assertEquals(getPipelineSnapshot().config.depthEX, 4);
    setPipelineConfig(getDefaultPipelineConfig());
});

Deno.test("pipeline: derived penalties match the simulated stalls", () => {
    const configs: [string, Partial<PipelineConfig>][] = [
        ...Object.entries(PIPELINE_PRESETS).map(
            ([id, preset]) => [id, preset.config] as [string, Partial<PipelineConfig>],
        ),
        ["EX x2", { depthEX: 2 }],
        ["IF x2, resolve ID", { depthIF: 2, branchResolveStage: "ID" }],
        ["ID x3, resolve EX", { depthID: 3 }],
        ["4-stage, no forwarding", { layout: "merged4", forwardingEnabled: false }],
        ["3-stage, resolve IF", { layout: "merged3", branchResolveStage: "IF" }],
        ["slow IF", { ifCycles: 2 }],
        ["slow load, MEM x2", { memReadCycles: 3, depthMEM: 2 }],
    ];
    for (const [name, cfg] of configs) {
        const full = { ...getDefaultPipelineConfig(), ...cfg };
        const expected = getPipelinePenalties(full);
        const simulated = {
            loadUse: simulate(loadUse, cfg).counters.stallsRAW,
            aluToAlu: simulate([["add x1, x2, x3"], ["sub x4, x1, x5"]], cfg).counters.stallsRAW,
            mispredict: simulate(takenBranch, { ...cfg, branchPredictionPolicy: "static_not_taken" })
                .counters.branchPenaltyCycles,
            // Fill counts stages, so measure it with 1-cycle stages.
            fill: simulate(independent, { ...cfg, ifCycles: 1, idCycles: 1, wbCycles: 1 }).counters
                .totalCycles - independent.length,
        };
        assertEquals(expected, simulated, name);
    }
});
