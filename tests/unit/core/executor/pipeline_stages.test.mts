import { assert, assertEquals } from "https://deno.land/std/assert/mod.ts";
import fs from "node:fs";
import yaml from "js-yaml";
import * as creator from "../../../../src/core/core.mjs";
import { logger } from "../../../../src/core/utils/creator_logger.mjs";
import {
    getDefaultPipelineConfig,
    getPipelineConfig,
    getPipelinePenalties,
    expandTimeline,
    getPipelineSnapshot,
    getPipelineStages,
    LOGICAL_STAGES,
    MAX_STAGE_DEPTH,
    PIPELINE_LAYOUTS,
    PIPELINE_PRESETS,
    recordPipelineInstruction,
    resetPipelineState,
    committedUpTo,
    pipelineTypeStats,
    rowEnd,
    rowsAtCycle,
    setPipelineConfig,
    stageRoles,
    tokenAt,
    type PipelineConfig,
    type PipelineLayout,
    type PipelineRow,
} from "../../../../src/core/executor/pipeline.mts";

/*
 * Pipeline designs (3/4/5 stages) and sub-stages (stage depth): structure building,
 * config validation, scheduling invariants on random programs, derived penalties and
 * changing the structure in the middle of an execution.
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

function feed(program: Entry[], startPc = 0n): bigint {
    let pc = startPc;
    for (const [asm, target] of program) {
        const pcAfter = target !== undefined ? BigInt(target) : pc + 4n;
        recordPipelineInstruction({ asm, pcBefore: pc, pcAfter, nwords: 1 });
        pc = pcAfter;
    }
    return pc;
}

type TimelineRow = PipelineRow & { timeline: string[] };

/** Snapshot whose rows also carry the whole timeline from cycle 1 (index = cycle - 1). */
function snapshotWithTimeline() {
    const snap = getPipelineSnapshot();
    return { ...snap, rows: snap.rows.map((row): TimelineRow => ({ ...row, timeline: expandTimeline(row) })) };
}

function simulate(program: Entry[], cfg: Partial<PipelineConfig> = {}) {
    resetPipelineState();
    setPipelineConfig({ ...getDefaultPipelineConfig(), ...cfg, enabled: true });
    feed(program);
    return snapshotWithTimeline();
}

const ALL_LAYOUTS = Object.keys(PIPELINE_LAYOUTS) as PipelineLayout[];

/* ------------------------------------------------------------------------- */
/* Deterministic random generator (reproducible failures)                    */
/* ------------------------------------------------------------------------- */

