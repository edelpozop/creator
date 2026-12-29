/**
 * Copyright 2018-2026 CREATOR Team.
 *
 * This file is part of CREATOR.
 */

import { status, WORDSIZE, BYTESIZE, architecture } from "../core.mjs";
import { coreEvents } from "../events.mts";

/*
 * Educational in-order 5-stage pipeline model (IF, ID, EX, MEM, WB).
 *
 * The functional simulator executes instructions sequentially; every committed
 * instruction is fed to `recordPipelineInstruction`, which schedules it in the
 * pipeline with the classic in-order recurrence:
 *
 *   an instruction enters stage S when
 *     (a) it has spent the configured latency in the previous stage, and
 *     (b) the previous instruction has already left S (no overtaking), and
 *     (c) for EX: its source operands are available (RAW, with/without bypass).
 *
 * Cycles an instruction spends in a stage beyond its latency are STALL cycles.
 * Wrong-path instructions fetched before a branch/jump is resolved are shown as
 * flushed rows.
 */

export type BranchResolveStage = "IF" | "ID" | "EX";

/** The five classic functions every design implements, in program order. */
export type LogicalStage = "IF" | "ID" | "EX" | "MEM" | "WB";
export const LOGICAL_STAGES: LogicalStage[] = ["IF", "ID", "EX", "MEM", "WB"];

/** Pipeline design: which functions share a physical stage. */
export type PipelineLayout = "classic5" | "merged4" | "merged3";

export const PIPELINE_LAYOUTS: Record<
    PipelineLayout,
    { label: string; description: string; groups: LogicalStage[][] }
> = {
    classic5: {
        label: "5 stages",
        description: "IF · ID · EX · MEM · WB",
        groups: [["IF"], ["ID"], ["EX"], ["MEM"], ["WB"]],
    },
    merged4: {
        label: "4 stages",
        description: "IF · ID · EX+MEM · WB: memory is accessed with the ALU, so no load-use stall",
        groups: [["IF"], ["ID"], ["EX", "MEM"], ["WB"]],
    },
    merged3: {
        label: "3 stages",
        description: "IF · ID · EX+MEM+WB: results are written in the execute stage (ARM7-like)",
        groups: [["IF"], ["ID"], ["EX", "MEM", "WB"]],
    },
};

export const MAX_STAGE_DEPTH = 4;

/** One physical pipeline stage (a slot that holds one instruction per cycle). */
export type PhysicalStage = {
    /** Timeline token: "EX", "EX2", "EX/MEM"... */
    name: string;
    /** Functions performed in this stage. */
    roles: LogicalStage[];
    /** Index of the design group it belongs to. */
    group: number;
    /** Last sub-stage of its group: where the group's extra latency is spent. */
    last: boolean;
};
export type BranchPredictionPolicy = "static_not_taken" | "static_taken";

export type PipelineConfig = {
    enabled: boolean;
    forwardingEnabled: boolean;
    branchResolveStage: BranchResolveStage;
    branchPredictionPolicy: BranchPredictionPolicy;
    structuralUnifiedMemory: boolean;
    /** Design (which functions share a stage). */
    layout: PipelineLayout;
    /** Pipelined sub-stages per design group, keyed by the group's first function. */
    depthIF: number;
    depthID: number;
    depthEX: number;
    depthMEM: number;
    depthWB: number;
    ifCycles: number;
    idCycles: number;
    exAluCycles: number;
    exMulCycles: number;
    exDivCycles: number;
    memReadCycles: number;
    memWriteCycles: number;
    wbCycles: number;
};

export type PipelineCounters = {
    totalCycles: number;
    committedInstructions: number;
    stallsTotal: number;
    stallsRAW: number;
    stallsControl: number;
    stallsStructural: number;
    hazardRAW: number;
    hazardWAR: number;
    hazardWAW: number;
    hazardControl: number;
    hazardStructural: number;
    flushCount: number;
    branchTotal: number;
    branchTaken: number;
    branchNotTaken: number;
    branchPredictCorrect: number;
    branchPredictWrong: number;
    branchPenaltyCycles: number;
    jumpTotal: number;
    forwardingUses: number;
};

export type DependencyType = "RAW" | "WAR" | "WAW";

export type PipelineDependency = {
    type: DependencyType;
    fromId: number;
    toId: number;
    register: string;
};

export type PipelineRow = {
    id: number;
    asm: string;
    pc: string;
    /**
     * Cycle (1-based) of `tokens[0]`, 0 while the row is empty. Rows only keep the
     * cycles they use: a long execution would otherwise store rows × cycles cells.
     */
    start: number;
    /** Stage (or STALL/FLUSH) per cycle from `start` on; "" for an unused cycle. */
    tokens: string[];
    /** Instruction class, used by the UI to place dependency arrows. */
    kind?: InstructionKind;
    /** Statistics category of the instruction (architecture `type`, e.g. "Memory access"). */
    type?: string;
    /** True for wrong-path instructions squashed by a branch/jump. */
    flushed?: boolean;
};

/** Token of the row in a cycle (1-based), "" when the row does not use it. */
export function tokenAt(row: PipelineRow, cycle: number): string {
    return row.tokens[cycle - row.start] ?? "";
}

/** Last cycle used by the row (0 when empty). */
export function rowEnd(row: PipelineRow): number {
    return row.tokens.length === 0 ? 0 : row.start + row.tokens.length - 1;
}

/**
 * Rows that use `cycle`, in order, without scanning the whole execution. Rows are
 * stored in fetch order, so their first cycles never decrease: a binary search finds
 * the last row already fetched, and going back stops once rows keep having finished
 * (in order, an instruction never completes before the ones ahead of it; the margin
 * covers wrong-path rows and a design changed in the middle of the execution).
 */
export function rowsAtCycle(rows: readonly PipelineRow[], cycle: number): PipelineRow[] {
    let lo = 0;
    let hi = rows.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        const start = rows[mid]!.start;
        // Empty rows (start 0) never happen in practice; treat them as already fetched.
        if (start <= cycle) lo = mid + 1;
        else hi = mid;
    }
    const found: PipelineRow[] = [];
    let finished = 0;
    for (let i = lo - 1; i >= 0 && finished < ROWS_AT_CYCLE_MARGIN; i -= 1) {
        const row = rows[i]!;
        if (rowEnd(row) < cycle) {
            finished += 1;
            continue;
        }
        finished = 0;
        if (tokenAt(row, cycle) !== "") found.push(row);
    }
    return found.reverse();
}
const ROWS_AT_CYCLE_MARGIN = 64;

