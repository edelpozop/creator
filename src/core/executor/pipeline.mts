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
export type BranchPredictionPolicy = "static_not_taken" | "static_taken";

export type PipelineConfig = {
    enabled: boolean;
    forwardingEnabled: boolean;
    branchResolveStage: BranchResolveStage;
    branchPredictionPolicy: BranchPredictionPolicy;
    structuralUnifiedMemory: boolean;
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
    timeline: string[];
    /** Instruction class, used by the UI to place dependency arrows. */
    kind?: InstructionKind;
    /** Statistics category of the instruction (architecture `type`, e.g. "Memory access"). */
    type?: string;
    /** True for wrong-path instructions squashed by a branch/jump. */
    flushed?: boolean;
};

type PipelineSnapshot = {
    enabled: boolean;
    config: PipelineConfig;
    counters: PipelineCounters;
    rows: PipelineRow[];
    dependencies: PipelineDependency[];
    revealCycleLimit: number | null;
    phaseSteppingActive: boolean;
    nextFetchCycle: number;
};

type StageName = "IF" | "ID" | "EX" | "MEM" | "WB";
const STAGES: StageName[] = ["IF", "ID", "EX", "MEM", "WB"];

/** Cycle at which an instruction enters each stage, plus the cycle after WB ends. */
type StageTimes = Record<StageName, number> & { done: number };
type StageLatencies = Record<StageName, number>;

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
    | "high_memory_latency_lab";

export const PIPELINE_PRESETS: Record<
    PipelinePresetId,
    { label: string; description: string; config: Omit<PipelineConfig, "enabled"> }
