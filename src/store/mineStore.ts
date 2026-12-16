import { create } from 'zustand';
import type {
  Action,
  ActionKind,
  AssetId,
  Assumptions,
  Comment,
  EngineeringDecision,
  Incident,
  PumpMode,
  Scenario,
  ScenarioId,
  SensorId,
  TelemetryPoint,
  UserRole,
  WorldState,
} from '../domain/types';
import type { MineDefinition } from '../domain/mine';
import { MINE } from '../data/mine';
import { buildLibrary, createBaseline } from '../data/scenarios';
import { MINE_GRAPH } from '../simulation';
import { createBaselineScenario, emptyOverrides } from '../simulation/scenarios';
import { DEFAULT_ASSUMPTIONS } from '../simulation/assumptions';
import {
  createWorld,
  deriveState,
  mergeAssumptions,
  recomputeWorld,
  stepWorld,
  type DerivedState,
  type EngineContext,
} from '../simulation/engine';
import { detectIncidents, transitionIncident } from '../simulation/incidents';
import { cloneOverrides, mergeEngineering } from '../simulation/scenarios';
import { hasCapability, ROLE_BY_ID, roleName } from '../domain/roles';
import type { Capability } from '../domain/types';
import { DependencyGraph } from '../simulation/graph';
import { loadPilotDataset, buildMineFromPilotConfig, type PilotDataset } from '../integration/pilot';
import { GatewayHttpAdapter } from '../integration/connections';

function appendHistory(record: any) {
  try {
    const key = 'mineos.history';
    const arr = JSON.parse(localStorage.getItem(key) || '[]');
    arr.push(record);
    const capped = arr.slice(-1000);
    localStorage.setItem(key, JSON.stringify(capped));
  } catch {}
}

export interface AlertRule {
  id: string;
  name: string;
  enabled: boolean;
  targetKind: 'sensor' | 'sump';
  targetId: string;
  metric: 'value' | 'levelM' | 'fillRatio' | 'freshness';
  operator: '>' | '>=' | '<' | '<=' | '==' | '!=';
  threshold: number | string;
  severity: 'info' | 'warning' | 'critical';
}
export interface AlertEvent {
  id: string;
  ruleId: string;
  name: string;
  severity: 'info' | 'warning' | 'critical';
  message: string;
  atMs: number;
  atSimSec: number;
  targetId: string;
  value: number | string | null;
  acknowledged: boolean;
}

export type OperatingMode = 'test' | 'operational';
/** Device-control access posture. 'read-only': device actions apply to the
 * simulation only and never reach a gateway. 'read-control': device actions
 * dispatch to the configured gateway first and mirror into the simulation
 * only on acknowledgement; fail-closed on any block or failure. */
export type ControlAccess = 'read-only' | 'read-control';
export interface ControlIntent {
  id: string;
  atMs: number;
  actor: string;
  role: string;
  mode: OperatingMode;
  access?: ControlAccess;
  target: string;
  action: string;
  payload?: any;
  status: 'blocked-test-mode' | 'blocked-not-operational' | 'blocked-no-gateway' | 'blocked-insufficient-role' | 'queued' | 'dispatched' | 'failed' | 'simulated-only';
  detail?: string;
}

let gatewayPoller: ReturnType<typeof setTimeout> | null = null;
let gatewayAdapter: GatewayHttpAdapter | null = null;

const DEMO_DATA_KEY = 'mineos.demoDataEnabled';
function readDemoDataEnabled(): boolean {
  if (typeof window === 'undefined') return true;
  try {
    const raw = localStorage.getItem(DEMO_DATA_KEY);
    if (raw === null) return true;
    return raw === 'true';
  } catch {
    return true;
  }
}
function persistDemoDataEnabled(enabled: boolean) {
  try { localStorage.setItem(DEMO_DATA_KEY, String(enabled)); } catch {}
}

const CONTROL_ACCESS_KEY = 'mineos.controlAccess';
function readControlAccess(): ControlAccess {
  if (typeof window === 'undefined') return 'read-only';
  try {
    const raw = localStorage.getItem(CONTROL_ACCESS_KEY);
    return raw === 'read-control' ? 'read-control' : 'read-only';
  } catch { return 'read-only'; }
}
function persistControlAccess(access: ControlAccess) {
  try { localStorage.setItem(CONTROL_ACCESS_KEY, access); } catch {}
}

function makeEmptyMine(): MineDefinition {
  return {
    id: 'mine-empty',
    name: 'No mine data',
    location: '',
    description: 'No demo or pilot data loaded. Enable demo data or load a pilot bundle/live connection.',
    geometryDisclaimer: 'No data loaded.',
    levels: [],
    zones: [],
    sumps: [],
    pumps: [],
    feeders: [],
    sensors: [],
    assets: [],
    dependencies: [],
    plant: { id: 'empty-plant', name: 'No plant', designRateTph: 0, criticalSharePct: 100, levelId: '', twinPosition: { x: 0, y: 0 }, description: '' },
    orebodyOutline: [],
    surfaceFacilities: [],
  };
}

function buildSyntheticCore() {
  const baseline = createBaseline(DEMO_EPOCH_MS);
  const library = buildLibrary(baseline, MINE, DEMO_EPOCH_MS);
  const scenarios = [baseline, ...library];
  const runs: Record<ScenarioId, ScenarioRun> = {};
  for (const scenario of scenarios) {
    runs[scenario.id] = makeRun(contextFor({ baseAssumptions: DEFAULT_ASSUMPTIONS, mine: MINE, graph: MINE_GRAPH }, scenario), scenario, MINE);
  }
  return {
    mine: MINE,
    graph: MINE_GRAPH,
    baseAssumptions: { ...DEFAULT_ASSUMPTIONS },
    demoEpochMs: DEMO_EPOCH_MS,
    scenarios,
    activeScenarioId: baseline.id,
    runs,
    pilot: {
      mode: 'synthetic' as const,
      dataset: null as PilotDataset | null,
      replayAtMs: null as number | null,
      replayEndMs: null as number | null,
      lastError: null as string | null,
      gatewayFailures: 0,
      gatewayUrl: null as string | null,
      liveObservations: null as Record<string, { sensorId: string; epochMs: number; value: number; quality: number; unit: string }> | null,
    },
  };
}

function buildEmptyCore(nowMs = Date.now()) {
  const mine = makeEmptyMine();
  const graph = new DependencyGraph(mine.dependencies, mine.assets.map((a) => a.id));
  const baseline: Scenario = {
    ...createBaselineScenario(nowMs),
    name: 'Baseline (no data)',
    description: 'No demo or pilot data loaded.',
    overrides: emptyOverrides(),
    tags: ['baseline', 'empty'],
  };
  const scenarios = [baseline];
  const runs: Record<ScenarioId, ScenarioRun> = {};
  const ctx: EngineContext = { mine, graph, assumptions: mergeAssumptions(DEFAULT_ASSUMPTIONS, baseline.overrides.assumptions) };
  runs[baseline.id] = makeRun(ctx, baseline, mine);
  return {
    mine,
    graph,
    baseAssumptions: { ...DEFAULT_ASSUMPTIONS },
    demoEpochMs: nowMs,
    scenarios,
    activeScenarioId: baseline.id,
    runs,
    pilot: {
      mode: 'empty' as const,
      dataset: null as PilotDataset | null,
      replayAtMs: null as number | null,
      replayEndMs: null as number | null,
      lastError: null as string | null,
      gatewayFailures: 0,
      gatewayUrl: null as string | null,
      liveObservations: null as Record<string, { sensorId: string; epochMs: number; value: number; quality: number; unit: string }> | null,
    },
  };
}

/** Simulated seconds advanced per real second at 1Ã— speed. */
export const SIM_SECONDS_PER_REAL_SECOND = 300;
/** Replay frame interval in simulated seconds. */
const FRAME_INTERVAL_SEC = 300;
const MAX_FRAMES = 420;
const MAX_TELEMETRY_POINTS = 360;
let advanceSequence = 0;

export interface ReplayFrame {
  simSec: number;
  atMs: number;
  world: WorldState;
  incidents: Incident[];
}

export interface ScenarioRun {
  scenarioId: ScenarioId;
  world: WorldState;
  incidents: Incident[];
  actions: Action[];
  telemetry: Record<SensorId, TelemetryPoint[]>;
  frames: ReplayFrame[];
  accumulatorSec: number;
  lastFrameSimSec: number;
  stepsTaken: number;
}

export type ToastKind = 'info' | 'success' | 'warning' | 'error';

export interface Toast {
  id: string;
  kind: ToastKind;
  title: string;
  message: string;
  atMs: number;
}

export interface ActionResult {
  ok: boolean;
  message: string;
}

export interface AssetSelection {
  assetId: AssetId | null;
  incidentId: string | null;
  sumpId: string | null;
}

export interface WorkspaceFilters {
  systems: string[];
  statuses: string[];
  levelIds: string[];
  search: string;
}

export interface MineState {
  applyEngineeringOverrides: (patch: Partial<Scenario['overrides']>) => ActionResult;
  mine: MineDefinition;
  graph: DependencyGraph;
  baseAssumptions: Assumptions;
  demoEpochMs: number;
  /** When false, synthetic/demo mine & scenario library are removed (clean/empty state). Persisted. */
  demoDataEnabled: boolean;

  scenarios: Scenario[];
  activeScenarioId: ScenarioId;
  runs: Record<ScenarioId, ScenarioRun>;

  // ---- pilot / real-data MVP (pluggable data source)
  pilot: {
    mode: 'synthetic' | 'pilot-replay' | 'live-gateway' | 'empty';
    dataset: import('../integration/pilot').PilotDataset | null;
    replayAtMs: number | null;
    replayEndMs: number | null;
    lastError: string | null;
    gatewayFailures: number;
    gatewayUrl: string | null;
    liveObservations: Record<string, { sensorId: string; epochMs: number; value: number; quality: number; unit: string }> | null;
  };
  loadPilotBundle: (files: { config: File; telemetry: File }) => Promise<ActionResult>;
  probeGateway: (gatewayUrl: string) => Promise<{ ok: boolean; message: string; details?: any }>;
  connectGateway: (input: { gatewayUrl: string; config?: import('../integration/pilot').PilotSiteConfig | null }) => Promise<ActionResult>;
  disconnectGateway: () => ActionResult;
  unloadPilot: () => ActionResult;
  setPilotReplayTime: (epochMs: number | null) => void;
  setDemoDataEnabled: (enabled: boolean) => ActionResult;

  role: UserRole;
  actorName: string;
  running: boolean;
  advanceTask: { id: number; scenarioId: ScenarioId; completed: number; total: number } | null;
  speed: number;