/** Cycles the row uses up to `limit` (inclusive). */
function cyclesUpTo(row: PipelineRow, limit: number): number {
    let cycles = 0;
    const last = Math.min(row.tokens.length, limit - row.start + 1);
    for (let i = 0; i < last; i += 1) if (row.tokens[i] !== "") cycles += 1;
    return cycles;
}

/**
 * Visits the committed rows that still use cycles after `limit` (the newest ones),
 * stopping as `rowsAtCycle` does once rows keep having finished.
 */
function forEachRowAfter(rows: readonly PipelineRow[], limit: number, visit: (row: PipelineRow) => void): void {
    let finished = 0;
    for (let i = rows.length - 1; i >= 0 && finished < ROWS_AT_CYCLE_MARGIN; i -= 1) {
        const row = rows[i]!;
        if (rowEnd(row) <= limit) {
            finished += 1;
            continue;
        }
        finished = 0;
        if (!row.flushed) visit(row);
    }
}

/**
 * Per instruction type, instructions that entered the pipeline and cycles spent in it
 * up to cycle `limit` (the revealed one while stepping cycle by cycle). Starts from
 * the running totals and only corrects the newest rows, which may go past `limit`.
 */
export function pipelineTypeStats(
    snapshot: Pick<PipelineSnapshot, "rows" | "typeTotals">,
    limit: number,
): Map<string, { instructions: number; cycles: number }> {
    const result = new Map<string, { instructions: number; cycles: number }>();
    for (const [type, total] of Object.entries(snapshot.typeTotals)) result.set(type, { ...total });
    forEachRowAfter(snapshot.rows, limit, row => {
        const entry = row.type ? result.get(row.type) : undefined;
        if (!entry) return;
        const shown = cyclesUpTo(row, limit);
        entry.cycles -= cyclesUpTo(row, Infinity) - shown;
        if (shown === 0) entry.instructions -= 1;
    });
    for (const [type, entry] of result) if (entry.instructions <= 0) result.delete(type);
    return result;
}

/** Committed instructions that entered the pipeline by cycle `limit`. */
export function committedUpTo(
    snapshot: Pick<PipelineSnapshot, "rows" | "counters">,
    limit: number,
): number {
    let count = snapshot.counters.committedInstructions;
    forEachRowAfter(snapshot.rows, limit, row => {
        if (row.start > limit) count -= 1;
    });
    return count;
}

/** Whole timeline from cycle 1 (index = cycle - 1): handy for tests and debugging. */
export function expandTimeline(row: PipelineRow): string[] {
    return row.tokens.length === 0
        ? []
        : [...Array<string>(row.start - 1).fill(""), ...row.tokens];
}

type PipelineSnapshot = {
    enabled: boolean;
    config: PipelineConfig;
    counters: PipelineCounters;
    /** Shared and frozen: rows never change once scheduled. */
    rows: readonly PipelineRow[];
    dependencies: readonly PipelineDependency[];
    /** Physical stages of the current design, in order. */
    stages: PhysicalStage[];
    revealCycleLimit: number | null;
    phaseSteppingActive: boolean;
    nextFetchCycle: number;
    /**
     * Per instruction type (architecture `type`): committed instructions and the cycles
     * they spend in the pipeline, kept as they are scheduled so views need not add
     * up every row.
     */
    typeTotals: Readonly<Record<string, { instructions: number; cycles: number }>>;
};

/** Cycle at which an instruction enters each physical stage, plus the cycle after the last ends. */
type StageTimes = { t: number[]; done: number };
/** Cycles each physical stage takes for one instruction. */
type StageLatencies = number[];

type DepthKey = "depthIF" | "depthID" | "depthEX" | "depthMEM" | "depthWB";
const depthKey = (stage: LogicalStage): DepthKey => `depth${stage}` as DepthKey;

/** Physical stages of a configuration: each design group split into its depth. */
export function getPipelineStages(cfg: PipelineConfig = config): PhysicalStage[] {
    const groups = (PIPELINE_LAYOUTS[cfg.layout] ?? PIPELINE_LAYOUTS.classic5).groups;
    const stages: PhysicalStage[] = [];
    groups.forEach((roles, group) => {
        const base = roles.join("/");
        const depth = cfg[depthKey(roles[0]!)] ?? 1;
        for (let i = 1; i <= depth; i += 1) {
            stages.push({
                name: depth > 1 ? `${base}${i}` : base,
                roles,
                group,
                last: i === depth,
            });
        }
    });
    return stages;
}

/** Functions of a timeline token ("EX2" → [EX], "EX/MEM" → [EX, MEM], "STALL" → []). */
export function stageRoles(token: string): LogicalStage[] {
    return token
        .replace(/\d+$/, "")
        .split("/")
        .filter((part): part is LogicalStage => (LOGICAL_STAGES as string[]).includes(part));
}

/** Cycles of each physical stage: one per sub-stage, the group's extra latency on its last one. */
function stageLatencies(
    stages: PhysicalStage[],
    roleLatency: Record<LogicalStage, number>,
): StageLatencies {
    return stages.map(stage =>
        stage.last ? 1 + stage.roles.reduce((sum, role) => sum + roleLatency[role] - 1, 0) : 1,
    );
}

const firstIndexOf = (stages: PhysicalStage[], role: LogicalStage) =>
    stages.findIndex(stage => stage.roles.includes(role));
const lastIndexOf = (stages: PhysicalStage[], role: LogicalStage) =>
    stages.findLastIndex(stage => stage.roles.includes(role));

export type PipelinePenalties = {
    /** Stalls of an instruction that uses the result of the load right before it. */
    loadUse: number;
    /** Stalls between two dependent ALU instructions in a row. */
    aluToAlu: number;
    /** Cycles lost by a mispredicted branch (independent operands). */
    mispredict: number;
    /** Cycles until the first instruction completes: number of stages - 1 extra cycles. */
    fill: number;
};

/**
 * Hazard costs that follow from a configuration, with no other stalls around. They
 * replay the scheduler's rules for two instructions on an empty pipeline (tests check
 * they agree with simulation):
 *  - A dependent instruction's first EX sub-stage needs the value produced at the end of
 *    the last EX sub-stage (last MEM one for loads) with forwarding, or at the end of
 *    the pipeline without it. Waiting for a busy stage is structural, not RAW.
 *  - A mispredicted branch refetches when it leaves its resolve stage; the successor then
 *    reaches ID that much later than a sequential fetch would.
 */