function mulberry32(seed: number) {
    return () => {
        seed |= 0;
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function randomTools(seed: number) {
    const rand = mulberry32(seed);
    const int = (min: number, max: number) => min + Math.floor(rand() * (max - min + 1));
    const pick = <T,>(list: readonly T[]): T => list[int(0, list.length - 1)]!;
    return { rand, int, pick };
}

/** Random program over few registers, so dependencies are frequent. */
function randomProgram(seed: number): Entry[] {
    const { int, pick, rand } = randomTools(seed);
    const reg = () => `x${int(1, 5)}`;
    const program: Entry[] = [];
    let pc = 0;
    const length = int(6, 14);
    for (let i = 0; i < length; i += 1) {
        const op = pick(["add", "sub", "mul", "div", "lw", "sw", "beq", "add", "lw"] as const);
        let entry: Entry;
        if (op === "lw") entry = [`lw ${reg()}, 0(${reg()})`];
        else if (op === "sw") entry = [`sw ${reg()}, 0(${reg()})`];
        else if (op === "beq") {
            const taken = rand() < 0.5;
            entry = taken ? [`beq ${reg()}, ${reg()}, 8`, pc + 8] : [`beq ${reg()}, ${reg()}, 8`];
        } else entry = [`${op} ${reg()}, ${reg()}, ${reg()}`];
        program.push(entry);
        pc = entry[1] ?? pc + 4;
    }
    // A program never ends on a branch (there is always at least the exit call after
    // it): otherwise its penalty is counted but no later instruction pays for it.
    program.push(["add x6, x7, x8"]);
    return program;
}

/** Random but valid configuration (all latencies 1 when `unitLatencies`). */
function randomConfig(seed: number, unitLatencies = false): Partial<PipelineConfig> {
    const { int, pick, rand } = randomTools(seed);
    const cycles = () => (unitLatencies ? 1 : int(1, 3));
    return {
        layout: pick(ALL_LAYOUTS),
        depthIF: int(1, MAX_STAGE_DEPTH),
        depthID: int(1, MAX_STAGE_DEPTH),
        depthEX: int(1, MAX_STAGE_DEPTH),
        depthMEM: int(1, MAX_STAGE_DEPTH),
        depthWB: int(1, MAX_STAGE_DEPTH),
        forwardingEnabled: rand() < 0.5,
        branchResolveStage: pick(["IF", "ID", "EX"] as const),
        branchPredictionPolicy: pick(["static_not_taken", "static_taken"] as const),
        structuralUnifiedMemory: rand() < 0.3,
        ifCycles: cycles(),
        idCycles: cycles(),
        exAluCycles: cycles(),
        exMulCycles: cycles(),
        exDivCycles: cycles(),
        memReadCycles: cycles(),
        memWriteCycles: cycles(),
        wbCycles: cycles(),
    };
}

/* ------------------------------------------------------------------------- */
/* Timeline helpers                                                          */
/* ------------------------------------------------------------------------- */

/** Physical stage the row occupies in each cycle (a STALL stays in the previous stage). */
function occupancy(row: TimelineRow, names: Set<string>): (string | null)[] {
    let current: string | null = null;
    return row.timeline.map(token => {
        if (names.has(token)) current = token;
        else if (token !== "STALL") current = null;
        return current;
    });
}

const firstCycle = (row: TimelineRow, test: (token: string) => boolean) =>
    row.timeline.findIndex(test) + 1;
const lastCycle = (row: TimelineRow, test: (token: string) => boolean) =>
    row.timeline.findLastIndex(test) + 1;
const hasRole = (role: string) => (token: string) => (stageRoles(token) as string[]).includes(role);

/** Every rule a schedule must follow, whatever the configuration. Returns broken rules. */
function checkInvariants(program: Entry[], cfg: Partial<PipelineConfig>): string[] {
    const snap = simulate(program, cfg);
    const stageNames = snap.stages.map(stage => stage.name);
    const names = new Set(stageNames);
    const committed = snap.rows.filter(row => !row.flushed);
    const flushed = snap.rows.filter(row => row.flushed);
    const errors: string[] = [];

    // 1. Only known tokens.
    for (const row of snap.rows) {
        for (const token of row.timeline) {
            if (token !== "" && token !== "STALL" && token !== "FLUSH" && !names.has(token)) {
                errors.push(`I${row.id}: unknown token "${token}"`);
            }
        }
    }

    // 2. Committed rows go through every stage once, in order (stalls aside).
    for (const row of committed) {
        const path = row.timeline
            .filter(token => names.has(token))
            .filter((token, idx, list) => idx === 0 || token !== list[idx - 1]);
        if (path.join(" ") !== stageNames.join(" ")) {
            errors.push(`I${row.id}: path ${path.join(" ")} != ${stageNames.join(" ")}`);
        }
    }

    // 3. One instruction per physical stage and cycle (committed and wrong-path rows).
    const owner = new Map<string, number>();
    for (const row of snap.rows) {
        occupancy(row, names).forEach((stage, idx) => {
            if (!stage) return;
            const key = `${idx + 1}:${stage}`;
            if (owner.has(key)) errors.push(`cycle ${idx + 1}: ${stage} holds I${owner.get(key)} and I${row.id}`);
            owner.set(key, row.id);
        });
    }

    // 4. In order: each stage is entered in program order.
    for (const name of stageNames) {
        const entries = committed.map(row => firstCycle(row, token => token === name));
        for (let i = 1; i < entries.length; i += 1) {
            if (entries[i]! <= entries[i - 1]!) {
                errors.push(`${name}: I${committed[i]!.id} enters at ${entries[i]} after I${committed[i - 1]!.id} at ${entries[i - 1]}`);
            }
        }
    }

    // 5. RAW: the consumer executes only after the value exists (bypass or register file).
    const byId = new Map(committed.map(row => [row.id, row]));
    const full = getPipelineConfig();
    for (const dep of snap.dependencies) {
        if (dep.type !== "RAW") continue;
        const producer = byId.get(dep.fromId);
        const consumer = byId.get(dep.toId);
        if (!producer || !consumer) continue;
        const ready = full.forwardingEnabled
            ? lastCycle(producer, hasRole(producer.kind === "LOAD" ? "MEM" : "EX"))
            : lastCycle(producer, token => names.has(token));
        const uses = firstCycle(consumer, hasRole("EX"));
        if (uses <= ready) {
            errors.push(`RAW I${dep.fromId}→I${dep.toId} (${dep.register}): used at ${uses}, ready after ${ready}`);
        }
    }

    // 6. Unified memory: no fetch while a load/store accesses memory.
    if (full.structuralUnifiedMemory) {
        const memBusy = new Set<number>();
        for (const row of committed) {
            if (row.kind !== "LOAD" && row.kind !== "STORE") continue;
            row.timeline.forEach((token, idx) => hasRole("MEM")(token) && memBusy.add(idx + 1));
        }
        for (const row of snap.rows) {
            row.timeline.forEach((token, idx) => {
                if (hasRole("IF")(token) && memBusy.has(idx + 1)) {
                    errors.push(`cycle ${idx + 1}: I${row.id} fetches while memory is busy`);
                }
            });
        }
    }

    // 7. Wrong-path rows end with FLUSH; counters agree with the rows.
    for (const row of flushed) {
        const used = row.timeline.filter(token => token !== "");
        if (used[used.length - 1] !== "FLUSH") errors.push(`I${row.id}: flushed row does not end in FLUSH`);
    }
    if (snap.counters.flushCount !== flushed.length) {
        errors.push(`flushCount ${snap.counters.flushCount} != ${flushed.length} flushed rows`);
    }
    if (snap.counters.committedInstructions !== program.length) {
        errors.push(`committed ${snap.counters.committedInstructions} != ${program.length}`);
    }
    const longest = Math.max(...snap.rows.map(row => row.timeline.length));
    if (snap.counters.totalCycles !== longest) {
        errors.push(`totalCycles ${snap.counters.totalCycles} != longest timeline ${longest}`);
    }
    return errors;
}

/* ------------------------------------------------------------------------- */
/* Structure                                                                 */
/* ------------------------------------------------------------------------- */

Deno.test("stages: default configuration is the classic 5-stage pipeline", () => {
    const cfg = getDefaultPipelineConfig();
    assertEquals(cfg.layout, "classic5");
    assertEquals(getPipelineStages(cfg).map(s => s.name), ["IF", "ID", "EX", "MEM", "WB"]);
});

Deno.test("stages: names, roles and last sub-stage for each design and depth", () => {
    const base = getDefaultPipelineConfig();
    const stages = getPipelineStages({ ...base, layout: "merged4", depthIF: 2, depthEX: 3 });
    assertEquals(
        stages.map(s => [s.name, s.roles.join("+"), s.group, s.last]),
        [
            ["IF1", "IF", 0, false],
            ["IF2", "IF", 0, true],
            ["ID", "ID", 1, true],
            ["EX/MEM1", "EX+MEM", 2, false],
            ["EX/MEM2", "EX+MEM", 2, false],
            ["EX/MEM3", "EX+MEM", 2, true],
            ["WB", "WB", 3, true],
        ],
    );
    // In a merged group the depth comes from its first function: depthMEM is ignored.
    const merged = getPipelineStages({ ...base, layout: "merged3", depthMEM: 4, depthWB: 4 });
    assertEquals(merged.map(s => s.name), ["IF", "ID", "EX/MEM/WB"]);
});

Deno.test("stages: stage count is the sum of the group depths", () => {
    const base = getDefaultPipelineConfig();
    for (const layout of ALL_LAYOUTS) {
        for (let depth = 1; depth <= MAX_STAGE_DEPTH; depth += 1) {
            const cfg = { ...base, layout, depthIF: depth, depthID: depth, depthEX: depth, depthMEM: depth, depthWB: depth };
            const groups = PIPELINE_LAYOUTS[layout].groups.length;
            assertEquals(getPipelineStages(cfg).length, groups * depth, `${layout} x${depth}`);
        }
    }
});

Deno.test("stages: broken configuration objects fall back to safe values", () => {
    const base = getDefaultPipelineConfig();
    const noLayout = { ...base, layout: "seven" as PipelineLayout };
    assertEquals(getPipelineStages(noLayout).map(s => s.name), ["IF", "ID", "EX", "MEM", "WB"]);
    const noDepth = { ...base } as Partial<PipelineConfig>;
    delete noDepth.depthEX;
    assertEquals(getPipelineStages(noDepth as PipelineConfig).length, 5);
});

Deno.test("stages: token roles", () => {
    const cases: [string, string[]][] = [
        ["IF", ["IF"]],
        ["EX2", ["EX"]],
        ["MEM12", ["MEM"]],
        ["EX/MEM", ["EX", "MEM"]],
        ["EX/MEM/WB3", ["EX", "MEM", "WB"]],
        ["STALL", []],
        ["FLUSH", []],
        ["", []],
        ["ex", []],
        ["XYZ", []],
    ];
    for (const [token, roles] of cases) assertEquals(stageRoles(token), roles, token);
});

/* ------------------------------------------------------------------------- */
/* Validation (error cases)                                                  */
/* ------------------------------------------------------------------------- */

Deno.test("validation: depth is clamped to 1..4 and bad values keep the previous one", () => {
    const depthAfter = (value: unknown) => {
        setPipelineConfig({ ...getDefaultPipelineConfig(), depthEX: 3 });
        setPipelineConfig({ depthEX: value as number });
        return getPipelineConfig().depthEX;
    };
    assertEquals(depthAfter(0), 1);
    assertEquals(depthAfter(-3), 1);
    assertEquals(depthAfter(2.7), 2);
    assertEquals(depthAfter(100), MAX_STAGE_DEPTH);
    assertEquals(depthAfter(NaN), 3);
    assertEquals(depthAfter("abc"), 3);
    assertEquals(depthAfter(Infinity), 3);
    assertEquals(depthAfter(null), 3);
    assertEquals(depthAfter("2"), 2);
    setPipelineConfig(getDefaultPipelineConfig());
});

Deno.test("validation: unknown design falls back to 5 stages, missing keeps the current one", () => {
    setPipelineConfig({ ...getDefaultPipelineConfig(), layout: "merged4" });
    setPipelineConfig({ layout: "seven" as PipelineLayout });
    assertEquals(getPipelineConfig().layout, "classic5");
    setPipelineConfig({ layout: "merged3" });
    setPipelineConfig({ forwardingEnabled: false });
    assertEquals(getPipelineConfig().layout, "merged3");
    setPipelineConfig(getDefaultPipelineConfig());
});

Deno.test("validation: every preset is valid as is (the UI keeps it selected)", () => {
    const expectedStages: Record<string, number> = {
        classic_5_stage: 5,
        no_forwarding: 5,
        early_branch: 5,
        multicycle_units: 5,
        high_memory_latency_lab: 5,
        four_stage: 4,
        three_stage: 3,
        r4000_8_stage: 8,
    };
    for (const [id, preset] of Object.entries(PIPELINE_PRESETS)) {
        setPipelineConfig({ ...getDefaultPipelineConfig(), ...preset.config });
        const applied = getPipelineConfig();
        for (const [key, value] of Object.entries(preset.config)) {
            assertEquals(applied[key as keyof PipelineConfig], value, `${id}.${key}`);
        }
        assertEquals(getPipelineStages().length, expectedStages[id], id);
    }
    setPipelineConfig(getDefaultPipelineConfig());
});

/* ------------------------------------------------------------------------- */
/* Scheduling invariants on random programs and configurations               */
/* ------------------------------------------------------------------------- */

Deno.test("invariants: 400 random programs × configurations follow every rule", () => {
    const failures: string[] = [];
    for (let seed = 1; seed <= 400; seed += 1) {
        const program = randomProgram(seed);
        const cfg = randomConfig(seed * 7919);
        const errors = checkInvariants(program, cfg);
        if (errors.length > 0) {
            failures.push(`seed ${seed} ${JSON.stringify(cfg)}\n  ${program.map(e => e[0]).join("; ")}\n  ${errors.slice(0, 3).join("\n  ")}`);
        }
    }
    assertEquals(failures.length, 0, failures.slice(0, 3).join("\n\n"));
});

Deno.test("invariants: with 1-cycle stages, cycles = N + (stages - 1) + stalls", () => {
    const failures: string[] = [];
    for (let seed = 1; seed <= 300; seed += 1) {
        const program = randomProgram(seed);
        // Includes unified memory: a fetch waiting for the port while the pipeline is
        // stalled anyway must not be counted twice.
        const cfg = randomConfig(seed * 104729, true);
        const snap = simulate(program, cfg);
        const expected = program.length + (snap.stages.length - 1) + snap.counters.stallsTotal;
        if (snap.counters.totalCycles !== expected) {
            failures.push(`seed ${seed}: ${snap.counters.totalCycles} != ${expected} ${JSON.stringify(cfg)}`);
        }
    }
    assertEquals(failures.length, 0, failures.slice(0, 3).join("\n"));
});

/* ------------------------------------------------------------------------- */
/* Derived penalties                                                         */
/* ------------------------------------------------------------------------- */

Deno.test("penalties: match simulation for every design × depth × forwarding × resolve stage", () => {
    const loadUse: Entry[] = [["lw a0, 0(sp)"], ["add x11, x10, x12"]];
    const aluChain: Entry[] = [["add x1, x2, x3"], ["sub x4, x1, x5"]];
    const branch: Entry[] = [["beq x1, x2, 16", 16], ["add x3, x4, x5"]];
    const failures: string[] = [];
    let checked = 0;
    for (const layout of ALL_LAYOUTS) {
        for (let d = 0; d < 3 ** 4; d += 1) {
            const [depthIF, depthID, depthEX, depthMEM] = [0, 1, 2, 3].map(i => (Math.floor(d / 3 ** i) % 3) + 1);
            for (const forwardingEnabled of [true, false]) {
                for (const branchResolveStage of ["IF", "ID", "EX"] as const) {
                    const cfg: Partial<PipelineConfig> = {
                        layout, depthIF, depthID, depthEX, depthMEM, forwardingEnabled, branchResolveStage,
                    };
                    const derived = getPipelinePenalties({ ...getDefaultPipelineConfig(), ...cfg });
                    const simulated = {
                        loadUse: simulate(loadUse, cfg).counters.stallsRAW,
                        aluToAlu: simulate(aluChain, cfg).counters.stallsRAW,
                        mispredict: simulate(branch, cfg).counters.branchPenaltyCycles,
                        fill: simulate([["add x1, x2, x3"]], cfg).counters.totalCycles - 1,
                    };
                    checked += 1;
                    if (JSON.stringify(derived) !== JSON.stringify(simulated)) {
                        failures.push(`${JSON.stringify(cfg)}: derived ${JSON.stringify(derived)} simulated ${JSON.stringify(simulated)}`);
                    }
                }
            }
        }
    }
    assertEquals(checked, 3 * 81 * 2 * 3);
    assertEquals(failures.length, 0, failures.slice(0, 3).join("\n"));
});

Deno.test("penalties: match simulation with random latencies", () => {
    const loadUse: Entry[] = [["lw a0, 0(sp)"], ["add x11, x10, x12"]];
    const aluChain: Entry[] = [["add x1, x2, x3"], ["sub x4, x1, x5"]];
    const branch: Entry[] = [["beq x1, x2, 16", 16], ["add x3, x4, x5"]];
    const failures: string[] = [];
    for (let seed = 1; seed <= 300; seed += 1) {
        const cfg = {
            ...randomConfig(seed * 31),
            // Penalties are defined for a mispredicted branch without memory port conflicts.
            branchPredictionPolicy: "static_not_taken" as const,
            structuralUnifiedMemory: false,
        };
        const derived = getPipelinePenalties({ ...getDefaultPipelineConfig(), ...cfg });
        const simulated = {
            loadUse: simulate(loadUse, cfg).counters.stallsRAW,
            aluToAlu: simulate(aluChain, cfg).counters.stallsRAW,
            mispredict: simulate(branch, cfg).counters.branchPenaltyCycles,
        };
        const { fill: _fill, ...comparable } = derived;
        if (JSON.stringify(comparable) !== JSON.stringify(simulated)) {
            failures.push(`seed ${seed} ${JSON.stringify(cfg)}: derived ${JSON.stringify(comparable)} simulated ${JSON.stringify(simulated)}`);
        }
    }
    assertEquals(failures.length, 0, failures.slice(0, 3).join("\n"));
});

/* ------------------------------------------------------------------------- */
/* Changing the structure during an execution                                */
/* ------------------------------------------------------------------------- */

Deno.test("mid-execution: switching to a deeper or shallower design does not break the schedule", () => {
    resetPipelineState();
    setPipelineConfig({ ...getDefaultPipelineConfig(), enabled: true });
    let pc = feed([["add x1, x2, x3"], ["lw x4, 0(x1)"]]);

    setPipelineConfig({ ...PIPELINE_PRESETS.r4000_8_stage.config });
    pc = feed([["add x5, x4, x1"], ["sub x6, x5, x5"]], pc);

    setPipelineConfig({ ...PIPELINE_PRESETS.three_stage.config });
    feed([["add x7, x6, x5"]], pc);

    const snap = snapshotWithTimeline();
    assertEquals(snap.counters.committedInstructions, 5);
    assert(
        snap.events.some(e => e.includes("Configuration changed mid-execution")),
        "the user is told to reset",
    );
    // Each row uses the stage names of the design it was scheduled with.
    const tokens = (id: number) => new Set(snap.rows.find(r => r.id === id)!.timeline.filter(t => t && t !== "STALL"));
    assert(tokens(1).has("MEM") && !tokens(1).has("IF1"));
    assert(tokens(3).has("IF1") && tokens(3).has("MEM3"));
    assert(tokens(5).has("EX/MEM/WB"));
    // Still in order, and no instruction is fetched before the previous one.
    const fetch = snap.rows.map(r => r.timeline.findIndex(t => (stageRoles(t) as string[]).includes("IF")));
    for (let i = 1; i < fetch.length; i += 1) assert(fetch[i]! > fetch[i - 1]!, `fetch order at I${i + 1}`);
    for (const row of snap.rows) {
        assert(row.timeline.every(t => typeof t === "string" && !t.includes("undefined")), `I${row.id} tokens`);
    }
});

Deno.test("mid-execution: reset after a structure change schedules cleanly", () => {
    resetPipelineState();
    setPipelineConfig({ ...PIPELINE_PRESETS.r4000_8_stage.config, enabled: true });
    feed([["add x1, x2, x3"]]);
    resetPipelineState();
    setPipelineConfig({ ...getDefaultPipelineConfig(), enabled: true });
    feed([["add x1, x2, x3"], ["add x4, x5, x6"]]);
    const snap = snapshotWithTimeline();
    assertEquals(snap.counters.totalCycles, 6);
    assertEquals(snap.rows[0]!.timeline.join(" "), "IF ID EX MEM WB");
    assertEquals(snap.events.length, 0);
});

/* ------------------------------------------------------------------------- */
/* Concrete scenarios                                                        */
/* ------------------------------------------------------------------------- */

Deno.test("scenario: deep fetch squashes one wrong-path instruction per lost cycle", () => {
    const snap = simulate([["beq x1, x2, 16", 16], ["add x3, x4, x5"]], {
        depthIF: 3,
        branchResolveStage: "EX",
    });
    const flushed = snap.rows.filter(r => r.flushed);
    assertEquals(snap.counters.branchPenaltyCycles, 4);
    assertEquals(flushed.length, 4);
    for (const row of flushed) {
        assert(row.timeline.filter(t => t).every(t => t === "FLUSH" || t === "STALL" || (stageRoles(t) as string[]).length > 0));
    }
});

Deno.test("scenario: non-pipelined multiplier still blocks with a split EX", () => {
    const snap = simulate([["mul x1, x2, x3"], ["mul x4, x5, x6"]], { depthEX: 2, exMulCycles: 3 });
    // The 3 MUL cycles happen in EX2 (the last sub-stage): the second MUL waits there.
    assertEquals(snap.rows[0]!.timeline.join(" "), "IF ID EX1 EX2 EX2 EX2 MEM WB");
    assertEquals(snap.counters.stallsStructural, 2);
});

Deno.test("scenario: 3-stage design writes back in the execute stage (no RAW stalls at all)", () => {
    for (const forwardingEnabled of [true, false]) {
        const snap = simulate(
            [["lw x1, 0(x2)"], ["add x3, x1, x1"], ["sub x4, x3, x1"], ["mul x5, x4, x3"]],
            { layout: "merged3", forwardingEnabled },
        );
        assertEquals(snap.counters.stallsRAW, 0, `forwarding ${forwardingEnabled}`);
    }
});

Deno.test("scenario: logical stages always appear in program order inside each design", () => {
    for (const layout of ALL_LAYOUTS) {
        const roles = getPipelineStages({ ...getDefaultPipelineConfig(), layout }).flatMap(s => s.roles);
        const unique = roles.filter((role, idx) => roles.indexOf(role) === idx);
        assertEquals(unique, LOGICAL_STAGES, layout);
    }
});

/* ------------------------------------------------------------------------- */
/* Storage and snapshots (performance)                                       */
/* ------------------------------------------------------------------------- */

Deno.test("storage: rows keep only the cycles they use", () => {
    const program: Entry[] = Array.from({ length: 300 }, (_, i) => [`add x${1 + (i % 5)}, x6, x7`]);
    resetPipelineState();
    setPipelineConfig({ ...getDefaultPipelineConfig(), enabled: true });
    feed(program);
    const snap = getPipelineSnapshot();
    // 5 stages, no stalls: 5 tokens per row, whatever cycle the row starts in.
    assert(snap.rows.every(row => row.tokens.length === 5), "5 tokens per row");
    const last = snap.rows[snap.rows.length - 1]!;
    assertEquals([last.start, rowEnd(last)], [300, 304]);
    assertEquals(snap.counters.totalCycles, 304);
    assertEquals([tokenAt(last, 299), tokenAt(last, 300), tokenAt(last, 304), tokenAt(last, 305)], ["", "IF", "WB", ""]);
});

Deno.test("snapshots: cached until something changes, rows shared and frozen", () => {
    resetPipelineState();
    setPipelineConfig({ ...getDefaultPipelineConfig(), enabled: true });
    feed([["lw x1, 0(x2)"], ["add x3, x1, x4"]]);
    const a = getPipelineSnapshot();
    assert(a === getPipelineSnapshot(), "same snapshot while nothing changes");
    assert(Object.isFrozen(a) && Object.isFrozen(a.rows) && Object.isFrozen(a.rows[0]!), "frozen");
    assert(Object.isFrozen(a.rows[0]!.tokens) && Object.isFrozen(a.dependencies[0]!), "frozen tokens and dependencies");

    feed([["sub x5, x3, x1"]], 8n);
    const b = getPipelineSnapshot();
    assert(a !== b, "new snapshot after an instruction");
    assertEquals([a.rows.length, b.rows.length], [2, 3]);
    assert(a.rows[0] === b.rows[0], "old rows are shared, not copied");

    setPipelineConfig({ forwardingEnabled: false });
    assert(getPipelineSnapshot() !== b, "new snapshot after a config change");
    const c = getPipelineSnapshot();
    resetPipelineState();
    assertEquals(getPipelineSnapshot().rows.length, 0);
    assertEquals(c.rows.length, 3, "an old snapshot is not changed by a reset");
});

Deno.test("rowsAtCycle: same rows as a full scan, on random programs and designs", () => {
    const failures: string[] = [];
    for (let seed = 1; seed <= 200; seed += 1) {
        resetPipelineState();
        setPipelineConfig({ ...getDefaultPipelineConfig(), ...randomConfig(seed * 7919 + 3), enabled: true });
        let pc = feed(randomProgram(seed));
        // Change the design in the middle of the execution too.
        setPipelineConfig({ ...randomConfig(seed * 31 + 11) });
        pc = feed(randomProgram(seed + 5000), pc);
        feed(randomProgram(seed + 9000), pc);
        const snap = getPipelineSnapshot();
        for (let cycle = 0; cycle <= snap.counters.totalCycles + 1; cycle += 1) {
            const expected = snap.rows.filter(row => tokenAt(row, cycle) !== "").map(row => row.id);
            const got = rowsAtCycle(snap.rows, cycle).map(row => row.id);
            if (JSON.stringify(expected) !== JSON.stringify(got)) {
                failures.push(`seed ${seed} cycle ${cycle}: ${got} != ${expected}`);
                break;
            }
        }
    }
    assertEquals(failures.slice(0, 5), []);
});

Deno.test("type stats: running totals match adding every row, at any revealed cycle", () => {
    const types = ["Arithmetic integer", "Memory access", "Conditional bifurcation"];
    const failures: string[] = [];
    for (let seed = 1; seed <= 150; seed += 1) {
        resetPipelineState();
        setPipelineConfig({ ...getDefaultPipelineConfig(), ...randomConfig(seed * 613 + 1), enabled: true });
        let pc = 0n;
        for (const [i, [asm, target]] of randomProgram(seed).entries()) {
            const pcAfter = target !== undefined ? BigInt(target) : pc + 4n;
            recordPipelineInstruction({ asm, pcBefore: pc, pcAfter, nwords: 1, instructionType: types[i % 3] });
            pc = pcAfter;
        }
        const snap = getPipelineSnapshot();
        for (let limit = 0; limit <= snap.counters.totalCycles; limit += 1) {
            const expected = new Map<string, { instructions: number; cycles: number }>();
            let committed = 0;
            for (const row of snap.rows) {
                if (row.flushed) continue;
                const cycles = row.tokens.filter((t, i) => t !== "" && row.start + i <= limit).length;
                if (cycles > 0) committed += 1;
                if (!row.type || cycles === 0) continue;
                const entry = expected.get(row.type) ?? { instructions: 0, cycles: 0 };
                entry.instructions += 1;
                entry.cycles += cycles;
                expected.set(row.type, entry);
            }
            const got = pipelineTypeStats(snap, limit);
            const sorted = (m: Map<string, unknown>) => JSON.stringify([...m].sort());
            if (sorted(got) !== sorted(expected) || committedUpTo(snap, limit) !== committed) {
                failures.push(`seed ${seed} limit ${limit}: ${sorted(got)} != ${sorted(expected)}`);
                break;
            }
        }
    }
    assertEquals(failures.slice(0, 3), []);
});