  replayActive: boolean;
  replayIndex: number;

  selection: AssetSelection;
  filters: WorkspaceFilters;
  toasts: Toast[];

  comments: Comment[];
  decisions: EngineeringDecision[];
  activity: Array<{
    id: string;
    atMs: number;
    atSimSec: number;
    actor: string;
    role: string;
    kind: 'action' | 'comment' | 'decision' | 'incident' | 'scenario' | 'role';
    summary: string;
    refs: string[];
  }>;

  alertRules: AlertRule[];
  alertEvents: AlertEvent[];
  upsertAlertRule: (rule: AlertRule) => void;
  removeAlertRule: (id: string) => void;
  acknowledgeAlert: (id: string) => void;
  clearAlerts: () => void;

  operatingMode: OperatingMode;
  controlAccess: ControlAccess;
  controlIntents: ControlIntent[];
  setOperatingMode: (mode: OperatingMode) => ActionResult;
  setControlAccess: (access: ControlAccess) => ActionResult;
  dispatchControlIntent: (intent: { target: string; action: string; payload?: any; gatewayUrl?: string; controlPath?: string }) => Promise<ActionResult>;
  /** Single gate for every device action. See CONTROL-MODES.md. */
  controlDevice: (request: {
    target: string;
    action: string;
    payload?: Record<string, unknown>;
    capability?: Capability;
    apply: () => ActionResult;
    gatewayUrl?: string;
    controlPath?: string;
  }) => Promise<ActionResult>;
  controlPumpMode: (pumpId: string, mode: PumpMode) => Promise<ActionResult>;
  controlFeederStatus: (feederId: string, status: 'energised' | 'degraded' | 'failed' | 'isolated' | 'maintenance') => Promise<ActionResult>;
  controlSourceDevice: (target: string, action: string, patch: Parameters<MineState['applyEngineeringOverrides']>[0]) => Promise<ActionResult>;

  // ---- derived access helpers
  getRun: () => ScenarioRun;
  getScenario: (id?: ScenarioId) => Scenario;
  getDerived: () => DerivedState;
  getAssumptions: () => Assumptions;
  isReplaying: () => boolean;
  getDisplayWorld: () => WorldState;
  can: (capability: Capability) => boolean;

  // ---- simulation control
  tick: (deltaMs: number) => void;
  stepOnce: () => void;
  runFor: (simSeconds: number) => void;
  runForAsync: (simSeconds: number) => Promise<ActionResult>;
  cancelAdvance: () => void;
  setRunning: (running: boolean) => void;
  setSpeed: (speed: number) => void;
  resetActiveScenario: () => void;

  // ---- scenario management
  switchScenario: (id: ScenarioId) => void;
  createScenarioBranch: (input: {
    name: string;
    description: string;
    hypothesis: string;
    overrides?: Partial<Scenario['overrides']>;
    seed?: number;
  }) => ScenarioId;
  updateScenarioMeta: (id: ScenarioId, patch: Partial<Pick<Scenario, 'name' | 'description' | 'hypothesis'>>) => void;

  // ---- interventions
  setFeederStatus: (feederId: string, status: 'energised' | 'degraded' | 'failed' | 'isolated' | 'maintenance') => ActionResult;
  setPumpMode: (pumpId: string, mode: PumpMode) => ActionResult;
  setPumpHealth: (pumpId: string, health: number) => ActionResult;
  setSumpInflowMultiplier: (sumpId: string, multiplier: number) => ActionResult;
  setSensorStale: (sensorId: string, stale: boolean) => ActionResult;
  setAssumption: (key: keyof Assumptions, value: number) => ActionResult;
  restoreAllDeviations: () => ActionResult;

  // ---- incidents & collaboration
  incidentAction: (
    incidentId: string,
    action: ActionKind,
    payload?: { note?: string; assignee?: string },
  ) => ActionResult;
  recordDecision: (decision: Omit<EngineeringDecision, 'id' | 'atMs' | 'atSimSec' | 'author' | 'role' | 'scenarioId' | 'status'> & { status?: EngineeringDecision['status'] }) => ActionResult;
  addComment: (input: { body: string; incidentId?: string | null; decisionId?: string | null }) => ActionResult;
  dismissToast: (id: string) => void;

  // ---- ui
  setRole: (role: UserRole) => void;
  selectAsset: (selection: Partial<AssetSelection>) => void;
  clearSelection: () => void;
  setFilters: (patch: Partial<WorkspaceFilters>) => void;
  setReplayIndex: (index: number | null) => void;
}

// ---------------------------------------------------------------------------
// Personas â€” demonstration identities, not authenticated users.
const PERSONAS: Record<UserRole, string> = {
  'control-room-operator': 'D. Mensah',
  'electrical-engineer': 'R. Okafor',
  'mechanical-engineer': 'L. Ferreira',
  'dewatering-engineer': 'A. Novak',
  'mine-manager': 'S. du Toit',
  'safety-officer': 'K. Ibrahim',
  'executive-viewer': 'J. Whitfield',
};

const DEMO_EPOCH_MS = Date.UTC(2026, 9, 22, 6, 0, 0);

function deepClone<T>(value: T): T {
  return structuredClone(value);
}

function initialTelemetry(mine: MineDefinition): Record<SensorId, TelemetryPoint[]> {
  const result: Record<SensorId, TelemetryPoint[]> = {};
  for (const sensor of mine.sensors) result[sensor.id] = [];
  return result;
}

function makeRun(ctx: EngineContext, scenario: Scenario, mine: MineDefinition): ScenarioRun {
  const world = createWorld(ctx, scenario, DEMO_EPOCH_MS);
  const initialFrame: ReplayFrame = {
    simSec: 0,
    atMs: DEMO_EPOCH_MS,
    world: { ...world, history: [] },
    incidents: [],
  };
  return {
    scenarioId: scenario.id,
    world,
    incidents: [],
    actions: [],
    telemetry: initialTelemetry(mine),
    frames: [initialFrame],
    accumulatorSec: 0,
    lastFrameSimSec: 0,
    stepsTaken: 0,
  };
}

function contextFor(state: Pick<MineState, 'baseAssumptions' | 'mine' | 'graph'>, scenario: Scenario): EngineContext {
  const assumptions = mergeAssumptions(state.baseAssumptions, scenario.overrides.assumptions);
  return { mine: state.mine, graph: state.graph, assumptions };
}

function uid(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function toast(state: MineState, kind: ToastKind, title: string, message: string): Toast[] {
  const run = state.runs[state.activeScenarioId] ?? state.runs[state.scenarios[0]?.id ?? ''] ?? Object.values(state.runs)[0];
  const atMs = run ? run.world.clock.epochMs + run.world.clock.elapsedSec * 1000 : Date.now();
  return [
    ...state.toasts,
    { id: uid('toast'), kind, title, message, atMs },
  ].slice(-4);
}

function logActivity(
  state: MineState,
  kind: MineState['activity'][number]['kind'],
  summary: string,
  refs: string[] = [],
): MineState['activity'] {
  const run = state.runs[state.activeScenarioId] ?? state.runs[state.scenarios[0]?.id ?? ''] ?? Object.values(state.runs)[0];
  if (!run) return state.activity;
  return [
    ...state.activity,
    {
      id: uid('act'),
      atMs: run.world.clock.epochMs + run.world.clock.elapsedSec * 1000,
      atSimSec: run.world.clock.elapsedSec,
      actor: state.actorName,
      role: roleName(state.role),
      kind,
      summary,
      refs,
    },
  ].slice(-300);
}

/** Typed site assumptions from a pilot config: only known numeric Assumption keys survive. */
function siteAssumptionsFromConfig(config: { assumptions?: Record<string, number> } | null | undefined): Partial<Assumptions> {
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(config?.assumptions ?? {})) {
    if (key in DEFAULT_ASSUMPTIONS && Number.isFinite(value)) out[key] = value;
  }
  return out as Partial<Assumptions>;
}

function pilotObservations(state: MineState, epochMs: number): Record<string, any> | undefined {
  const ds = state.pilot.dataset;
  if (state.pilot.mode === 'live-gateway' && state.pilot.liveObservations) return state.pilot.liveObservations;
  if (state.pilot.mode !== 'pilot-replay' || !ds) return undefined;
  // Build latest sample per sensor at/before epochMs (MVP linear scan acceptable for sample datasets)
  const out: Record<string, any> = {};
  const latest: Record<string, (typeof ds.samples)[number]> = {};
  for (const s of ds.samples) {
    if (s.epochMs <= epochMs) latest[s.sensorId] = s; else break;
  }
  for (const [id, s] of Object.entries(latest)) {
    const mapping = ds.config.sensors.find(m => m.sensorId === id || m.sourceTag === s.sourceTag);
    out[id] = { sensorId: id, epochMs: s.epochMs, value: s.value, quality: s.quality, unit: s.unit ?? mapping?.unit ?? 'm' };
  }
  return out;
}

function evaluateAlertRules(state: MineState, world: WorldState, _nowMs: number): { alertEvents: AlertEvent[]; toasts: Toast[] } {
  const rules = (state.alertRules ?? []).filter(r => r.enabled);
  if (rules.length === 0) return { alertEvents: state.alertEvents ?? [], toasts: state.toasts };
  const events = [...(state.alertEvents ?? [])];
  const toasts = [...state.toasts];
  const simSec = world.clock.elapsedSec;
  const currentEpoch = world.clock.epochMs + simSec * 1000;
  const recentKey = new Set(events.filter(e => currentEpoch - e.atMs < 60000).map(e => `${e.ruleId}|${e.targetId}`));
  for (const rule of rules) {
    let value: number | string | null = null;
    let ok = false;
    if (rule.targetKind === 'sensor') {
      const s = world.sensors[rule.targetId as SensorId];
      if (!s) continue;
      if (rule.metric === 'freshness') value = s.freshness;
      else if (rule.metric === 'value') value = s.lastValue;
      else value = s.lastValue;
    } else {
      const sump = world.sumps[rule.targetId];
      if (!sump) continue;
      if (rule.metric === 'levelM') value = sump.levelM;
      else if (rule.metric === 'fillRatio') value = sump.fillRatio;
      else value = sump.fillRatio;
    }
    if (value === null || value === undefined) continue;
    const thr = rule.threshold as any;
    const cmp = (a: any, b: any) => {
      switch (rule.operator) {
        case '>': return Number(a) > Number(b);
        case '>=': return Number(a) >= Number(b);
        case '<': return Number(a) < Number(b);
        case '<=': return Number(a) <= Number(b);
        case '==': return String(a) === String(b);
        case '!=': return String(a) !== String(b);
        default: return false;
      }
    };
    ok = cmp(value, thr);
    if (ok) {
      const key = `${rule.id}|${rule.targetId}`;
      if (recentKey.has(key)) continue;
      const ev: AlertEvent = {
        id: uid('alrt'),
        ruleId: rule.id,
        name: rule.name,
        severity: rule.severity,
        message: `${rule.name}: ${rule.targetId} ${rule.metric}=${value} ${rule.operator} ${rule.threshold}`,
        atMs: currentEpoch,
        atSimSec: simSec,
        targetId: rule.targetId,
        value,
        acknowledged: false,
      };
      events.unshift(ev);
      recentKey.add(key);
      if (rule.severity !== 'info') {
        toasts.push({ id: uid('toast'), kind: rule.severity === 'critical' ? 'error' : 'warning', title: `Alert Â· ${rule.severity}`, message: ev.message, atMs: currentEpoch });
      }
    }
  }
  return { alertEvents: events.slice(0, 500), toasts: toasts.slice(-4) };
}