export function getPipelinePenalties(cfg: PipelineConfig = config): PipelinePenalties {
    const stages = getPipelineStages(cfg);
    const n = stages.length;
    const latencies = (memCycles: number) =>
        stageLatencies(stages, {
            IF: cfg.ifCycles,
            ID: cfg.idCycles,
            EX: cfg.exAluCycles,
            MEM: memCycles,
            WB: cfg.wbCycles,
        });
    const alu = latencies(1);
    const load = latencies(cfg.memReadCycles);
    const prefix = (list: number[]) => list.map((_, k) => list.slice(0, k).reduce((a, b) => a + b, 0));

    const exFirst = firstIndexOf(stages, "EX");
    const exLast = lastIndexOf(stages, "EX");
    const memLast = lastIndexOf(stages, "MEM");

    /**
     * Stalls of an ALU consumer right behind `producer` (same rules as the scheduler,
     * empty pipeline): it enters stage k when it has finished k-1 and the producer has
     * left k; its first EX sub-stage also waits for the value. Waiting for a busy stage
     * is structural, so only what the value adds on top is a RAW stall.
     */
    const rawDelay = (producer: number[], valueStage: number): number => {
        const p = prefix(producer);
        const leave = (k: number) => (k + 1 < n ? p[k + 1]! : p[n - 1]! + producer[n - 1]!);
        let c = leave(0);
        for (let k = 1; k <= exFirst; k += 1) c = Math.max(c + alu[k - 1]!, leave(k));
        const ready = cfg.forwardingEnabled
            ? p[valueStage]! + producer[valueStage]!
            : p[n - 1]! + producer[n - 1]!;
        return Math.max(0, ready - c);
    };

    // Branch fetched at 0 with no stalls: the sequential successor is fetched after the
    // first stage, the redirected one when the branch leaves its resolve stage.
    const b = prefix(alu);
    const branch: StageTimes = { t: b, done: b[n - 1]! + alu[n - 1]! };
    const sequentialFetch = alu[0]!;
    const redirect = Math.max(leaveOf(branch, lastIndexOf(stages, cfg.branchResolveStage)), sequentialFetch);

    return {
        loadUse: rawDelay(load, memLast),
        aluToAlu: rawDelay(alu, exLast),
        mispredict:
            successorDone(stages, branch, redirect, cfg) - successorDone(stages, branch, sequentialFetch, cfg),
        fill: n - 1,
    };
}

/** Cycle in which an instruction leaves physical stage `k` (enters the next one). */
const leaveOf = (times: StageTimes, k: number) =>
    k + 1 < times.t.length ? times.t[k + 1]! : times.done;

/**
 * Cycle in which the instruction after a control instruction completes if fetched at
 * `fetch`: it enters each stage when it has finished the previous one and the control
 * instruction (`ahead`) has left it. Assumes 1-cycle ALU behaviour for the successor.
 */
function successorDone(stages: PhysicalStage[], ahead: StageTimes, fetch: number, cfg = config): number {
    const lat = stageLatencies(stages, {
        IF: cfg.ifCycles,
        ID: cfg.idCycles,
        EX: cfg.exAluCycles,
        MEM: 1,
        WB: cfg.wbCycles,
    });
    let at = fetch;
    for (let k = 1; k < stages.length; k += 1) at = Math.max(at + lat[k - 1]!, leaveOf(ahead, k));
    return at + lat[stages.length - 1]!;
}

export type InstructionKind = "ALU" | "LOAD" | "STORE" | "BRANCH" | "JUMP";

type CommittedInstruction = {
    asm: string;
    instructionType?: string;
    nwords?: number;
    pcBefore: bigint;
    pcAfter: bigint;
};

type ProducerInfo = {
    id: number;
    /** First cycle a consumer can start EX using the bypass network. */
    availForward: number;
    /** First cycle a consumer can start EX reading the register file. */
    availRegFile: number;
    isLoad: boolean;
};

const defaultConfig: PipelineConfig = {
    enabled: false,
    forwardingEnabled: true,
    branchResolveStage: "EX",
    branchPredictionPolicy: "static_not_taken",
    structuralUnifiedMemory: false,
    layout: "classic5",
    depthIF: 1,
    depthID: 1,
    depthEX: 1,
    depthMEM: 1,
    depthWB: 1,
    ifCycles: 1,
    idCycles: 1,
    exAluCycles: 1,
    exMulCycles: 2,
    exDivCycles: 4,
    memReadCycles: 1,
    memWriteCycles: 1,
    wbCycles: 1,
};

export type PipelinePresetId =
    | "classic_5_stage"
    | "no_forwarding"
    | "early_branch"
    | "multicycle_units"
    | "high_memory_latency_lab"
    | "four_stage"
    | "three_stage"
    | "r4000_8_stage";

/** Classic 5-stage timing every preset starts from. */
const classicTiming: Omit<PipelineConfig, "enabled"> = {
    forwardingEnabled: true,
    branchResolveStage: "EX",
    branchPredictionPolicy: "static_not_taken",
    structuralUnifiedMemory: false,
    layout: "classic5",
    depthIF: 1,
    depthID: 1,
    depthEX: 1,
    depthMEM: 1,
    depthWB: 1,
    ifCycles: 1,
    idCycles: 1,
    exAluCycles: 1,
    exMulCycles: 1,
    exDivCycles: 1,
    memReadCycles: 1,
    memWriteCycles: 1,
    wbCycles: 1,
};

export const PIPELINE_PRESETS: Record<
    PipelinePresetId,
    { label: string; description: string; config: Omit<PipelineConfig, "enabled"> }
> = {
    classic_5_stage: {
        label: "Classic 5-stage",
        description: "Forwarding, branches resolved in EX, all latencies 1.",
        config: { ...classicTiming },
    },
    no_forwarding: {
        label: "No forwarding",
        description: "Classic pipeline without bypass: every RAW waits for WB.",
        config: { ...classicTiming, forwardingEnabled: false },
    },
    early_branch: {
        label: "Early branch (ID)",
        description: "Branches resolved in ID: smaller penalty, extra RAW stalls on compares.",
        config: { ...classicTiming, branchResolveStage: "ID" },
    },
    multicycle_units: {
        label: "Multi-cycle MUL/DIV",
        description: "Non-pipelined multiplier (4) and divider (10): structural stalls in EX.",
        config: { ...classicTiming, exMulCycles: 4, exDivCycles: 10 },
    },
    high_memory_latency_lab: {
        label: "Slow unified memory",
        description: "Single memory port shared by IF and MEM, 3-cycle data accesses.",
        config: {
            ...classicTiming,
            structuralUnifiedMemory: true,
            exMulCycles: 2,
            exDivCycles: 4,
            memReadCycles: 3,
            memWriteCycles: 3,
        },
    },
    four_stage: {
        label: "4-stage (EX+MEM)",
        description: "Memory accessed in the execute stage: loads forward like ALU results.",
        config: { ...classicTiming, layout: "merged4" },
    },
    three_stage: {
        label: "3-stage (ARM7-like)",
        description: "Fetch, decode and a single execute stage that also accesses memory and writes back.",
        config: { ...classicTiming, layout: "merged3" },
    },
    r4000_8_stage: {
        label: "8-stage (R4000-like)",
        description:
            "Fetch split in 2 and memory in 3 sub-stages (IF IS RF EX DF DS TC WB): longer load-use and branch penalties.",
        config: { ...classicTiming, depthIF: 2, depthMEM: 3 },
    },
};