> = {
    classic_5_stage: {
        label: "Classic 5-stage",
        description: "Forwarding, branches resolved in EX, all latencies 1.",
        config: {
            forwardingEnabled: true,
            branchResolveStage: "EX",
            branchPredictionPolicy: "static_not_taken",
            structuralUnifiedMemory: false,
            ifCycles: 1,
            idCycles: 1,
            exAluCycles: 1,
            exMulCycles: 1,
            exDivCycles: 1,
            memReadCycles: 1,
            memWriteCycles: 1,
            wbCycles: 1,
        },
    },
    no_forwarding: {
        label: "No forwarding",
        description: "Classic pipeline without bypass: every RAW waits for WB.",
        config: {
            forwardingEnabled: false,
            branchResolveStage: "EX",
            branchPredictionPolicy: "static_not_taken",
            structuralUnifiedMemory: false,
            ifCycles: 1,
            idCycles: 1,
            exAluCycles: 1,
            exMulCycles: 1,
            exDivCycles: 1,
            memReadCycles: 1,
            memWriteCycles: 1,
            wbCycles: 1,
        },
    },
    early_branch: {
        label: "Early branch (ID)",
        description: "Branches resolved in ID: smaller penalty, extra RAW stalls on compares.",
        config: {
            forwardingEnabled: true,
            branchResolveStage: "ID",
            branchPredictionPolicy: "static_not_taken",
            structuralUnifiedMemory: false,
            ifCycles: 1,
            idCycles: 1,
            exAluCycles: 1,
            exMulCycles: 1,
            exDivCycles: 1,
            memReadCycles: 1,
            memWriteCycles: 1,
            wbCycles: 1,
        },
    },
    multicycle_units: {
        label: "Multi-cycle MUL/DIV",
        description: "Non-pipelined multiplier (4) and divider (10): structural stalls in EX.",
        config: {
            forwardingEnabled: true,
            branchResolveStage: "EX",
            branchPredictionPolicy: "static_not_taken",
            structuralUnifiedMemory: false,
            ifCycles: 1,
            idCycles: 1,
            exAluCycles: 1,
            exMulCycles: 4,
            exDivCycles: 10,
            memReadCycles: 1,
            memWriteCycles: 1,
            wbCycles: 1,
        },
    },
    high_memory_latency_lab: {
        label: "Slow unified memory",
        description: "Single memory port shared by IF and MEM, 3-cycle data accesses.",
        config: {
            forwardingEnabled: true,
            branchResolveStage: "EX",
            branchPredictionPolicy: "static_not_taken",
            structuralUnifiedMemory: true,
            ifCycles: 1,
            idCycles: 1,
            exAluCycles: 1,
            exMulCycles: 2,
            exDivCycles: 4,
            memReadCycles: 3,
            memWriteCycles: 3,
            wbCycles: 1,
        },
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

    config = {
        enabled: Boolean(partial.enabled ?? config.enabled),
        forwardingEnabled: Boolean(partial.forwardingEnabled ?? config.forwardingEnabled),
        structuralUnifiedMemory: Boolean(
            partial.structuralUnifiedMemory ?? config.structuralUnifiedMemory,
        ),
        branchResolveStage: ["IF", "ID", "EX"].includes(resolve) ? resolve : "EX",
        branchPredictionPolicy:
            policy === "static_taken" ? "static_taken" : "static_not_taken",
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

    coreEvents.emit("stats-updated");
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
    coreEvents.emit("stats-updated");
}

export function getPipelineSnapshot(): PipelineSnapshot & { events: string[] } {
    return {
        enabled: config.enabled,
        config: getPipelineConfig(),
        counters: { ...counters },
        dependencies: dependencies.map(dep => ({ ...dep })),
        revealCycleLimit,
        phaseSteppingActive,
        nextFetchCycle,
        rows: rows.map(row => ({
            id: row.id,
            asm: row.asm,
            pc: row.pc,
            timeline: [...row.timeline],
            kind: row.kind,
            type: row.type,
            flushed: row.flushed ?? false,
        })),
        events: [...eventLog]
            .sort((a, b) => a.cycle - b.cycle || a.seq - b.seq)
            .map(e => `C${e.cycle}: ${e.text}`),
    };
}

/* ------------------------------------------------------------------------- */
/* Cycle-by-cycle reveal (Cycle Step button)                                 */
/* ------------------------------------------------------------------------- */

export function disablePhaseStepping(): void {
    phaseSteppingActive = false;
    revealCycleLimit = null;
    coreEvents.emit("stats-updated");
}

export function syncPhaseSteppingToCurrent(): void {
    if (!phaseSteppingActive) return;
    revealCycleLimit = counters.totalCycles;
    coreEvents.emit("stats-updated");
}

export function startCycleStepping(): void {
    phaseSteppingActive = true;
    if (revealCycleLimit === null) {
        // Start revealing from already simulated cycles to allow smooth Step/Cycle Step switching.
        revealCycleLimit = counters.totalCycles;
    }
    coreEvents.emit("stats-updated");
}

export function advanceCycleStepping(): number {
    if (!phaseSteppingActive) {
        startCycleStepping();
    }

    revealCycleLimit = (revealCycleLimit ?? 0) + 1;
    coreEvents.emit("stats-updated");
    return revealCycleLimit;
}

export function hasAnyTimelineTokenAtCycle(cycle: number): boolean {
    if (cycle <= 0) return false;
    return rows.some(row => (row.timeline[cycle - 1] || "") !== "");
}

/* ------------------------------------------------------------------------- */
/* Scheduling                                                                */
/* ------------------------------------------------------------------------- */

function setTokens(row: PipelineRow, token: string, start: number, end: number): void {
    // Fills cycles [start, end) (1-based cycles).
    for (let c = start; c < end; c += 1) {
        while (row.timeline.length < c) row.timeline.push("");
        row.timeline[c - 1] = token;
    }
    if (row.timeline.length > counters.totalCycles) {
        counters.totalCycles = row.timeline.length;
    }
}

/** Writes stage tokens (and STALL for extra cycles in a stage) up to `cutoff` (exclusive). */
function paintRow(row: PipelineRow, times: StageTimes, lat: StageLatencies, cutoff = Infinity): void {
    STAGES.forEach((stage, idx) => {
        const enter = times[stage];
        const leave = idx < STAGES.length - 1 ? times[STAGES[idx + 1]!] : times.done;
        const workEnd = Math.min(enter + lat[stage], leave);
        setTokens(row, stage, Math.min(enter, cutoff), Math.min(workEnd, cutoff));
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
function scheduleFlushedRow(prev: StageTimes, fetchAt: number, redirect: number, pc: string): StageTimes {
    const lat: StageLatencies = {
        IF: config.ifCycles,
        ID: config.idCycles,
        EX: config.exAluCycles,
        MEM: 1,
        WB: config.wbCycles,
    };
    const ifStart = Math.max(fetchAt, prev.ID);
    const idStart = Math.max(ifStart + lat.IF, prev.EX);
    const exStart = Math.max(idStart + lat.ID, prev.MEM);
    const memStart = Math.max(exStart + lat.EX, prev.WB);
    const wbStart = Math.max(memStart + lat.MEM, prev.done);
    const times: StageTimes = {
        IF: ifStart,
        ID: idStart,
        EX: exStart,
        MEM: memStart,
        WB: wbStart,
        done: wbStart + lat.WB,
    };

    const row: PipelineRow = {
        id: nextFlushedId--,
        asm: "(flushed)",
        pc,
        timeline: [],
        flushed: true,
    };
    paintRow(row, times, lat, redirect);
    setTokens(row, "FLUSH", redirect, redirect + 1);
    rows.push(row);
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
            dependencies.push({ type: "RAW", fromId: producerId, toId: instructionId, register: src });
        }
    }
    for (const dst of parsed.dst) {
        const readerId = lastReaderByReg.get(dst);
        if (inFlight(readerId) && readerId !== instructionId && !seen.WAR.has(dst)) {
            seen.WAR.add(dst);
            dependencies.push({ type: "WAR", fromId: readerId, toId: instructionId, register: dst });
        }
        const writerId = producers.get(dst)?.id;
        if (inFlight(writerId) && !seen.WAW.has(dst)) {
            seen.WAW.add(dst);
            dependencies.push({ type: "WAW", fromId: writerId, toId: instructionId, register: dst });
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

    const lat: StageLatencies = {
        IF: config.ifCycles,
        ID: config.idCycles,
        EX: exLatency(parsed),
        MEM: memLatency(kind),
        WB: config.wbCycles,
    };

    const prev: StageTimes = prevTimes ?? { IF: 0, ID: 0, EX: 0, MEM: 0, WB: 0, done: 0 };
    const pLat: StageLatencies = prevLat ?? { IF: 0, ID: 0, EX: 0, MEM: 0, WB: 0 };

    // --- IF: wait for the fetch unit and, with unified memory, for the memory port.
    let ifStart = Math.max(nextFetchCycle, prev.ID, 1);
    let structIF = 0;
    if (config.structuralUnifiedMemory) {
        while (rangeOverlaps(memPortBusy, ifStart, lat.IF)) {
            ifStart += 1;
            structIF += 1;
        }
    }

    // --- ID: wait until the previous instruction has moved on to EX.
    const idStart = Math.max(ifStart + lat.IF, prev.EX);

    recordDependencies(parsed, id, idStart);

    // --- EX: operands (RAW) and EX unit availability (structural).
    const exNatural = idStart + lat.ID;
    const exStruct = prev.MEM;
    let operandsReady = 0;
    let rawProducer: { reg: string; from: ProducerInfo } | null = null;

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

    const exStart = Math.max(exNatural, exStruct, operandsReady);

    // The bypass is really used only if the register file did not have the value yet.
    const bypassed = config.forwardingEnabled
        ? parsed.src
              .map(reg => ({ reg, from: producers.get(reg) }))
              .filter((b): b is { reg: string; from: ProducerInfo } =>
                  b.from !== undefined && b.from.availRegFile > exStart - (resolvesInID ? 1 : 0))
        : [];
    // Only waiting caused by the previous instruction *working* in EX is a structural
    // hazard; extra waiting because it was itself stalled is propagated, not a new cause.
    const structEX = Math.max(0, Math.min(prev.EX + pLat.EX, exStruct) - exNatural);
    const rawStall = Math.max(0, operandsReady - Math.max(exNatural, exStruct));

    // --- MEM / WB: wait for the previous instruction to free the stage.
    const memNatural = exStart + lat.EX;
    const memStart = Math.max(memNatural, prev.WB);
    const structMEM = Math.max(0, Math.min(prev.MEM + pLat.MEM, prev.WB) - memNatural);

    const wbNatural = memStart + lat.MEM;
    const wbStart = Math.max(wbNatural, prev.done);
    const structWB = Math.max(0, prev.done - wbNatural);

    const times: StageTimes = {
        IF: ifStart,
        ID: idStart,
        EX: exStart,
        MEM: memStart,
        WB: wbStart,
        done: wbStart + lat.WB,
    };

    const row: PipelineRow = {
        id,
        asm,
        pc: `0x${committed.pcBefore.toString(16)}`,
        timeline: [],
        kind,
        type: committed.instructionType,
    };
    paintRow(row, times, lat);
    rows.push(row);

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
        [structIF, ifStart - structIF, "IF (memory port busy with a data access)"],
        [structEX, exNatural, "EX (functional unit busy)"],
        [structMEM, memNatural, "MEM (memory stage busy)"],
        [structWB, wbNatural, "WB (write-back port busy)"],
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
            availForward: kind === "LOAD" ? memStart + lat.MEM : exStart + lat.EX,
            availRegFile: times.done,
            isLoad: kind === "LOAD",
        });
    }
    for (const src of parsed.src) {
        lastReaderByReg.set(src, id);
    }
    doneCycleById.set(id, times.done);

    if (isMemAccess) {
        for (let c = memStart; c < memStart + lat.MEM; c += 1) memPortBusy.add(c);
    }

    // --- Control flow.
    const bytesPerWord = BigInt(WORDSIZE / BYTESIZE);
    const fallThroughPC = committed.pcBefore + bytesPerWord * BigInt(committed.nwords ?? 1);
    const sequentialFetch = ifStart + lat.IF;
    let redirect = sequentialFetch;

    if (isControl) {
        counters.hazardControl += 1;
        const taken = committed.pcAfter !== fallThroughPC;
        const stageEnd: Record<BranchResolveStage, number> = {
            IF: idStart,
            ID: exStart,
            EX: memStart,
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
        // Penalty = how much later the successor reaches ID than it would without the
        // control hazard (cycles the branch already lost to RAW stalls are not re-counted).
        const successorID = (fetch: number) => Math.max(fetch + config.ifCycles, exStart);
        const penalty = successorID(redirect) - successorID(sequentialFetch);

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
                        ghostPrev,
                        fetchAt,
                        redirect,
                        `0x${ghostPC.toString(16)}`,
                    );
                    if (ghostTimes.IF >= redirect) {
                        rows.pop();
                        nextFlushedId += 1;
                        break;
                    }
                    flushed += 1;
                    ghostPrev = ghostTimes;
                    fetchAt = ghostTimes.ID;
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

    nextFetchCycle = Math.max(redirect, ifStart + lat.IF);
    prevTimes = times;
    prevLat = lat;

    counters.stallsTotal =
        counters.stallsRAW + counters.stallsStructural + counters.stallsControl;
    counters.committedInstructions += 1;
    nextInstructionId += 1;

    status.clkCycles = counters.totalCycles;
    coreEvents.emit("stats-updated");
}