/**
 * Advance the active scenario by a number of integration steps.
 * This is the only place where the canonical state moves forward.
 */
function advance(state: MineState, steps: number): Partial<MineState> {
  if (steps <= 0) return {};
  const scenario = state.scenarios.find((s) => s.id === state.activeScenarioId) ?? state.scenarios[0];
  if (!scenario) return {};
  const ctx = contextFor(state, scenario);
  const run = state.runs[state.activeScenarioId] ?? state.runs[scenario.id] ?? Object.values(state.runs)[0];
  if (!run) return {};

  let world = run.world;
  const telemetry: Record<SensorId, TelemetryPoint[]> = { ...run.telemetry };
  const frames = [...run.frames];
  let lastFrameSimSec = run.lastFrameSimSec;
  let stepsTaken = run.stepsTaken;

  const dt = world.clock.stepSec;

  for (let i = 0; i < steps; i += 1) {
    const targetMs = world.clock.epochMs + (world.clock.elapsedSec + dt) * 1000;
    if (state.pilot.mode === 'pilot-replay' && state.pilot.replayEndMs && targetMs > state.pilot.replayEndMs + dt * 1000) break;
    const observations = pilotObservations(state, targetMs);
    const worldIn = observations ? { ...world, observations } : world;
    const result = stepWorld(ctx, scenario, worldIn, dt);
    world = result.world;
    stepsTaken += 1;
    if (world.clock.elapsedSec - lastFrameSimSec >= FRAME_INTERVAL_SEC) {
      frames.push({ simSec: world.clock.elapsedSec, atMs: world.clock.epochMs + world.clock.elapsedSec * 1000,
        world: { ...world, history: [] }, incidents: run.incidents });
      lastFrameSimSec = world.clock.elapsedSec;
    }

    for (const sensor of state.mine.sensors) {
      const sensorState = world.sensors[sensor.id];
      if (!sensorState || sensorState.freshness !== 'live') continue;
      const value = sensorState.lastValue;
      if (value === null) continue;
      const series = [...(telemetry[sensor.id] ?? [])];
      series.push({
        epochMs: world.clock.epochMs + world.clock.elapsedSec * 1000,
        simSec: world.clock.elapsedSec,
        value,
      });
      telemetry[sensor.id] = series.slice(-MAX_TELEMETRY_POINTS);
    }
  }

  // Incident detection once per advance batch.
  const derived = deriveState(ctx, scenario, world);
  const detection = detectIncidents({
    ctx,
    scenario,
    world,
    derived,
    existing: run.incidents,
    actor: state.actorName,
    role: roleName(state.role),
  });

  let toasts = state.toasts;
  let incidents = detection.incidents;
  let activity = state.activity;
  const nowMs = world.clock.epochMs + world.clock.elapsedSec * 1000;

  if (detection.newIncidents.length > 0) {
    toasts = [...toasts];
    for (const incident of detection.newIncidents) {
      toasts.push({
        id: uid('toast'),
        kind: incident.severity === 'critical' ? 'error' : incident.severity === 'high' ? 'warning' : 'info',
        title: `${incident.reference} Â· ${incident.severity}`,
        message: incident.title,
        atMs: nowMs,
      });
      activity = [
        ...activity,
        {
          id: uid('act'),
          atMs: nowMs,
          atSimSec: world.clock.elapsedSec,
          actor: 'Simulation engine',
          role: 'system',
          kind: 'incident' as const,
          summary: `Raised ${incident.reference}: ${incident.title}`,
          refs: [incident.id],
        },
      ];
    }
    toasts = toasts.slice(-4);
  }

  const alertsEval = evaluateAlertRules(state, world, nowMs);
  toasts = alertsEval.toasts;
  const alertEvents = alertsEval.alertEvents;

  const shouldFrame =
    world.clock.elapsedSec - lastFrameSimSec >= FRAME_INTERVAL_SEC ||
    detection.newIncidents.length > 0 ||
    frames.length === 0;

  if (shouldFrame) {
    frames.push({
      simSec: world.clock.elapsedSec,
      atMs: nowMs,
      world: { ...deepClone(world), history: [] },
      incidents: incidents.filter((incident) => !incident.closedAtMs),
    });
    lastFrameSimSec = world.clock.elapsedSec;
  }

  const nextRun: ScenarioRun = {
    ...run,
    world,
    incidents,
    telemetry,
    frames: frames.length > MAX_FRAMES ? frames.slice(frames.length - MAX_FRAMES) : frames,
    lastFrameSimSec,
    stepsTaken,
  };

  return {
    runs: { ...state.runs, [state.activeScenarioId]: nextRun },
    toasts,
    activity,
    alertEvents,
  };
}