const emptyCounters = (): PipelineCounters => ({
    totalCycles: 0,
    committedInstructions: 0,
    stallsTotal: 0,
    stallsRAW: 0,
    stallsControl: 0,
    stallsStructural: 0,
    hazardRAW: 0,
    hazardWAR: 0,
    hazardWAW: 0,
    hazardControl: 0,
    hazardStructural: 0,
    flushCount: 0,
    branchTotal: 0,
    branchTaken: 0,
    branchNotTaken: 0,
    branchPredictCorrect: 0,
    branchPredictWrong: 0,
    branchPenaltyCycles: 0,
    jumpTotal: 0,
    forwardingUses: 0,
});

let config: PipelineConfig = { ...defaultConfig };
let counters: PipelineCounters = emptyCounters();
let rows: PipelineRow[] = [];
let typeTotals: Record<string, { instructions: number; cycles: number }> = {};
let dependencies: PipelineDependency[] = [];
let nextInstructionId = 1;
let nextFlushedId = -1;
// Earliest cycle in which the next committed instruction may be fetched.
let nextFetchCycle = 1;
let eventLog: { cycle: number; seq: number; text: string }[] = [];
let eventSeq = 0;
let revealCycleLimit: number | null = null;
let phaseSteppingActive = false;
// Stage entry times of the previously scheduled (committed) instruction.
let prevTimes: StageTimes | null = null;
let prevLat: StageLatencies | null = null;

// Cycles in which the (unified) memory port is used by a load/store in MEM.
const memPortBusy = new Set<number>();
const producers = new Map<string, ProducerInfo>();
const lastReaderByReg = new Map<string, number>();
const doneCycleById = new Map<number, number>();

const MAX_EVENTS = 300;

// Bumped on every change of the pipeline state: snapshots are cached per version, so
// all the views refreshing after one change share the same one.
let stateVersion = 0;
let cachedSnapshot: { version: number; snapshot: PipelineSnapshot & { events: string[] } } | null = null;

function notifyChanged(): void {
    stateVersion += 1;
    coreEvents.emit("stats-updated");
}

function addEvent(cycle: number, line: string): void {
    eventLog.push({ cycle, seq: eventSeq++, text: line });
    if (eventLog.length > MAX_EVENTS) {
        eventLog = eventLog.slice(eventLog.length - MAX_EVENTS);
    }
}

function clampCycles(value: unknown, fallback: number): number {
    const num = Number(value);
    if (!Number.isFinite(num)) return fallback;
    return Math.min(64, Math.max(1, Math.floor(num)));
}

/* ------------------------------------------------------------------------- */
/* Register name resolution (architecture driven)                            */
/* ------------------------------------------------------------------------- */

type RegisterInfo = { canonical: string; writable: boolean };

let registerAliasCache: { arch: unknown; map: Map<string, RegisterInfo> } | null = null;

function getRegisterAliasMap(): Map<string, RegisterInfo> {
    const arch = architecture as any;
    if (registerAliasCache && registerAliasCache.arch === arch) {
        return registerAliasCache.map;
    }

    const map = new Map<string, RegisterInfo>();
    for (const file of arch?.register_files ?? []) {
        for (const reg of file?.registers ?? []) {
            const names: string[] = (Array.isArray(reg?.name) ? reg.name : [reg?.name])
                .filter((n: unknown) => n !== undefined && n !== null)
                .map((n: unknown) => String(n));
            if (names.length === 0) continue;
            const props: string[] = reg?.properties ?? [];
            if (props.includes("program_counter")) continue;

            // Prefer a non-numeric alias as canonical name (e.g. MIPS "t0" over "8").
            const canonical = names.find(n => !/^\d+$/.test(n)) ?? names[0]!;
            const info: RegisterInfo = {
                canonical,
                writable: props.includes("write") && !props.includes("ignore_write"),
            };
            for (const name of names) {
                const key = name.toLowerCase();
                if (!map.has(key)) map.set(key, info);
            }
        }
    }

    registerAliasCache = { arch, map };
    return map;
}

function resolveRegister(token: string): RegisterInfo | null {
    const map = getRegisterAliasMap();
    let name = token.trim().toLowerCase();
    if (!name) return null;

    if (name.startsWith("$")) {
        name = name.slice(1);
    } else if (/^-?\d+$/.test(name) || /^0x/.test(name)) {
        // Bare numbers are immediates unless prefixed (MIPS "$8").
        return null;
    }

    return map.get(name) ?? null;
}

/* ------------------------------------------------------------------------- */
/* Instruction classification                                                */
/* ------------------------------------------------------------------------- */

const LOAD_RE = /^(l[bhwd]u?|lwu|fl[whd]|lwc1|ldc1|l\.[sd])$/;
const STORE_RE = /^(s[bhwd]|fs[whd]|swc1|sdc1|s\.[sd])$/;
const BRANCH_RE = /^(b(eq|ne|lt|ge|gt|le)\w*|bc1[ft])$/;
const DIRECT_JUMP_RE = /^(j|jal|b|tail)$/;
const INDIRECT_JUMP_RE = /^(jr|jalr|ret)$/;

type ParsedInstruction = {
    mnemonic: string;
    kind: InstructionKind;
    indirect: boolean;
    src: string[];
    dst: string[];
};

function parseInstruction(asm: string): ParsedInstruction {
    const clean = (asm || "").trim();
    const [mnemonicRaw = "", ...rest] = clean.split(/\s+/);
    const mnemonic = mnemonicRaw.toLowerCase();

    const regs: RegisterInfo[] = [];
    for (const token of rest.join(" ").split(/[\s,()]+/)) {
        const info = resolveRegister(token);
        if (info) regs.push(info);
    }

    let kind: InstructionKind = "ALU";
    let indirect = false;
    if (LOAD_RE.test(mnemonic)) kind = "LOAD";
    else if (STORE_RE.test(mnemonic)) kind = "STORE";
    else if (BRANCH_RE.test(mnemonic)) kind = "BRANCH";
    else if (DIRECT_JUMP_RE.test(mnemonic)) kind = "JUMP";
    else if (INDIRECT_JUMP_RE.test(mnemonic)) {
        kind = "JUMP";
        indirect = true;
    }

    const src: RegisterInfo[] = [];
    const dst: RegisterInfo[] = [];
    const returnAddressReg = resolveRegister("ra") ?? resolveRegister("$ra");

    if (kind === "STORE" || kind === "BRANCH" || mnemonic === "jr") {
        src.push(...regs);
    } else if (kind === "JUMP") {
        if (indirect && regs.length === 1 && mnemonic === "jalr") {
            // MIPS-style "jalr rs": links into ra implicitly.
            src.push(regs[0]!);
            if (returnAddressReg) dst.push(returnAddressReg);
        } else if (regs.length > 0) {
            dst.push(regs[0]!);
            src.push(...regs.slice(1));
        } else if (mnemonic === "jal" && returnAddressReg) {
            dst.push(returnAddressReg);
        }
    } else if (regs.length === 1) {
        dst.push(regs[0]!);
    } else if (regs.length > 1) {
        dst.push(regs[0]!);
        src.push(...regs.slice(1));
    }

    const uniq = (list: RegisterInfo[], writesOnly: boolean): string[] => [
        ...new Set(list.filter(r => !writesOnly || r.writable).map(r => r.canonical)),
    ];

    return { mnemonic, kind, indirect, src: uniq(src, false), dst: uniq(dst, true) };
}

function exLatency(parsed: ParsedInstruction): number {
    if (parsed.kind === "ALU") {
        if (parsed.mnemonic.includes("mul")) return config.exMulCycles;
        if (parsed.mnemonic.includes("div") || parsed.mnemonic.includes("rem")) {
            return config.exDivCycles;
        }
    }
    return config.exAluCycles;
}

function memLatency(kind: InstructionKind): number {
    if (kind === "LOAD") return config.memReadCycles;
    if (kind === "STORE") return config.memWriteCycles;
    return 1;
}

/* ------------------------------------------------------------------------- */
/* Public configuration API                                                  */
/* ------------------------------------------------------------------------- */

export function getPipelineConfig(): PipelineConfig {
    return { ...config };
}

export function getDefaultPipelineConfig(): PipelineConfig {
    return { ...defaultConfig };
}

export function setPipelineConfig(partial: Partial<PipelineConfig>): void {
    const previous = config;
    const resolve = partial.branchResolveStage ?? config.branchResolveStage;
    const policy = partial.branchPredictionPolicy ?? config.branchPredictionPolicy;
    const layout = partial.layout ?? config.layout;
    const depth = (key: DepthKey) =>
        Math.min(MAX_STAGE_DEPTH, clampCycles(partial[key] ?? config[key], previous[key]));

    config = {
        enabled: Boolean(partial.enabled ?? config.enabled),
        forwardingEnabled: Boolean(partial.forwardingEnabled ?? config.forwardingEnabled),
        structuralUnifiedMemory: Boolean(
            partial.structuralUnifiedMemory ?? config.structuralUnifiedMemory,
        ),
        branchResolveStage: ["IF", "ID", "EX"].includes(resolve) ? resolve : "EX",
        branchPredictionPolicy:
            policy === "static_taken" ? "static_taken" : "static_not_taken",
        layout: layout in PIPELINE_LAYOUTS ? layout : "classic5",
        depthIF: depth("depthIF"),
        depthID: depth("depthID"),
        depthEX: depth("depthEX"),
        depthMEM: depth("depthMEM"),
        depthWB: depth("depthWB"),
        ifCycles: clampCycles(partial.ifCycles ?? config.ifCycles, previous.ifCycles),
        idCycles: clampCycles(partial.idCycles ?? config.idCycles, previous.idCycles),
        exAluCycles: clampCycles(partial.exAluCycles ?? config.exAluCycles, previous.exAluCycles),
        exMulCycles: clampCycles(partial.exMulCycles ?? config.exMulCycles, previous.exMulCycles),
        exDivCycles: clampCycles(partial.exDivCycles ?? config.exDivCycles, previous.exDivCycles),
        memReadCycles: clampCycles(partial.memReadCycles ?? config.memReadCycles, previous.memReadCycles),
        memWriteCycles: clampCycles(partial.memWriteCycles ?? config.memWriteCycles, previous.memWriteCycles),
        wbCycles: clampCycles(partial.wbCycles ?? config.wbCycles, previous.wbCycles),
    };

    const timingChanged = (Object.keys(config) as (keyof PipelineConfig)[]).some(
        key => key !== "enabled" && config[key] !== previous[key],
    );
    if (timingChanged && rows.length > 0) {
        addEvent(
            counters.totalCycles,
            "Configuration changed mid-execution: reset to re-simulate from the start.",
        );
    }

    notifyChanged();
}

export function applyPipelinePreset(presetId: PipelinePresetId): void {
    const preset = PIPELINE_PRESETS[presetId];
    if (!preset) return;
    setPipelineConfig({ ...preset.config });
}

export function isPipelineEnabled(): boolean {
    return config.enabled;
}

export function resetPipelineState(): void {
    counters = emptyCounters();
    typeTotals = {};
    rows = [];
    dependencies = [];
    nextInstructionId = 1;
    nextFlushedId = -1;
    nextFetchCycle = 1;
    eventLog = [];
    eventSeq = 0;
    revealCycleLimit = null;
    phaseSteppingActive = false;
    prevTimes = null;
    prevLat = null;
    memPortBusy.clear();
    producers.clear();
    lastReaderByReg.clear();
    doneCycleById.clear();
    registerAliasCache = null;
    notifyChanged();
}

export function getPipelineSnapshot(): PipelineSnapshot & { events: string[] } {
    if (cachedSnapshot?.version === stateVersion) {
        return cachedSnapshot.snapshot;
    }
    const snapshot = Object.freeze({
        enabled: config.enabled,
        config: getPipelineConfig(),
        counters: { ...counters },
        // Rows and dependencies are frozen when created: share them instead of copying.
        dependencies: Object.freeze(dependencies.slice()),
        stages: getPipelineStages(),
        revealCycleLimit,
        phaseSteppingActive,
        nextFetchCycle,
        typeTotals: Object.freeze(
            Object.fromEntries(Object.entries(typeTotals).map(([type, total]) => [type, { ...total }])),
        ),
        rows: Object.freeze(rows.slice()),
        events: [...eventLog]
            .sort((a, b) => a.cycle - b.cycle || a.seq - b.seq)
            .map(e => `C${e.cycle}: ${e.text}`),
    });
    cachedSnapshot = { version: stateVersion, snapshot };
    return snapshot;
}