// ---------------------------------------------------------------------------
export const useMineStore = create<MineState>((set, get) => {
  const demoDataEnabled = readDemoDataEnabled();
  const core = demoDataEnabled ? buildSyntheticCore() : buildEmptyCore();
  const seedAtMs = core.demoEpochMs;

  const initialState = {
    ...core,
    demoDataEnabled,
    role: 'dewatering-engineer' as UserRole,
    actorName: PERSONAS['dewatering-engineer'],
    running: false,
    advanceTask: null as MineState['advanceTask'],
    speed: 1,
    replayActive: false,
    replayIndex: 0,
    selection: { assetId: null, incidentId: null, sumpId: null },
    filters: { systems: [], statuses: [], levelIds: [], search: '' },
    alertRules: (typeof window !== 'undefined' ? (() => { try { return JSON.parse(localStorage.getItem('mineos.alertRules') || '[]') as AlertRule[]; } catch { return [] as AlertRule[]; } })() : [] as AlertRule[]),
    alertEvents: [] as AlertEvent[],
    operatingMode: (typeof window !== 'undefined' ? ((localStorage.getItem('mineos.operatingMode') as OperatingMode) || 'test') : 'test') as OperatingMode,
    controlAccess: readControlAccess(),
    controlIntents: [] as ControlIntent[],
    toasts: [],
    comments: demoDataEnabled ? [
      {
        id: 'cmt-seed-1',
        scenarioId: core.activeScenarioId,
        incidentId: null,
        author: 'A. Novak',
        role: 'Dewatering Engineer',
        atMs: seedAtMs,
        body: 'Baseline reference uses synthetic stage-storage geometry and calculated pump/system operating points. Review actual flow and motor constraints; these are not field-validated operating duties.',
        decisionId: null,
      },
    ] : [],
    decisions: [],
    activity: [
      {
        id: 'act-seed-1',
        atMs: seedAtMs,
        atSimSec: 0,
        actor: 'Simulation engine',
        role: 'system',
        kind: 'scenario' as const,
        summary: demoDataEnabled ? 'Baseline scenario initialised from the synthetic mine model.' : 'No demo data loaded. Enable demo data or connect a pilot/live source.',
        refs: [core.activeScenarioId],
      },
    ],
  };

  return {
    ...initialState,

    getRun: () => get().runs[get().activeScenarioId] ?? get().runs[get().scenarios[0]?.id ?? ''] ?? Object.values(get().runs)[0]!,
    getScenario: (id) => get().scenarios.find((s) => s.id === (id ?? get().activeScenarioId)) ?? get().scenarios.find((s) => s.isBaseline) ?? get().scenarios[0]!,
    getAssumptions: () => {
      const state = get();
      return mergeAssumptions(state.baseAssumptions, state.getScenario().overrides.assumptions);
    },
    getDerived: () => {
      const state = get();
      const scenario = state.getScenario();
      return deriveState(contextFor(state, scenario), scenario, state.getRun().world);
    },
    isReplaying: () => get().replayActive,
    getDisplayWorld: () => {
      const state = get();
      const run = state.getRun();
      if (!state.replayActive) return run.world;
      const frame = run.frames[state.replayIndex];
      return frame ? frame.world : run.world;
    },
    can: (capability) => hasCapability(get().role, capability) && (!get().replayActive || capability.startsWith('view.') || capability === 'settings.role' || capability === 'report.export'),

    // ------------------------------------------------------------- pilot MVP
    loadPilotBundle: async (files) => {
      try {
        const dataset = await loadPilotDataset(files.config, files.telemetry);
        const baseMine = MINE;
        const mine = buildMineFromPilotConfig(dataset.config, baseMine);
        const graph = new DependencyGraph(mine.dependencies, mine.assets.map(a => a.id));
        const startMs = dataset.samples[0]?.epochMs ?? DEMO_EPOCH_MS;
        const endMs = dataset.samples[dataset.samples.length - 1]?.epochMs ?? startMs;
        const baseline = { ...createBaseline(startMs), name: `Pilot: ${dataset.config.site.name}`, description: dataset.config.site.description || 'Pilot replay scenario', isBaseline: false };
        const scenarios = [baseline, ...buildLibrary(baseline, mine, startMs)];
        const baseAssumptions = mergeAssumptions(DEFAULT_ASSUMPTIONS, siteAssumptionsFromConfig(dataset.config));
        const runs: Record<ScenarioId, ScenarioRun> = {};
        for (const scenario of scenarios) {
          runs[scenario.id] = makeRun({ mine, graph, assumptions: mergeAssumptions(baseAssumptions, scenario.overrides.assumptions) }, scenario, mine);
          // align epoch to dataset start
          runs[scenario.id].world = { ...runs[scenario.id].world, clock: { ...runs[scenario.id].world.clock, epochMs: startMs, elapsedSec: 0 } };
          runs[scenario.id].frames = [{ simSec: 0, atMs: startMs, world: { ...runs[scenario.id].world, history: [] }, incidents: [] }];
        }
        set({
          mine, graph, baseAssumptions, demoEpochMs: startMs, scenarios, activeScenarioId: baseline.id, runs,
          running: false, replayActive: false, replayIndex: 0,
          selection: { assetId: null, incidentId: null, sumpId: null },
          pilot: { mode: 'pilot-replay' as const, dataset, replayAtMs: startMs, replayEndMs: endMs, lastError: null, gatewayFailures: 0, gatewayUrl: null, liveObservations: null },
          activity: [...get().activity, { id: uid('act'), atMs: Date.now(), atSimSec: 0, actor: get().actorName, role: roleName(get().role), kind: 'scenario' as const, summary: `Loaded pilot dataset: ${dataset.config.site.name} (${dataset.samples.length} samples)`, refs: [baseline.id] }].slice(-300),
          toasts: [...get().toasts, { id: uid('toast'), kind: 'success' as const, title: 'Pilot dataset loaded', message: `${dataset.config.site.name}: ${dataset.samples.length} samples, ${dataset.config.sensors.length} mapped sensors.`, atMs: Date.now() }].slice(-4),
        });
        return { ok: true, message: 'Pilot dataset loaded.' };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        set(s => ({ pilot: { ...s.pilot, lastError: msg }, toasts: [...s.toasts, { id: uid('toast'), kind: 'error' as const, title: 'Pilot load failed', message: msg, atMs: Date.now() }].slice(-4) }));
        return { ok: false, message: msg };
      }
    },
    unloadPilot: () => {
      if (gatewayPoller) { clearTimeout(gatewayPoller); gatewayPoller = null; }
      gatewayAdapter = null;
      const demoEnabled = get().demoDataEnabled;
      const core = demoEnabled ? buildSyntheticCore() : buildEmptyCore();
      set({
        ...core,
        running: false,
        replayActive: false,
        replayIndex: 0,
        advanceTask: null,
        selection: { assetId: null, incidentId: null, sumpId: null },
        toasts: [...get().toasts, { id: uid('toast'), kind: 'info' as const, title: demoEnabled ? 'Synthetic demo restored' : 'Demo data removed', message: demoEnabled ? 'Returned to synthetic demo data.' : 'Synthetic/demo data cleared. Enable demo data or load a pilot/live source.', atMs: Date.now() }].slice(-4),
        activity: [...get().activity, { id: uid('act'), atMs: Date.now(), atSimSec: 0, actor: get().actorName, role: roleName(get().role), kind: 'scenario' as const, summary: demoEnabled ? 'Returned to synthetic demo data.' : 'Cleared synthetic/demo data (empty state).', refs: [core.activeScenarioId] }].slice(-300),
      });
      return { ok: true, message: demoEnabled ? 'Returned to synthetic demo.' : 'Synthetic/demo data cleared.' };
    },
    setPilotReplayTime: (epochMs) => set(s => ({ pilot: { ...s.pilot, replayAtMs: epochMs } })),

    setDemoDataEnabled: (enabled) => {
      if (get().demoDataEnabled === enabled) return { ok: true, message: enabled ? 'Demo data already enabled.' : 'Demo data already disabled.' };
      persistDemoDataEnabled(enabled);
      const state = get();
      // If in live gateway or pilot replay with loaded dataset, keep current data but update flag and future behavior.
      const inPilotData = state.pilot.mode === 'pilot-replay' || state.pilot.mode === 'live-gateway';
      if (inPilotData) {
        set({ demoDataEnabled: enabled });
        return { ok: true, message: enabled ? 'Demo data enabled (will restore on reset/disconnect when applicable).' : 'Demo data disabled (pilot/live data unchanged).' };
      }
      const core = enabled ? buildSyntheticCore() : buildEmptyCore();
      set({
        ...core,
        demoDataEnabled: enabled,
        running: false,
        replayActive: false,
        replayIndex: 0,
        advanceTask: null,
        selection: { assetId: null, incidentId: null, sumpId: null },
        toasts: [...state.toasts, { id: uid('toast'), kind: 'info' as const, title: enabled ? 'Demo data enabled' : 'Demo data removed', message: enabled ? 'Synthetic demo mine and scenarios restored.' : 'Synthetic/demo data cleared. Load a pilot bundle or connect a live gateway for real data.', atMs: Date.now() }].slice(-4),
        activity: [...state.activity, { id: uid('act'), atMs: Date.now(), atSimSec: 0, actor: state.actorName, role: roleName(state.role), kind: 'scenario' as const, summary: enabled ? 'Enabled synthetic demo data.' : 'Disabled synthetic/demo data (empty state).', refs: [core.activeScenarioId] }].slice(-300),
      });
      return { ok: true, message: enabled ? 'Synthetic demo data restored.' : 'Synthetic/demo data removed.' };
    },

    probeGateway: async (gatewayUrl) => {
      try {
        const url = GatewayHttpAdapter.normalizeUrl(gatewayUrl);
        const adapter = new GatewayHttpAdapter({ gatewayUrl: url, mappings: get().pilot.dataset?.config.sensors ?? [] });
        const result = await adapter.probe();
        return { ok: result.ok, message: result.ok ? `Gateway reachable (${result.latencyMs}ms). ${result.sampleCount ?? 0} samples, ${(result.sensors?.length ?? 0)} sensors detected.` : (result.error || 'Probe failed'), details: result };
      } catch (e) { const msg = e instanceof Error ? e.message : String(e); return { ok: false, message: msg }; }
    },

    connectGateway: async ({ gatewayUrl, config }) => {
      try {
        const url = GatewayHttpAdapter.normalizeUrl(gatewayUrl);
        if (gatewayPoller) { clearTimeout(gatewayPoller); gatewayPoller = null; }
        const mappings = config?.sensors ?? get().pilot.dataset?.config.sensors ?? [];
        gatewayAdapter = new GatewayHttpAdapter({ gatewayUrl: url, mappings, autoMap: mappings.length === 0 });
        // Probe first for fast, clear feedback; auto-map from catalog if available
        const probe = await gatewayAdapter.probe();
        if (!probe.ok && !probe.sampleCount) throw new Error(probe.error || 'Unable to connect to gateway');
        let mine = get().mine, graph = get().graph;
        if (config) { mine = buildMineFromPilotConfig(config, MINE); graph = new DependencyGraph(mine.dependencies, mine.assets.map(a => a.id)); }
        const ids = mine.sensors.map(s => s.id);
        const apply = (samples: any[]) => {
          const obs: Record<string, any> = {};
          for (const s of samples) obs[s.sensorId] = s;
          const state = get();
          const scenario = state.getScenario();
          const run = state.getRun();
          const world = { ...run.world, observations: obs };
          const derived = deriveState(contextFor({ ...state, mine, graph } as any, scenario), scenario, world);
          const nextWorld = { ...world, sensors: derived.sensorStates, assets: derived.assetStates, pumps: derived.pumpStates, feeders: derived.feederStates, zones: derived.zoneStates, sumps: derived.sumpStates };
          const nowMs = Date.now();
          const alertsEval = evaluateAlertRules({ ...state, mine, graph } as MineState, nextWorld, nowMs);
          appendHistory({ atMs: nowMs, simSec: nextWorld.clock.elapsedSec, mode: 'live-gateway', gatewayUrl: url, sampleCount: samples.length, sensorIds: samples.slice(0,20).map(s=>s.sensorId), values: samples.slice(0,20).map(s=>({id:s.sensorId,v:s.value,u:s.unit,q:s.quality})) });
          set({ mine, graph, runs: { ...state.runs, [state.activeScenarioId]: { ...run, world: nextWorld } }, pilot: { ...state.pilot, mode: 'live-gateway', gatewayUrl: url, lastError: null, liveObservations: obs }, alertEvents: alertsEval.alertEvents, toasts: alertsEval.toasts });
        };
        // initial fetch
        try { apply(await gatewayAdapter.getSamples(ids.length ? ids : [])); } catch (e) { /* will retry with backoff */ }
        // Poll with exponential backoff on failure (5s -> 60s cap); the
        // failure count is surfaced in pilot state for the Integrations page.
        let pollFailures = 0;
        const schedulePoll = (delayMs: number) => {
          gatewayPoller = setTimeout(async () => {
            if (!gatewayAdapter) return;
            try {
              apply(await gatewayAdapter.getSamples(get().mine.sensors.map(s => s.id)));
              if (pollFailures > 0) { pollFailures = 0; set(s => ({ pilot: { ...s.pilot, lastError: null, gatewayFailures: 0 } })); }
              schedulePoll(5000);
            } catch (e) {
              pollFailures++;
              const msg = e instanceof Error ? e.message : String(e);
              set(s => ({ pilot: { ...s.pilot, lastError: msg, gatewayFailures: pollFailures } }));
              schedulePoll(Math.min(60000, 5000 * 2 ** pollFailures));
            }
          }, delayMs);
        };
        schedulePoll(5000);
        set(s => ({ pilot: { ...s.pilot, mode: 'live-gateway' as const, gatewayUrl: url, lastError: null, liveObservations: s.pilot.liveObservations }, ...(config ? { selection: { assetId: null, incidentId: null, sumpId: null }, baseAssumptions: mergeAssumptions(DEFAULT_ASSUMPTIONS, siteAssumptionsFromConfig(config)) } : {}) }));
        return { ok: true, message: `Connected to gateway ${url}${probe.sensors?.length ? ` Â· ${probe.sensors.length} sensors detected` : ''}` };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        set(s => ({ pilot: { ...s.pilot, lastError: msg } }));
        return { ok: false, message: msg };
      }
    },
    disconnectGateway: () => {
      if (gatewayPoller) { clearTimeout(gatewayPoller); gatewayPoller = null; }
      gatewayAdapter = null;
      const state = get();
      if (state.pilot.dataset) {
        set(s => ({ pilot: { ...s.pilot, mode: 'pilot-replay', gatewayUrl: null, liveObservations: null, lastError: null, gatewayFailures: 0 } }));
        return { ok: true, message: 'Gateway disconnected. Returned to pilot replay.' };
      }
      if (state.demoDataEnabled) {
        set(s => ({ pilot: { ...s.pilot, mode: 'synthetic', gatewayUrl: null, liveObservations: null, lastError: null, gatewayFailures: 0 } }));
        return { ok: true, message: 'Gateway disconnected.' };
      }
      // Demo disabled and no dataset: go to empty (no fake data)
      const core = buildEmptyCore();
      set({ ...core, running: false, replayActive: false, replayIndex: 0, advanceTask: null, selection: { assetId: null, incidentId: null, sumpId: null } });
      return { ok: true, message: 'Gateway disconnected. No demo data enabled.' };
    },

    // ---------------------------------------------------------- simulation
    tick: (deltaMs) => {
      const state = get();
      if (!state.running || state.replayActive || state.advanceTask) return;
      const run = state.getRun();
      const simSec = (deltaMs / 1000) * SIM_SECONDS_PER_REAL_SECOND * state.speed;
      const total = run.accumulatorSec + simSec;
      const dt = run.world.clock.stepSec;
      const steps = Math.min(Math.floor(total / dt), 60);
      if (steps <= 0) {
        set({
          runs: {
            ...state.runs,
            [state.activeScenarioId]: { ...run, accumulatorSec: total },
          },
        });
        return;
      }
      set(advance(state, steps));
      set((s) => ({
        runs: {
          ...s.runs,
          [s.activeScenarioId]: {
            ...s.runs[s.activeScenarioId],
            accumulatorSec: total - steps * dt,
          },
        },
      }));
    },

    stepOnce: () => {
      const state = get();
      if (state.replayActive || state.advanceTask) return;
      set(advance(state, 1));
      set({ replayActive: false });
    },

    runFor: (simSeconds) => {
      const state = get();
      if (state.replayActive) return;
      const dt = state.getRun().world.clock.stepSec;
      const steps = Math.max(1, Math.round(simSeconds / dt));
      set(advance(state, steps));
    },

    runForAsync: async (simSeconds) => {
      const state = get();
      if (state.replayActive || state.advanceTask) return { ok: false, message: 'Leave replay or finish/cancel the current time advance first.' };
      if (!Number.isFinite(simSeconds) || simSeconds <= 0 || simSeconds > 48 * 3600) return { ok: false, message: 'Time advance must be within (0, 48 hours].' };
      const id = ++advanceSequence; const scenarioId = state.activeScenarioId;
      const total = Math.max(1, Math.round(simSeconds / state.getRun().world.clock.stepSec));
      let expectedWorld = state.getRun().world;
      set({ running: false, advanceTask: { id, scenarioId, completed: 0, total } });
      try {
        // Fixed batches preserve deterministic event/incident checkpoints while
        // yielding between batches so navigation and cancel clicks are processed.
        for (let completed = 0; completed < total;) {
          await new Promise<void>(resolve => setTimeout(resolve, 16));
          const current = get();
          if (current.advanceTask?.id !== id || current.activeScenarioId !== scenarioId || current.replayActive || current.getRun().world !== expectedWorld)
            return { ok: false, message: 'Time advance stopped; completed steps are retained.' };
          const count = Math.min(4, total - completed);
          const updated = advance(current, count); completed += count;
          set({ ...updated, advanceTask: { id, scenarioId, completed, total } });
          expectedWorld = get().getRun().world;
        }
        return { ok: true, message: 'Requested simulation interval completed.' };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        set(s => ({ toasts: toast(s, 'error', 'Time advance stopped', message) }));
        return { ok: false, message };
      } finally { if (get().advanceTask?.id === id) set({ advanceTask: null }); }
    },
    cancelAdvance: () => set({ advanceTask: null, running: false }),

    setRunning: (running) => { if (!get().advanceTask) set({ running }); },

    setSpeed: (speed) => set({ speed }),

    resetActiveScenario: () => {
      const state = get();
      const scenario = state.getScenario();
      const run = makeRun(contextFor(state, scenario), scenario, state.mine);
      set({
        runs: { ...state.runs, [state.activeScenarioId]: run },
        replayActive: false,
        replayIndex: 0,
        running: false,
        activity: logActivity(state, 'scenario', `Reset scenario "${scenario.name}" to its initial modelled state.`, [scenario.id]),
      });
    },

    // ------------------------------------------------------------- scenarios
    switchScenario: (id) => {
      const state = get();
      if (!state.scenarios.some((s) => s.id === id)) return;
      set({
        activeScenarioId: id,
        replayActive: false,
        replayIndex: 0,
        running: false,
        selection: { assetId: null, incidentId: null, sumpId: null },
      });
    },

    createScenarioBranch: (input) => {
      const state = get();
      if (!state.can('scenario.clone')) {
        set({ toasts: toast(state, 'error', 'Not permitted', `${roleName(state.role)} cannot create scenarios in this demonstration.`) });
        return state.activeScenarioId;
      }
      const parent = state.getScenario();
      const nowMs = Date.now();
      const scenario: Scenario = {
        id: `scn-${nowMs.toString(36)}`,
        name: input.name,
        description: input.description,
        parentId: parent.id,
        isBaseline: false,
        createdAtMs: nowMs,
        createdBy: state.actorName,
        overrides: cloneOverrides(parent.overrides),
        seed: input.seed ?? parent.seed,
        hypothesis: input.hypothesis,
        tags: ['branch'],
      };
      if (input.overrides) {
        scenario.overrides = {
          engineering: mergeEngineering(scenario.overrides.engineering, input.overrides.engineering),
          assetOverrides: { ...scenario.overrides.assetOverrides, ...input.overrides.assetOverrides },
          pumpOverrides: { ...scenario.overrides.pumpOverrides, ...input.overrides.pumpOverrides },
          feederOverrides: { ...scenario.overrides.feederOverrides, ...input.overrides.feederOverrides },
          sumpOverrides: { ...scenario.overrides.sumpOverrides, ...input.overrides.sumpOverrides },
          sensorOverrides: { ...scenario.overrides.sensorOverrides, ...input.overrides.sensorOverrides },
          assumptions: { ...scenario.overrides.assumptions, ...input.overrides.assumptions },
        };
      }
      const run = makeRun(contextFor(state, scenario), scenario, state.mine);
      const branchContext = contextFor(state, scenario);
      run.world = recomputeWorld(branchContext, scenario, deepClone(state.getRun().world));
      run.world.scenarioId = scenario.id;
      run.telemetry = deepClone(state.getRun().telemetry);
      const detection = detectIncidents({ ctx: branchContext, scenario, world: run.world,
        derived: deriveState(branchContext, scenario, run.world), existing: [], actor: state.actorName, role: roleName(state.role) });
      run.incidents = detection.incidents;
      run.world.history = [...run.world.history, { id: `branch-input-${scenario.seed}-${run.world.step}`,
        atSimSec: run.world.clock.elapsedSec, atMs: run.world.clock.epochMs + run.world.clock.elapsedSec * 1000,
        type: 'scenario-event', summary: 'Scenario branched with engineering inputs', detail: JSON.stringify(scenario.overrides), evidence: [] }];
      run.frames = [{ world: deepClone(run.world), simSec: run.world.clock.elapsedSec,
        atMs: run.world.clock.epochMs + run.world.clock.elapsedSec * 1000, incidents: run.incidents }];
      run.lastFrameSimSec = run.world.clock.elapsedSec;
      set({
        scenarios: [...state.scenarios, scenario],
        runs: { ...state.runs, [scenario.id]: run },
        activeScenarioId: scenario.id,
        replayActive: false,
        replayIndex: 0,
        running: false,
        activity: logActivity(state, 'scenario', `Branched "${parent.name}" into "${scenario.name}".`, [parent.id, scenario.id]),
        toasts: toast(state, 'success', 'Scenario branched', `${scenario.name} created from ${parent.name}. The parent scenario is unchanged.`),
      });
      return scenario.id;
    },

    updateScenarioMeta: (id, patch) => {
      const state = get();
      set({
        scenarios: state.scenarios.map((scenario) =>
          scenario.id === id ? { ...scenario, ...patch } : scenario,
        ),
      });
    },

    // ---------------------------------------------------------- interventions
    applyEngineeringOverrides: (patch) => {
      const state = get();
      if (!state.can('scenario.edit-assumptions') || state.getScenario().isBaseline || state.replayActive)
        return { ok: false, message: 'Branch an editable scenario and leave replay before applying engineering changes.' };
      // Permission checks for specific override types: Mine Manager can edit assumptions but
      // cannot fail feeders or start pumps through this path.
      for (const [fid, st] of Object.entries(patch.feederOverrides ?? {})) {
        if (st.status === 'failed' || st.status === 'degraded') {
          if (!state.can('asset.fail')) {
            const message = `${roleName(state.role)} cannot fail feeder ${fid}.`;
            set({ toasts: toast(state, 'error', 'Action refused', message) });
            return { ok: false, message };
          }
        } else if (st.status === 'energised') {
          if (!state.can('asset.restore')) {
            const message = `${roleName(state.role)} cannot restore feeder ${fid}.`;
            set({ toasts: toast(state, 'error', 'Action refused', message) });
            return { ok: false, message };
          }
        }
      }
      for (const [pid, po] of Object.entries(patch.pumpOverrides ?? {})) {
        if (po.mode === 'running' && !state.can('pump.start')) {
          const message = `${roleName(state.role)} cannot start pump ${pid}.`;
          set({ toasts: toast(state, 'error', 'Action refused', message) });
          return { ok: false, message };
        }
        if (po.mode === 'standby' && !state.can('pump.toggle-standby')) {
          const message = `${roleName(state.role)} cannot set standby on pump ${pid}.`;
          set({ toasts: toast(state, 'error', 'Action refused', message) });
          return { ok: false, message };
        }
        if (po.mode === 'stopped' && !state.can('pump.stop')) {
          const message = `${roleName(state.role)} cannot stop pump ${pid}.`;
          set({ toasts: toast(state, 'error', 'Action refused', message) });
          return { ok: false, message };
        }
      }
      const scenario = state.getScenario();
      const overrides = cloneOverrides(scenario.overrides);
      const engineering = patch.engineering;
      overrides.engineering = mergeEngineering(overrides.engineering, engineering);
      for (const [id, values] of Object.entries(patch.pumpOverrides ?? {})) overrides.pumpOverrides[id] = { ...overrides.pumpOverrides[id], ...values };
      for (const [id, values] of Object.entries(patch.sumpOverrides ?? {})) overrides.sumpOverrides[id] = { ...overrides.sumpOverrides[id], ...values };
      overrides.feederOverrides = { ...overrides.feederOverrides, ...patch.feederOverrides };
      overrides.assumptions = { ...overrides.assumptions, ...patch.assumptions };
      const updated = { ...scenario, overrides };
      const ctx = contextFor(state, updated);
      const run = state.getRun();
      try {
        const world = recomputeWorld(ctx, updated, run.world);
        const atSimSec = world.clock.elapsedSec;
        world.history = [...world.history, { id: `engineering-${world.step}-${run.actions.length}-${world.history.length}`,
          atSimSec, atMs: world.clock.epochMs + atSimSec * 1000, type: 'scenario-event' as const,
          summary: 'Engineering intervention applied', detail: JSON.stringify(patch), evidence: [] }];
        const detection = detectIncidents({ ctx, scenario: updated, world, derived: deriveState(ctx, updated, world),
          existing: run.incidents, actor: state.actorName, role: roleName(state.role) });
        set({ scenarios: state.scenarios.map(s => s.id === updated.id ? updated : s),
          runs: { ...state.runs, [updated.id]: { ...run, world, incidents: detection.incidents } },
          activity: logActivity(state, 'action', 'Engineering parameters changed; shared kernel recomputed.'),
          toasts: toast(state, 'success', 'Model recalculated', 'Hydraulics, power, storage and production share these inputs.') });
        return { ok: true, message: 'Applied to the shared scenario.' };
      } catch (error) { return { ok: false, message: String(error) }; }
    },
    setFeederStatus: (feederId, status) => {
      const state = get();
      const requiredCapability: Capability = status === 'energised' ? 'asset.restore' : 'asset.fail';
      if (!state.can(requiredCapability)) {
        const message = `${roleName(state.role)} is not permitted to change feeder state in this demonstration.`;
        set({ toasts: toast(state, 'error', 'Action refused', message) });
        return { ok: false, message };
      }
      const scenario = state.getScenario();
      if (scenario.isBaseline) {
        const message = 'The baseline scenario is immutable. Branch the scenario before introducing a deviation.';
        set({ toasts: toast(state, 'warning', 'Baseline protected', message) });
        return { ok: false, message };
      }
      const feeder = state.mine.feeders.find((f) => f.id === feederId);
      const updated: Scenario = {
        ...scenario,
        overrides: {
          ...scenario.overrides,
          feederOverrides: {
            ...scenario.overrides.feederOverrides,
            [feederId]: { status },
          },
        },
      };
      const ctx = contextFor(state, updated);
      const run = state.getRun();
      const world = recomputeWorld(ctx, updated, run.world);
      world.history = [...world.history, { id: `feeder-${feederId}-${world.step}-${world.history.length}`, type: 'asset-status-changed',
        atSimSec: world.clock.elapsedSec, atMs: world.clock.epochMs + world.clock.elapsedSec * 1000,
        summary: `${feederId} changed to ${status}`, detail: world.feeders[feederId]?.statusReason ?? 'Unknown feeder.', assetId: feederId, evidence: [] }];
      const detection = detectIncidents({ ctx, scenario: updated, world, derived: deriveState(ctx, updated, world), existing: run.incidents,
        actor: state.actorName, role: roleName(state.role) });
      set({
        scenarios: state.scenarios.map((s) => (s.id === updated.id ? updated : s)),
        runs: { ...state.runs, [updated.id]: { ...run, world, incidents: detection.incidents } },
        activity: logActivity(state, 'action', `${feeder?.name ?? feederId} set to ${status}.`, [feederId]),
        toasts: toast(
          state,
          status === 'failed' ? 'error' : 'success',
          `${feeder?.name ?? feederId}: ${status}`,
          'Modelled state recalculated â€” pumps, sumps, production exposure and incidents all update from the same state.',
        ),
      });
      return { ok: true, message: `${feeder?.name ?? feederId} set to ${status}.` };
    },

    setPumpMode: (pumpId, mode) => {
      const state = get();
      const capability: Capability =
        mode === 'running' ? 'pump.start' : mode === 'standby' ? 'pump.toggle-standby' : 'pump.stop';
      if (!state.can(capability)) {
        const message = `${roleName(state.role)} is not permitted to change pump duty in this demonstration.`;
        set({ toasts: toast(state, 'error', 'Action refused', message) });
        return { ok: false, message };
      }
      const scenario = state.getScenario();
      if (scenario.isBaseline) {
        const message = 'The baseline scenario is immutable. Branch the scenario before changing duty.';
        set({ toasts: toast(state, 'warning', 'Baseline protected', message) });
        return { ok: false, message };
      }
      const pump = state.mine.pumps.find((p) => p.id === pumpId);
      const previousMode = scenario.overrides.pumpOverrides[pumpId]?.mode ?? pump?.mode ?? 'stopped';
      if (previousMode === mode) return { ok: true, message: 'No change.' };
      const updated: Scenario = {
        ...scenario,
        overrides: {
          ...scenario.overrides,
          pumpOverrides: {
            ...scenario.overrides.pumpOverrides,
            [pumpId]: { ...scenario.overrides.pumpOverrides[pumpId], mode },
          },
        },
      };
      const ctx = contextFor(state, updated);
      const run = state.getRun();
      const world = recomputeWorld(ctx, updated, run.world);
      set({
        scenarios: state.scenarios.map((s) => (s.id === updated.id ? updated : s)),
        runs: { ...state.runs, [updated.id]: { ...run, world } },
        activity: logActivity(state, 'action', `${pump?.name ?? pumpId} duty changed to ${mode}.`, [pumpId]),
        toasts: toast(state, 'success', `${pump?.name ?? pumpId}: ${mode}`, 'Pumping capability and the water forecast have been recalculated.'),
      });
      return { ok: true, message: `${pump?.name ?? pumpId} set to ${mode}.` };
    },

    setPumpHealth: (pumpId, health) => {
      const state = get();
      if (!state.can('asset.fail')) {
        const message = `${roleName(state.role)} cannot change modelled equipment condition.`;
        set({ toasts: toast(state, 'error', 'Action refused', message) });
        return { ok: false, message };
      }
      const scenario = state.getScenario();
      if (scenario.isBaseline) {
        const message = 'The baseline scenario is immutable. Branch the scenario first.';
        set({ toasts: toast(state, 'warning', 'Baseline protected', message) });
        return { ok: false, message };
      }
      const updated: Scenario = {
        ...scenario,
        overrides: {
          ...scenario.overrides,
          pumpOverrides: {
            ...scenario.overrides.pumpOverrides,
            [pumpId]: { ...scenario.overrides.pumpOverrides[pumpId], health: Math.max(0, Math.min(1, health)) },
          },
        },
      };
      const ctx = contextFor(state, updated);
      const run = state.getRun();
      const world = recomputeWorld(ctx, updated, run.world);
      set({
        scenarios: state.scenarios.map((s) => (s.id === updated.id ? updated : s)),
        runs: { ...state.runs, [updated.id]: { ...run, world } },
        activity: logActivity(state, 'action', `Pump ${pumpId} health set to ${(health * 100).toFixed(0)}%.`, [pumpId]),
        toasts: toast(state, 'info', 'Condition updated', `Modelled health for ${pumpId} is now ${(health * 100).toFixed(0)}%.`),
      });
      return { ok: true, message: 'Pump health updated.' };
    },

    setSumpInflowMultiplier: (sumpId, multiplier) => {
      const state = get();
      if (!state.can('scenario.edit-assumptions')) {
        const message = `${roleName(state.role)} cannot edit the water balance assumptions.`;
        set({ toasts: toast(state, 'error', 'Action refused', message) });
        return { ok: false, message };
      }
      const scenario = state.getScenario();
      if (scenario.isBaseline) {
        const message = 'The baseline scenario is immutable. Branch the scenario first.';
        set({ toasts: toast(state, 'warning', 'Baseline protected', message) });
        return { ok: false, message };
      }
      const updated: Scenario = {
        ...scenario,
        overrides: {
          ...scenario.overrides,
          sumpOverrides: {
            ...scenario.overrides.sumpOverrides,
            [sumpId]: { ...scenario.overrides.sumpOverrides[sumpId], inflowMultiplier: multiplier },
          },
        },
      };
      const ctx = contextFor(state, updated);
      const run = state.getRun();
      const world = recomputeWorld(ctx, updated, run.world);
      set({
        scenarios: state.scenarios.map((s) => (s.id === updated.id ? updated : s)),
        runs: { ...state.runs, [updated.id]: { ...run, world } },
        activity: logActivity(state, 'action', `Sump ${sumpId} inflow multiplier set to ${multiplier.toFixed(2)}Ã—.`, [sumpId]),
        toasts: toast(state, 'info', 'Inflow changed', `Modelled inflow for ${sumpId} scaled by ${multiplier.toFixed(2)}Ã—. Forecasts recalculated.`),
      });
      return { ok: true, message: 'Inflow updated.' };
    },

    setSensorStale: (sensorId, stale) => {
      const state = get();
      if (!state.can('scenario.edit-assumptions')) {
        const message = `${roleName(state.role)} cannot change instrumentation state.`;
        set({ toasts: toast(state, 'error', 'Action refused', message) });
        return { ok: false, message };
      }
      const scenario = state.getScenario();
      if (scenario.isBaseline) {
        const message = 'The baseline scenario is immutable. Branch the scenario first.';
        set({ toasts: toast(state, 'warning', 'Baseline protected', message) });
        return { ok: false, message };
      }
      const updated: Scenario = {
        ...scenario,
        overrides: {
          ...scenario.overrides,
          sensorOverrides: {
            ...scenario.overrides.sensorOverrides,
            [sensorId]: { ...scenario.overrides.sensorOverrides[sensorId], stale },
          },
        },
      };
      const ctx = contextFor(state, updated);
      const run = state.getRun();
      const world = recomputeWorld(ctx, updated, run.world);
      set({
        scenarios: state.scenarios.map((s) => (s.id === updated.id ? updated : s)),
        runs: { ...state.runs, [updated.id]: { ...run, world } },
        activity: logActivity(state, 'action', `Sensor ${sensorId} ${stale ? 'marked stale' : 'returned to service'}.`, [sensorId]),
        toasts: toast(
          state,
          stale ? 'warning' : 'success',
          stale ? 'Telemetry lost' : 'Telemetry restored',
          'Forecast confidence has been recalculated. Stale instrumentation lowers confidence rather than fabricating certainty.',
        ),
      });
      return { ok: true, message: 'Sensor state updated.' };
    },

    setAssumption: (key, value) => {
      const state = get();
      if (!state.can('scenario.edit-assumptions')) {
        const message = `${roleName(state.role)} cannot edit engineering assumptions.`;
        set({ toasts: toast(state, 'error', 'Action refused', message) });
        return { ok: false, message };
      }
      const scenario = state.getScenario();
      if (scenario.isBaseline) {
        const message = 'The baseline scenario is immutable. Branch the scenario first.';
        set({ toasts: toast(state, 'warning', 'Baseline protected', message) });
        return { ok: false, message };
      }
      if (!Number.isFinite(value)) {
        const message = 'The assumption value must be a finite number.';
        set({ toasts: toast(state, 'error', 'Invalid value', message) });
        return { ok: false, message };
      }
      const updated: Scenario = {
        ...scenario,
        overrides: { ...scenario.overrides, assumptions: { ...scenario.overrides.assumptions, [key]: value } },
      };
      const run = state.getRun();
      const world = recomputeWorld(contextFor(state, updated), updated, run.world);
      if (key === 'timeStepSeconds') world.clock = { ...world.clock, stepSec: Math.max(1, Math.min(300, value)) };
      set({
        scenarios: state.scenarios.map((s) => (s.id === updated.id ? updated : s)),
        runs: { ...state.runs, [updated.id]: { ...run, world } },
        activity: logActivity(state, 'action', `Assumption ${key} set to ${value}.`, [scenario.id]),
      });
      return { ok: true, message: 'Assumption updated.' };
    },

    restoreAllDeviations: () => {
      const state = get();
      if (!state.can('asset.restore')) {
        const message = `${roleName(state.role)} cannot restore plant state.`;
        set({ toasts: toast(state, 'error', 'Action refused', message) });
        return { ok: false, message };
      }
      const scenario = state.getScenario();
      if (scenario.isBaseline) {
        return { ok: false, message: 'The baseline has no deviations to restore.' };
      }
      const updated: Scenario = {
        ...scenario,
        overrides: { ...scenario.overrides, feederOverrides: {}, pumpOverrides: {}, sensorOverrides: {} },
      };
      const ctx = contextFor(state, updated);
      const run = state.getRun();
      const world = recomputeWorld(ctx, updated, run.world);
      set({
        scenarios: state.scenarios.map((s) => (s.id === updated.id ? updated : s)),
        runs: { ...state.runs, [updated.id]: { ...run, world } },
        activity: logActivity(state, 'action', 'All modelled deviations cleared for the active scenario.', [scenario.id]),
        toasts: toast(state, 'success', 'Deviations cleared', 'Plant state returned to the scenario base condition.'),
      });
      return { ok: true, message: 'Deviations cleared.' };
    },

    // ------------------------------------------------------ incidents & decisions
    incidentAction: (incidentId, action, payload) => {
      const state = get();
      const capabilityByAction: Partial<Record<ActionKind, Capability>> = {
        acknowledge: 'incident.acknowledge',
        assign: 'incident.assign',
        note: 'incident.comment',
        'propose-mitigation': 'incident.propose-mitigation',
        'approve-mitigation': 'incident.approve-mitigation',
        'execute-mitigation': 'incident.execute-mitigation',
        escalate: 'incident.escalate',
        resolve: 'incident.resolve',
        close: 'incident.close',
        'open-review': 'incident.review',
      };
      const required = capabilityByAction[action];
      if (required && !state.can(required)) {
        const message = `${roleName(state.role)} is not permitted to perform "${action}" in this demonstration.`;
        set({ toasts: toast(state, 'error', 'Action refused', message) });
        return { ok: false, message };
      }
      const run = state.getRun();
      const incident = run.incidents.find((i) => i.id === incidentId);
      if (!incident) {
        return { ok: false, message: 'Incident not found in the active scenario.' };
      }
      const scenario = state.getScenario();
      const nowMs = run.world.clock.epochMs + run.world.clock.elapsedSec * 1000;
      const result = transitionIncident({
        incident,
        action,
        actor: state.actorName,
        role: state.role,
        scenario,
        nowMs,
        nowSimSec: run.world.clock.elapsedSec,
        note: payload?.note,
        assignee: payload?.assignee,
      });
      if (!result.ok) {
        set({ toasts: toast(state, 'warning', 'Transition refused', result.refusalReason ?? 'Action not allowed.') });
        return { ok: false, message: result.refusalReason ?? 'Action not allowed.' };
      }
      set({
        runs: {
          ...state.runs,
          [state.activeScenarioId]: {
            ...run,
            incidents: run.incidents.map((i) => (i.id === incidentId ? result.incident : i)),
            actions: [...run.actions, result.action],
          },
        },
        activity: logActivity(state, 'incident', `${result.incident.reference}: ${action} by ${roleName(state.role)}.`, [incidentId]),
        toasts: toast(state, 'success', 'Recorded', `${result.incident.reference} updated to "${result.incident.state}".`),
      });
      return { ok: true, message: `Incident updated to ${result.incident.state}.` };
    },

    recordDecision: (decision) => {
      const state = get();
      if (!state.can('decision.record')) {
        const message = `${roleName(state.role)} cannot record engineering decisions.`;
        set({ toasts: toast(state, 'error', 'Action refused', message) });
        return { ok: false, message };
      }
      const run = state.getRun();
      const nowMs = run.world.clock.epochMs + run.world.clock.elapsedSec * 1000;
      const record: EngineeringDecision = {
        ...decision,
        id: uid('dec'),
        scenarioId: state.activeScenarioId,
        author: state.actorName,
        role: roleName(state.role),
        atMs: nowMs,
        atSimSec: run.world.clock.elapsedSec,
        status: decision.status ?? 'proposed',
      };
      set({
        decisions: [record, ...state.decisions],
        activity: logActivity(state, 'decision', `Decision recorded: ${record.title}.`, [record.id]),
        toasts: toast(state, 'success', 'Decision recorded', `${record.title} saved with ${record.evidence.length} evidence references.`),
      });
      return { ok: true, message: 'Decision recorded.' };
    },

    addComment: (input) => {
      const state = get();
      if (!state.can('incident.comment')) {
        const message = `${roleName(state.role)} cannot add engineering comments.`;
        set({ toasts: toast(state, 'error', 'Action refused', message) });
        return { ok: false, message };
      }
      const run = state.getRun();
      const nowMs = run.world.clock.epochMs + run.world.clock.elapsedSec * 1000;
      const comment: Comment = {
        id: uid('cmt'),
        scenarioId: state.activeScenarioId,
        incidentId: input.incidentId ?? null,
        author: state.actorName,
        role: roleName(state.role),
        atMs: nowMs,
        body: input.body.trim(),
        decisionId: input.decisionId ?? null,
      };
      if (!comment.body) return { ok: false, message: 'Comment cannot be empty.' };
      set({
        comments: [...state.comments, comment],
        activity: logActivity(state, 'comment', `Comment added${comment.incidentId ? ` to incident ${comment.incidentId}` : ''}.`, [comment.incidentId ?? '', comment.decisionId ?? ''].filter(Boolean)),
      });
      return { ok: true, message: 'Comment added.' };
    },

    dismissToast: (id) => set((state) => ({ toasts: state.toasts.filter((t) => t.id !== id) })),
    upsertAlertRule: (rule) => set((s) => {
      const existing = s.alertRules.findIndex(r => r.id === rule.id);
      const next = [...s.alertRules];
      if (existing >= 0) next[existing] = rule; else next.push(rule);
      try { localStorage.setItem('mineos.alertRules', JSON.stringify(next)); } catch {}
      return { alertRules: next };
    }),
    removeAlertRule: (id) => set((s) => { const next = s.alertRules.filter(r => r.id !== id); try { localStorage.setItem('mineos.alertRules', JSON.stringify(next)); } catch {} return { alertRules: next }; }),
    acknowledgeAlert: (id) => set((s) => ({ alertEvents: s.alertEvents.map(e => e.id === id ? { ...e, acknowledged: true } : e) })),
    clearAlerts: () => set({ alertEvents: [] }),

    setOperatingMode: (mode) => {
      try { localStorage.setItem('mineos.operatingMode', mode); } catch {}
      const downgraded = mode === 'test' && get().controlAccess === 'read-control';
      if (downgraded) {
        persistControlAccess('read-only');
        set({ controlAccess: 'read-only' });
      }
      const msg = mode === 'operational'
        ? 'Operational mode enabled: authorized control intents may be dispatched to configured endpoints (audited). Use only with approved procedures.'
        : 'Test/read-only mode enabled: external control dispatch is blocked; simulation/sandbox actions remain available for testing.'
          + (downgraded ? ' Control access was also downgraded to read-only.' : '');
      set((s) => ({ operatingMode: mode, toasts: [...s.toasts, { id: uid('toast'), kind: (mode === 'operational' ? 'warning' : 'info') as ToastKind, title: 'Operating mode changed', message: msg, atMs: Date.now() }].slice(-4), activity: [...s.activity, { id: uid('act'), atMs: Date.now(), atSimSec: s.getRun().world.clock.elapsedSec, actor: s.actorName, role: roleName(s.role), kind: 'role' as const, summary: `Operating mode set to ${mode}${downgraded ? ' (control access downgraded to read-only)' : ''}`, refs: [] }].slice(-300) }));
      return { ok: true, message: msg };
    },

    setControlAccess: (access) => {
      const s = get();
      if (access === 'read-only') {
        persistControlAccess('read-only');
        const msg = 'Read-only control access: device actions apply to the simulation only. No gateway commands are sent.';
        set((st) => ({ controlAccess: 'read-only' as ControlAccess, toasts: [...st.toasts, { id: uid('toast'), kind: 'info' as const, title: 'Control access: read-only', message: msg, atMs: Date.now() }].slice(-4), activity: [...st.activity, { id: uid('act'), atMs: Date.now(), atSimSec: st.getRun().world.clock.elapsedSec, actor: st.actorName, role: roleName(st.role), kind: 'role' as const, summary: 'Control access set to read-only (simulation only)', refs: [] }].slice(-300) }));
        return { ok: true, message: msg };
      }
      const refusals: string[] = [];
      if (s.operatingMode !== 'operational') refusals.push('Operational mode is not enabled (Governance)');
      if (!s.pilot.gatewayUrl) refusals.push('no gateway is configured (Telemetry & Integrations)');
      if (!s.can('scenario.execute')) refusals.push(`${roleName(s.role)} lacks the scenario.execute capability required for read & control`);
      if (refusals.length > 0) {
        const message = `Read & control refused (fail-closed): ${refusals.join('; ')}. Nothing was enabled and no command was sent.`;
        set((st) => ({ toasts: [...st.toasts, { id: uid('toast'), kind: 'warning' as const, title: 'Read & control refused', message, atMs: Date.now() }].slice(-4), activity: [...st.activity, { id: uid('act'), atMs: Date.now(), atSimSec: st.getRun().world.clock.elapsedSec, actor: st.actorName, role: roleName(st.role), kind: 'role' as const, summary: `Read & control enable refused: ${refusals.join('; ')}`, refs: [] }].slice(-300) }));
        return { ok: false, message };
      }
      persistControlAccess('read-control');
      const msg = `Read & control enabled: device actions dispatch to ${s.pilot.gatewayUrl} first and mirror into the simulation only on gateway acknowledgement. Fail-closed on rejection or outage.`;
      set((st) => ({ controlAccess: 'read-control' as ControlAccess, toasts: [...st.toasts, { id: uid('toast'), kind: 'warning' as const, title: 'Control access: read & control', message: msg, atMs: Date.now() }].slice(-4), activity: [...st.activity, { id: uid('act'), atMs: Date.now(), atSimSec: st.getRun().world.clock.elapsedSec, actor: st.actorName, role: roleName(st.role), kind: 'role' as const, summary: 'Control access set to read & control (gateway dispatch enabled)', refs: [] }].slice(-300) }));
      return { ok: true, message: msg };
    },

    dispatchControlIntent: async (intent) => {
      const s = get();
      const base: ControlIntent = { id: uid('cmd'), atMs: Date.now(), actor: s.actorName, role: roleName(s.role), mode: s.operatingMode, access: s.controlAccess, target: intent.target, action: intent.action, payload: intent.payload, status: s.operatingMode === 'test' ? 'blocked-test-mode' : 'queued' };
      if (s.operatingMode === 'test') {
        const detail = 'Blocked: test/read-only mode. Switch to Operational mode to dispatch authorized control intents.';
        const rec = { ...base, detail };
        set(st => ({ controlIntents: [rec, ...st.controlIntents].slice(0, 200), toasts: [...st.toasts, { id: uid('toast'), kind: 'warning' as const, title: 'Control intent blocked', message: detail, atMs: Date.now() }].slice(-4) }));
        return { ok: false, message: detail };
      }
      if (intent.action !== 'ping' && !s.can('scenario.execute')) {
        const detail = `Blocked: ${roleName(s.role)} lacks the scenario.execute capability required to dispatch control intents.`;
        const rec = { ...base, status: 'blocked-insufficient-role' as const, detail };
        set(st => ({ controlIntents: [rec, ...st.controlIntents].slice(0, 200), toasts: [...st.toasts, { id: uid('toast'), kind: 'error' as const, title: 'Control intent blocked', message: detail, atMs: Date.now() }].slice(-4) }));
        return { ok: false, message: detail };
      }
      let status: ControlIntent['status'] = 'queued';
      let detail = 'Operational intent recorded (audited).';
      const gw = intent.gatewayUrl || s.pilot.gatewayUrl;
      const path = intent.controlPath || '/control';
      if (gw) {
        try {
          const url = `${String(gw).replace(/\/$/, '')}${path.startsWith('/') ? path : `/${path}`}`;
          const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ commandId: base.id, target: intent.target, action: intent.action, payload: intent.payload ?? {}, actor: base.actor, role: base.role, atMs: base.atMs }) });
          if (res.ok) { status = 'dispatched'; detail = `Dispatched to ${url}`; }
          else { status = 'failed'; detail = `Gateway rejected (${res.status}) at ${url}`; }
        } catch (e: any) {
          status = 'failed'; detail = `Dispatch failed: ${e?.message || e}`;
        }
      }
      const rec = { ...base, status, detail };
      set(st => ({ controlIntents: [rec, ...st.controlIntents].slice(0, 200), toasts: [...st.toasts, { id: uid('toast'), kind: (status === 'dispatched' ? 'success' : status === 'failed' ? 'error' : 'info') as ToastKind, title: 'Control intent', message: detail, atMs: Date.now() }].slice(-4), activity: [...st.activity, { id: uid('act'), atMs: Date.now(), atSimSec: st.getRun().world.clock.elapsedSec, actor: st.actorName, role: roleName(st.role), kind: 'action' as const, summary: `Control intent ${status}: ${intent.action} ${intent.target}`, refs: [rec.id] }].slice(-300) }));
      return { ok: status === 'dispatched' || status === 'queued', message: detail };
    },

    controlDevice: async (request) => {
      const s = get();
      const id = uid('cmd');
      const atMs = Date.now();
      const record = (status: ControlIntent['status'], detail: string, toastKind: ToastKind) => {
        set((st) => ({
          controlIntents: [{ id, atMs, actor: st.actorName, role: roleName(st.role), mode: st.operatingMode, access: st.controlAccess, target: request.target, action: request.action, payload: request.payload, status, detail }, ...st.controlIntents].slice(0, 200),
          toasts: [...st.toasts, { id: uid('toast'), kind: toastKind, title: status === 'dispatched' ? 'Gateway acknowledged' : status === 'simulated-only' ? 'Simulation only' : 'Control blocked', message: detail, atMs: Date.now() }].slice(-4),
          activity: [...st.activity, { id: uid('act'), atMs: Date.now(), atSimSec: st.getRun().world.clock.elapsedSec, actor: st.actorName, role: roleName(st.role), kind: 'action' as const, summary: `Device control ${status}: ${request.action} ${request.target} (${st.controlAccess})`, refs: [id] }].slice(-300),
        }));
      };
      if (request.capability && !s.can(request.capability)) {
        const detail = `Blocked: ${roleName(s.role)} lacks the ${request.capability} capability for ${request.action} ${request.target}. Not applied, nothing dispatched.`;
        record('blocked-insufficient-role', detail, 'error');
        return { ok: false, message: detail };
      }
      if (s.controlAccess === 'read-only') {
        const applied = request.apply();
        const detail = applied.ok
          ? `Read-only mode: ${request.action} ${request.target} applied to the simulation only — no gateway command sent.`
          : `Read-only mode: simulated apply refused for ${request.action} ${request.target}: ${applied.message}`;
        record('simulated-only', detail, applied.ok ? 'info' : 'warning');
        return applied.ok ? { ok: true, message: detail } : { ok: false, message: detail };
      }
      // read-control: dispatch first, mirror only on acknowledgement. Fail-closed.
      if (s.operatingMode !== 'operational') {
        const detail = `Blocked: read & control requires Operational mode (currently ${s.operatingMode}). Not applied, nothing dispatched.`;
        record('blocked-not-operational', detail, 'error');
        return { ok: false, message: detail };
      }
      const gw = request.gatewayUrl || s.pilot.gatewayUrl;
      if (!gw) {
        const detail = 'Blocked: read & control requires a configured gateway. Not applied, nothing dispatched.';
        record('blocked-no-gateway', detail, 'error');
        return { ok: false, message: detail };
      }
      const path = request.controlPath || '/control';
      const url = `${String(gw).replace(/\/$/, '')}${path.startsWith('/') ? path : `/${path}`}`;
      let ackBody: any = null;
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ commandId: id, target: request.target, action: request.action, payload: request.payload ?? {}, actor: s.actorName, role: roleName(s.role), atMs, mode: 'operational', access: 'read-control' }),
        });
        if (!res.ok) {
          const detail = `Gateway rejected ${request.action} ${request.target} (${res.status}) at ${url}. Fail-closed: not applied locally.`;
          record('failed', detail, 'error');
          return { ok: false, message: detail };
        }
        ackBody = await res.json().catch(() => null);
      } catch (e: any) {
        const detail = `Dispatch to ${url} failed: ${e?.message || e}. Fail-closed: not applied locally.`;
        record('failed', detail, 'error');
        return { ok: false, message: detail };
      }
      if (ackBody && ackBody.accepted === false) {
        const detail = `Gateway did not accept ${request.action} ${request.target}: ${ackBody.message ?? ackBody.reason ?? 'accepted=false'}. Fail-closed: not applied locally.`;
        record('failed', detail, 'error');
        return { ok: false, message: detail };
      }
      const applied = request.apply();
      if (!applied.ok) {
        const detail = `Gateway acknowledged ${request.action} ${request.target} (command ${id}) but the local simulation mirror refused: ${applied.message}. Real plant may now differ from the model — reconcile before further commands.`;
        record('dispatched', detail, 'error');
        return { ok: false, message: detail };
      }
      const detail = `Gateway acknowledged ${request.action} ${request.target} (command ${id}); mirrored into the simulation.`;
      record('dispatched', detail, 'success');
      return { ok: true, message: detail };
    },

    controlPumpMode: (pumpId, mode) => {
      const capability: Capability = mode === 'running' ? 'pump.start' : mode === 'standby' ? 'pump.toggle-standby' : mode === 'maintenance' ? 'pump.stop' : 'pump.stop';
      const action = mode === 'running' ? 'pump.start' : mode === 'standby' ? 'pump.toggle-standby' : mode === 'maintenance' ? 'pump.maintenance' : 'pump.stop';
      return get().controlDevice({ target: pumpId, action, payload: { pumpId, mode }, capability, apply: () => get().setPumpMode(pumpId, mode) });
    },

    controlFeederStatus: (feederId, status) => {
      const capability: Capability = status === 'energised' ? 'asset.restore' : 'asset.fail';
      const action = status === 'energised' ? 'feeder.restore' : status === 'failed' ? 'feeder.fail' : `feeder.${status}`;
      return get().controlDevice({ target: feederId, action, payload: { feederId, status }, capability, apply: () => get().setFeederStatus(feederId, status) });
    },

    controlSourceDevice: (target, action, patch) =>
      get().controlDevice({ target, action, payload: { engineering: patch.engineering ?? {} }, capability: 'scenario.execute', apply: () => get().applyEngineeringOverrides(patch) }),

    // ------------------------------------------------------------------- ui
    setRole: (role) => {
      const state = get();
      set({
        role,
        actorName: PERSONAS[role],
        activity: [
          ...state.activity,
          {
            id: uid('act'),
            atMs: Date.now(),
            atSimSec: state.getRun().world.clock.elapsedSec,
            actor: PERSONAS[role],
            role: roleName(role),
            kind: 'role' as const,
            summary: `Demonstration role switched to ${ROLE_BY_ID[role].name}. This is not authentication.`,
            refs: [role],
          },
        ],
        toasts: [
          ...state.toasts,
          {
            id: uid('toast'),
            kind: 'info' as const,
            title: `Role: ${ROLE_BY_ID[role].name}`,
            message: 'Interface capabilities changed. This is a demonstration of role-based workflow, not production authentication.',
            atMs: Date.now(),
          },
        ].slice(-4),
      });
    },

    selectAsset: (selection) =>
      set((state) => ({ selection: { ...state.selection, ...selection }, replayActive: state.replayActive })),

    clearSelection: () => set({ selection: { assetId: null, incidentId: null, sumpId: null } }),

    setFilters: (patch) => set((state) => ({ filters: { ...state.filters, ...patch } })),

    setReplayIndex: (index) =>
      set((state) => {
        if (index === null) return { replayActive: false, replayIndex: 0 };
        const run = state.getRun();
        const clamped = Math.max(0, Math.min(index, run.frames.length - 1));
        return { replayActive: true, replayIndex: clamped };
      }),
  };
});

/** Non-React accessor for the store (used in export helpers and tests). */
export const mineStoreApi = {
  getState: () => useMineStore.getState(),
  setState: useMineStore.setState,
  subscribe: useMineStore.subscribe,
};

export type { MineState as MineStoreState };
export { DEMO_EPOCH_MS, PERSONAS };