/**
 * Just what the cycle-by-cycle controls need, without building a whole snapshot (they
 * ask after every instruction they prefetch).
 */
export function getPipelineProgress(): {
    phaseSteppingActive: boolean;
    revealCycleLimit: number | null;
    nextFetchCycle: number;
    counters: { totalCycles: number };
} {
    return {
        phaseSteppingActive,
        revealCycleLimit,
        nextFetchCycle,
        counters: { totalCycles: counters.totalCycles },
    };
}

/* ------------------------------------------------------------------------- */
/* Cycle-by-cycle reveal (Cycle Step button)                                 */
/* ------------------------------------------------------------------------- */

export function disablePhaseStepping(): void {
    phaseSteppingActive = false;
    revealCycleLimit = null;
    notifyChanged();
}

export function syncPhaseSteppingToCurrent(): void {
    if (!phaseSteppingActive) return;
    revealCycleLimit = counters.totalCycles;
    notifyChanged();
}

export function startCycleStepping(): void {
    phaseSteppingActive = true;
    if (revealCycleLimit === null) {
        // Start revealing from already simulated cycles to allow smooth Step/Cycle Step switching.
        revealCycleLimit = counters.totalCycles;
    }
    notifyChanged();
}

export function advanceCycleStepping(): number {
    if (!phaseSteppingActive) {
        startCycleStepping();
    }

    revealCycleLimit = (revealCycleLimit ?? 0) + 1;
    notifyChanged();
    return revealCycleLimit;
}

export function hasAnyTimelineTokenAtCycle(cycle: number): boolean {
    if (cycle <= 0) return false;
    return rowsAtCycle(rows, cycle).length > 0;
}

/* ------------------------------------------------------------------------- */
/* Scheduling                                                                */
/* ------------------------------------------------------------------------- */

function setTokens(row: PipelineRow, token: string, start: number, end: number): void {
    // Fills cycles [start, end) (1-based cycles).
    if (end <= start) return;
    if (row.tokens.length === 0) {
        row.start = start;
    } else if (start < row.start) {
        row.tokens.unshift(...Array<string>(row.start - start).fill(""));
        row.start = start;
    }
    for (let c = start; c < end; c += 1) {
        const idx = c - row.start;
        while (row.tokens.length < idx) row.tokens.push("");
        row.tokens[idx] = token;
    }
    counters.totalCycles = Math.max(counters.totalCycles, rowEnd(row));
}

/** Writes stage tokens (and STALL for extra cycles in a stage) up to `cutoff` (exclusive). */
function paintRow(
    row: PipelineRow,
    stages: PhysicalStage[],
    times: StageTimes,
    lat: StageLatencies,
    cutoff = Infinity,
): void {
    stages.forEach((stage, k) => {
        const enter = times.t[k]!;
        const leave = leaveOf(times, k);
        const workEnd = Math.min(enter + lat[k]!, leave);
        setTokens(row, stage.name, Math.min(enter, cutoff), Math.min(workEnd, cutoff));
        setTokens(row, "STALL", Math.min(workEnd, cutoff), Math.min(leave, cutoff));
    });
}

function rangeOverlaps(set: Set<number>, start: number, duration: number): boolean {
    for (let c = start; c < start + duration; c += 1) {
        if (set.has(c)) return true;
    }
    return false;
}

/** Schedules a wrong-path instruction that only flows until `redirect`. */
function scheduleFlushedRow(
    stages: PhysicalStage[],
    prev: StageTimes,
    fetchAt: number,
    redirect: number,
    pc: string,
): StageTimes {
    const lat = stageLatencies(stages, {
        IF: config.ifCycles,
        ID: config.idCycles,
        EX: config.exAluCycles,
        MEM: 1,
        WB: config.wbCycles,
    });
    // In order: a stage is entered once the previous instruction has left it. Wrong-path
    // fetches also read memory, so with a unified memory they wait for the port too.
    const idFirst = firstIndexOf(stages, "ID");
    const waitForPort = (k: number, start: number) => {
        let at = start;
        while (config.structuralUnifiedMemory && k < idFirst && rangeOverlaps(memPortBusy, at, lat[k]!)) {
            at += 1;
        }
        return at;
    };
    const t: number[] = [waitForPort(0, Math.max(fetchAt, leaveOf(prev, 0)))];
    for (let k = 1; k < stages.length; k += 1) {
        t.push(waitForPort(k, Math.max(t[k - 1]! + lat[k - 1]!, leaveOf(prev, k))));
    }
    const last = stages.length - 1;
    const times: StageTimes = { t, done: t[last]! + lat[last]! };

    const row: PipelineRow = {
        id: nextFlushedId--,
        asm: "(flushed)",
        pc,
        start: 0,
        tokens: [],
        flushed: true,
    };
    paintRow(row, stages, times, lat, redirect);
    setTokens(row, "FLUSH", redirect, redirect + 1);
    Object.freeze(row.tokens);
    rows.push(Object.freeze(row));
    return times;
}

function recordDependencies(
    parsed: ParsedInstruction,
    instructionId: number,
    atCycle: number,
): void {
    const inFlight = (id: number | undefined): id is number =>
        id !== undefined && (doneCycleById.get(id) ?? 0) > atCycle;

    const seen = { RAW: new Set<string>(), WAR: new Set<string>(), WAW: new Set<string>() };

    for (const src of parsed.src) {
        const producerId = producers.get(src)?.id;
        if (inFlight(producerId) && !seen.RAW.has(src)) {
            seen.RAW.add(src);
            dependencies.push(Object.freeze({ type: "RAW", fromId: producerId, toId: instructionId, register: src }));
        }
    }
    for (const dst of parsed.dst) {
        const readerId = lastReaderByReg.get(dst);
        if (inFlight(readerId) && readerId !== instructionId && !seen.WAR.has(dst)) {
            seen.WAR.add(dst);
            dependencies.push(Object.freeze({ type: "WAR", fromId: readerId, toId: instructionId, register: dst }));
        }
        const writerId = producers.get(dst)?.id;
        if (inFlight(writerId) && !seen.WAW.has(dst)) {
            seen.WAW.add(dst);
            dependencies.push(Object.freeze({ type: "WAW", fromId: writerId, toId: instructionId, register: dst }));
        }
    }

    counters.hazardRAW += seen.RAW.size;
    counters.hazardWAR += seen.WAR.size;
    counters.hazardWAW += seen.WAW.size;
}

export function recordPipelineInstruction(committed: CommittedInstruction): void {
    if (!config.enabled) {
        return;
    }

    const asm = committed.asm || "(unknown)";
    const parsed = parseInstruction(asm);
    const { kind } = parsed;
    const id = nextInstructionId;
    const isMemAccess = kind === "LOAD" || kind === "STORE";
    const isControl = kind === "BRANCH" || kind === "JUMP";
    const needsRegsForResolve = kind === "BRANCH" || (kind === "JUMP" && parsed.indirect);
    const resolvesInID = needsRegsForResolve && config.branchResolveStage === "ID";

    const stages = getPipelineStages();
    const n = stages.length;
    const lat = stageLatencies(stages, {
        IF: config.ifCycles,
        ID: config.idCycles,
        EX: exLatency(parsed),
        MEM: memLatency(kind),
        WB: config.wbCycles,
    });
    const idFirst = firstIndexOf(stages, "ID");
    const exFirst = firstIndexOf(stages, "EX");
    const exLast = lastIndexOf(stages, "EX");
    const memFirst = firstIndexOf(stages, "MEM");
    const memLast = lastIndexOf(stages, "MEM");

    // Previous instruction (possibly scheduled with another design: missing stages = 0).
    const prev: StageTimes = prevTimes ?? { t: [], done: 0 };
    const prevEnter = (k: number) => prev.t[k] ?? 0;
    const prevLeave = (k: number) => (k + 1 < prev.t.length ? prev.t[k + 1]! : prev.done);
    const prevLatency = (k: number) => prevLat?.[k] ?? 0;

    // --- IF: wait for the fetch unit and, with unified memory, for the memory port.
    // Every fetch sub-stage reads memory, so each one waits for a free port (an
    // instruction held in IF1 may reach IF2 when a load is using memory).
    // The stall is counted later, as the delay it really causes (see below).
    let structIFAt = -1;
    const waitForMemoryPort = (stage: number, start: number): number => {
        if (!config.structuralUnifiedMemory || stage >= idFirst) return start;
        let at = start;
        while (rangeOverlaps(memPortBusy, at, lat[stage]!)) {
            if (structIFAt < 0) structIFAt = at;
            at += 1;
        }
        return at;
    };
    const fetchFrom = Math.max(nextFetchCycle, prevLeave(0), 1);
    const ifStart = waitForMemoryPort(0, fetchFrom);

    // --- Following stages, in order: an instruction enters stage k when it has finished
    // stage k-1 and the previous instruction has left stage k. The first EX sub-stage
    // also waits for its source operands (RAW).
    const t: number[] = [ifStart];
    const natural: number[] = [ifStart];
    let exNatural = 0;
    let operandsReady = 0;
    let rawStall = 0;
    let rawProducer: { reg: string; from: ProducerInfo } | null = null;

    for (let k = 1; k < n; k += 1) {
        const nat = t[k - 1]! + lat[k - 1]!;
        const struct = prevLeave(k);
        let start = waitForMemoryPort(k, Math.max(nat, struct));

        if (k === idFirst) recordDependencies(parsed, id, start);

        if (k === exFirst) {
            for (const src of parsed.src) {
                const producer = producers.get(src);
                if (!producer) continue;
                let ready = config.forwardingEnabled ? producer.availForward : producer.availRegFile;
                // A branch compared in ID needs the bypassed value one cycle earlier.
                if (resolvesInID && config.forwardingEnabled) ready += 1;
                if (ready > operandsReady) {
                    operandsReady = ready;
                    rawProducer = { reg: src, from: producer };
                }
            }
            exNatural = nat;
            rawStall = Math.max(0, operandsReady - start);
            start = Math.max(start, operandsReady);
        }

        t.push(start);
        natural.push(nat);
    }

    const times: StageTimes = { t, done: t[n - 1]! + lat[n - 1]! };
    const exStart = t[exFirst]!;

    // Unified memory: the port only costs what it really delays the instruction. The
    // same instruction is scheduled again with a free port; the port stall is the
    // difference in completion not explained by its own RAW wait. Waiting while the
    // pipeline is stalled anyway (e.g. behind a RAW stall) is not a new cause and is
    // already counted on the instruction that caused it.
    let structIF = 0;
    if (structIFAt >= 0) {
        let at = fetchFrom;
        let rawWithoutPort = 0;
        for (let k = 1; k < n; k += 1) {
            at = Math.max(at + lat[k - 1]!, prevLeave(k));
            if (k === exFirst) {
                rawWithoutPort = Math.max(0, operandsReady - at);
                at = Math.max(at, operandsReady);
            }
        }
        const doneWithoutPort = at + lat[n - 1]!;
        structIF = Math.max(0, times.done - rawStall - (doneWithoutPort - rawWithoutPort));
    }

    // The bypass is really used only if the register file did not have the value yet.
    const bypassed = config.forwardingEnabled
        ? parsed.src
              .map(reg => ({ reg, from: producers.get(reg) }))
              .filter((b): b is { reg: string; from: ProducerInfo } =>
                  b.from !== undefined && b.from.availRegFile > exStart - (resolvesInID ? 1 : 0))
        : [];

    // Structural waits in EX/MEM/WB stages. Only waiting caused by the previous
    // instruction *working* in the stage is a structural hazard; extra waiting because
    // it was itself stalled is propagated, not a new cause.
    const structuralStages: [number, number, string][] = [];
    for (let k = 1; k < n; k += 1) {
        const roles = stages[k]!.roles;
        const what = roles.includes("EX")
            ? "functional unit busy"
            : roles.includes("MEM")
              ? "memory stage busy"
              : roles.includes("WB")
                ? "write-back port busy"
                : null;
        if (!what) continue;
        const wait = Math.max(0, Math.min(prevEnter(k) + prevLatency(k), prevLeave(k)) - natural[k]!);
        structuralStages.push([wait, natural[k]!, `${stages[k]!.name} (${what})`]);
    }

    const row: PipelineRow = {
        id,
        asm,
        pc: `0x${committed.pcBefore.toString(16)}`,
        start: 0,
        tokens: [],
        kind,
        type: committed.instructionType,
    };
    paintRow(row, stages, times, lat);
    if (row.type) {
        const total = (typeTotals[row.type] ??= { instructions: 0, cycles: 0 });
        total.instructions += 1;
        total.cycles += row.tokens.filter(token => token !== "").length;
    }
    Object.freeze(row.tokens);
    rows.push(Object.freeze(row));

    // --- Hazard accounting.
    if (rawStall > 0 && rawProducer) {
        counters.stallsRAW += rawStall;
        addEvent(
            exNatural,
            `RAW I${rawProducer.from.id} → I${id} on ${rawProducer.reg}: stall ${rawStall} cycle(s)` +
                (config.forwardingEnabled ? " (value not ready even with forwarding)" : " (no forwarding, wait for WB)"),
        );
    }
    for (const { reg, from } of bypassed) {
        counters.forwardingUses += 1;
        const path = !from.isLoad && exStart - (resolvesInID ? 1 : 0) <= from.availForward
            ? "EX/MEM"
            : "MEM/WB";
        const target = resolvesInID ? "ID (branch compare)" : "EX";
        addEvent(exStart, `Forwarding ${path} → ${target}: ${reg} from I${from.id} to I${id}`);
    }

    const structural: [number, number, string][] = [
        [structIF, structIFAt, "IF (memory port busy with a data access)"],
        ...structuralStages,
    ];
    for (const [cycles, at, where] of structural) {
        if (cycles <= 0) continue;
        counters.stallsStructural += cycles;
        counters.hazardStructural += 1;
        addEvent(at, `Structural hazard: I${id} waits ${cycles} cycle(s) for ${where}`);
    }

    // --- Results availability for later consumers.
    for (const dst of parsed.dst) {
        producers.set(dst, {
            id,
            // Bypassable once the last EX sub-stage (last MEM one for loads) has worked.
            availForward:
                kind === "LOAD" ? t[memLast]! + lat[memLast]! : t[exLast]! + lat[exLast]!,
            availRegFile: times.done,
            isLoad: kind === "LOAD",
        });
    }
    for (const src of parsed.src) {
        lastReaderByReg.set(src, id);
    }
    doneCycleById.set(id, times.done);

    if (isMemAccess) {
        for (let c = t[memFirst]!; c < t[memLast]! + lat[memLast]!; c += 1) memPortBusy.add(c);
    }

    // --- Control flow.
    const bytesPerWord = BigInt(WORDSIZE / BYTESIZE);
    const fallThroughPC = committed.pcBefore + bytesPerWord * BigInt(committed.nwords ?? 1);
    const sequentialFetch = ifStart + lat[0]!;
    let redirect = sequentialFetch;

    if (isControl) {
        counters.hazardControl += 1;
        const taken = committed.pcAfter !== fallThroughPC;
        // A function is done when the instruction leaves its last sub-stage.
        const roleEnd = (role: LogicalStage) => leaveOf(times, lastIndexOf(stages, role));
        const stageEnd: Record<BranchResolveStage, number> = {
            IF: roleEnd("IF"),
            ID: roleEnd("ID"),
            EX: roleEnd("EX"),
        };
        const resolveEnd = stageEnd[config.branchResolveStage];
        // Direct targets (pc + offset) are known once decoded.
        const targetKnown = config.branchResolveStage === "IF" ? stageEnd.IF : stageEnd.ID;
        const predictTaken = config.branchPredictionPolicy === "static_taken";
        let description: string;
        let fetchedWrongPath = false;

        if (kind === "BRANCH") {
            counters.branchTotal += 1;
            if (taken) counters.branchTaken += 1;
            else counters.branchNotTaken += 1;

            if (predictTaken === taken) {
                counters.branchPredictCorrect += 1;
                redirect = taken ? targetKnown : sequentialFetch;
                description = `Branch I${id} ${taken ? "taken" : "not taken"}, predicted correctly`;
            } else {
                counters.branchPredictWrong += 1;
                redirect = resolveEnd;
                // Predict-not-taken keeps fetching the fall-through path.
                fetchedWrongPath = !predictTaken;
                description =
                    `Branch I${id} ${taken ? "taken" : "not taken"}, mispredicted, resolved in ${config.branchResolveStage}`;
            }
        } else {
            counters.jumpTotal += 1;
            redirect = parsed.indirect ? resolveEnd : targetKnown;
            fetchedWrongPath = !predictTaken;
            description = `${parsed.indirect ? "Indirect jump" : "Jump"} I${id}, target known in ${
                parsed.indirect ? config.branchResolveStage : config.branchResolveStage === "IF" ? "IF" : "ID"
            }`;
        }

        redirect = Math.max(redirect, sequentialFetch);
        // Penalty = how much later the successor completes than it would without the
        // control hazard. It flows behind the branch through every stage, so cycles it
        // would have waited anyway (e.g. the branch stalled for a RAW in a later ID
        // sub-stage) are not counted again.
        const penalty = successorDone(stages, times, redirect) - successorDone(stages, times, sequentialFetch);

        if (penalty > 0) {
            counters.branchPenaltyCycles += penalty;
            counters.stallsControl += penalty;

            let flushed = 0;
            if (fetchedWrongPath) {
                // Instructions fetched sequentially after the control instruction are squashed.
                let ghostPrev: StageTimes = times;
                let fetchAt = sequentialFetch;
                let ghostPC = fallThroughPC;
                while (fetchAt < redirect && flushed < 16) {
                    const ghostTimes = scheduleFlushedRow(
                        stages,
                        ghostPrev,
                        fetchAt,
                        redirect,
                        `0x${ghostPC.toString(16)}`,
                    );
                    if (ghostTimes.t[0]! >= redirect) {
                        rows.pop();
                        nextFlushedId += 1;
                        break;
                    }
                    flushed += 1;
                    ghostPrev = ghostTimes;
                    fetchAt = leaveOf(ghostTimes, 0);
                    ghostPC += bytesPerWord;
                }
                counters.flushCount += flushed;
            }

            addEvent(
                resolveEnd,
                `${description}: ${penalty} cycle(s) penalty` +
                    (flushed > 0 ? `, ${flushed} instruction(s) flushed` : " (bubbles)"),
            );
        } else if (kind === "BRANCH") {
            addEvent(resolveEnd, `${description}: no penalty`);
        }
    }

    nextFetchCycle = Math.max(redirect, ifStart + lat[0]!);
    prevTimes = times;
    prevLat = lat;

    counters.stallsTotal =
        counters.stallsRAW + counters.stallsStructural + counters.stallsControl;
    counters.committedInstructions += 1;
    nextInstructionId += 1;

    status.clkCycles = counters.totalCycles;
    notifyChanged();
}
