import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { useMineStore } from '../store/mineStore';
import { effectivePipe, solveStation } from '../simulation/hydraulics';
import { emptyOverrides } from '../simulation/scenarios';
import { engineeringBasis } from '../simulation/engineeringEvidence';
import { forecastAllSumps } from '../simulation/forecast';
import { buildAnalytics, calibrationGate } from '../simulation/analytics';
import { investigate } from '../simulation/diagnostics';
import { MINE } from '../data/mine';
import { HydraulicAnalyser } from '../components/HydraulicAnalyser';
import { EngineeringSchematic } from '../components/EngineeringSchematic';
import type { EngineContext } from '../simulation/engine';
import { dutyPump, primarySump, standbyPump } from '../domain/siteRoles';
import { backupEndurance, bepBandStatus, computeFeederStates } from '../simulation/plant';
import { createWorld, stepWorld } from '../simulation/engine';
import { DependencyGraph } from '../simulation/graph';
import { DEFAULT_ASSUMPTIONS } from '../simulation/assumptions';
import { createBaseline } from '../data/scenarios';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

// jsdom lacks these layout APIs used by the schematic viewport effect.
class FakeResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
(globalThis as any).ResizeObserver = (globalThis as any).ResizeObserver ?? FakeResizeObserver;
if (!Element.prototype.scrollTo) Element.prototype.scrollTo = () => {};

describe('empty mine core (synthetic demo data off) never crashes on missing ids', () => {
  beforeAll(() => {
    useMineStore.getState().setDemoDataEnabled(false);
  });
  afterAll(() => {
    useMineStore.getState().setDemoDataEnabled(true);
  });

  it('builds an empty core whose scenario/run/derived accessors stay defined', () => {
    const state = useMineStore.getState();
    expect(state.mine.pumps).toHaveLength(0);
    expect(state.mine.sumps).toHaveLength(0);
    expect(state.mine.zones).toHaveLength(0);
    expect(state.getScenario()).toBeDefined();
    expect(state.getScenario().id).toBeTruthy();
    expect(state.getRun()).toBeDefined();
    expect(() => state.getDerived()).not.toThrow();
    // Stale scenario ids resolve to an existing scenario instead of undefined.
    state.switchScenario('scn-does-not-exist');
    expect(state.getScenario()).toBeDefined();
    expect(state.getScenario('scn-does-not-exist')).toBeDefined();
  });

  it('clears stale selection when the demo mine is removed', () => {
    const state = useMineStore.getState();
    state.setDemoDataEnabled(true);
    state.selectAsset({ assetId: 'pmp-201', sumpId: 'smp-201', incidentId: 'inc-1' });
    expect(useMineStore.getState().selection.assetId).toBe('pmp-201');
    state.setDemoDataEnabled(false);
    expect(useMineStore.getState().selection).toEqual({ assetId: null, incidentId: null, sumpId: null });
  });

  it('reports an invalid hydraulic pipe instead of reading liftHeadM of undefined', () => {
    const state = useMineStore.getState();
    const pipe = effectivePipe(state.mine, emptyOverrides(), 'smp-201', {});
    expect(Number.isNaN(pipe.staticHeadM)).toBe(true);
    // No pumps at all: unavailable. A pump against the invalid pipe: invalid inputs.
    expect(solveStation([], pipe).status).toBe('unavailable');
    expect(solveStation([{ ratedFlowM3h: 100, ratedHeadM: 50, efficiency: 0.7, speedRatio: 1, health: 1, curveScale: 1 }], pipe).status).toBe('invalid');
  });

  it('returns insufficient-capability evidence for ids absent from the displayed world', () => {
    const state = useMineStore.getState();
    const scenario = state.getScenario();
    const world = state.getRun().world;
    // Empty mine: pump/sump/zone/feeder definitions do not exist at all.
    for (const id of ['pmp-201', 'smp-201', 'zone-north', 'fdr-01']) {
      const basis = engineeringBasis(state.mine, scenario, world, id);
      expect(basis.title).toBe('Insufficient model capability');
    }
    // Mismatched world: definitions exist in MINE but have no state in the empty world.
    for (const id of ['fdr-01', 'smp-201', 'zone-north']) {
      const basis = engineeringBasis(MINE, scenario, world, id);
      expect(basis.title).toBe('Insufficient model capability');
    }
  });

  it('forecasts and analytics over an empty mine return empty collections', () => {
    const state = useMineStore.getState();
    const ctx: EngineContext = { mine: state.mine, graph: state.graph, assumptions: state.getAssumptions() };
    const scenario = state.getScenario();
    const world = state.getRun().world;
    const derived = state.getDerived();
    expect(forecastAllSumps({ ctx, scenario, world, derived })).toEqual({});
    const analytics = buildAnalytics({ ctx, scenario, world, derived, forecasts: {}, assumptions: ctx.assumptions, incidents: [], includeSensitivity: false });
    expect(analytics.waterBalance).toEqual([]);
    expect(analytics.zones).toEqual([]);
    expect(analytics.pumpPerformance).toEqual([]);
  });

  it('investigation on a missing pump fails descriptively, not with a raw id TypeError', () => {
    const state = useMineStore.getState();
    const ctx: EngineContext = { mine: state.mine, graph: state.graph, assumptions: state.getAssumptions() };
    expect(() => investigate(ctx, state.getScenario(), state.getRun().world, 'pmp-201', ['flow'])).toThrow(/registered pump/);
  });

  it('renders the hydraulic laboratory empty state instead of crashing on pump.id', () => {
    render(<HydraulicAnalyser />);
    expect(screen.getByText('No pump station loaded')).toBeTruthy();
  });

  it('renders every engineering schematic view for an empty mine', () => {
    const state = useMineStore.getState();
    const world = state.getRun().world;
    for (const view of ['section', 'electrical', 'hydraulic', 'material'] as const) {
      const { unmount } = render(
        <EngineeringSchematic view={view} mine={state.mine} world={world} selection={null} related={new Set()} onSelect={() => {}} />,
      );
      expect(screen.getByTestId('engineering-schematic')).toBeTruthy();
      unmount();
    }
  });
});

describe('backup endurance is computed only from configured fuel values', () => {
  it('reports not-configured endurance instead of inventing a runtime', () => {
    const unconfigured = backupEndurance({ demandKw: 300, generatorKw: 250 });
    expect(unconfigured.enduranceHours).toBeNull();
    expect(unconfigured.burnRateLph).toBeNull();
    expect(unconfigured.shortfallKw).toBe(50);
    expect(unconfigured.coveragePct).toBeCloseTo((250 / 300) * 100, 6);
  });

  it('gains endurance only once shed load brings demand to/below generator rating', () => {
    const fuel = { fuelCapacityLitres: 900, fuelConsumptionLitresPerKwh: 0.27 };
    const full = backupEndurance({ demandKw: 300, generatorKw: 250, ...fuel });
    expect(full.enduranceHours).toBeCloseTo(900 / (250 * 0.27), 6);
    const smallShed = backupEndurance({ demandKw: 280, generatorKw: 250, ...fuel });
    expect(smallShed.enduranceHours).toBeCloseTo(full.enduranceHours!, 6);
    const bigShed = backupEndurance({ demandKw: 200, generatorKw: 250, ...fuel });
    expect(bigShed.enduranceHours!).toBeGreaterThan(full.enduranceHours!);
    expect(bigShed.enduranceHours).toBeCloseTo(900 / (200 * 0.27), 6);
  });
});

describe('battery SOC modelling', () => {
  const ctx = { mine: MINE, graph: new DependencyGraph(MINE.dependencies, MINE.assets.map((a) => a.id)), assumptions: DEFAULT_ASSUMPTIONS };

  it('discharges the battery on utility loss after the generator pool and integrates SOC', () => {
    const scenario = {
      ...createBaseline(0), id: 'battery-test', isBaseline: false,
      overrides: { ...emptyOverrides(), engineering: { utilityAvailable: false, backupConnected: true, switchingApproved: true, generatorAvailable: true } },
    };
    const world = createWorld(ctx, scenario, 0);
    expect(world.batteryChargeKwh).toBe(480);
    const feeders = computeFeederStates(MINE, scenario.overrides, 0, world.batteryChargeKwh, 60);
    const batteryKw = Object.values(feeders).reduce((sum, f) => sum + (f.batteryAllocatedKw ?? 0), 0);
    expect(batteryKw).toBeGreaterThan(0);
    const next = stepWorld(ctx, scenario, world, 60).world;
    expect(next.batteryChargeKwh!).toBeLessThan(480);
  });

  it('integrates configured pump degradation over wet operating time', () => {
    const scenario = createBaseline(0);
    const world = createWorld(ctx, scenario, 0);
    const fast = { ...ctx, assumptions: { ...DEFAULT_ASSUMPTIONS, pumpDegradationPerHour: 0.36 } };
    const next = stepWorld(fast, scenario, world, 60).world;
    expect(next.pumpHealth!['pmp-201']).toBeLessThan(world.pumpHealth!['pmp-201']);
    expect(next.pumpHealth!['pmp-201']).toBeGreaterThan(0);
    const still = stepWorld({ ...ctx, assumptions: { ...DEFAULT_ASSUMPTIONS, pumpDegradationPerHour: 0 } }, scenario, world, 60).world;
    expect(still.pumpHealth!['pmp-201']).toBeCloseTo(world.pumpHealth!['pmp-201']);
  });

  it('does not discharge the battery while utility is available', () => {
    const baseline = createBaseline(0);
    const world = createWorld(ctx, baseline, 0);
    const feeders = computeFeederStates(MINE, baseline.overrides, 0, world.batteryChargeKwh, 60);
    expect(Object.values(feeders).reduce((sum, f) => sum + (f.batteryAllocatedKw ?? 0), 0)).toBe(0);
  });
});

describe('calibration gate and BEP band', () => {
  it('fails closed: insufficient data and out-of-bound sensors never pass', () => {
    expect(calibrationGate([], 15, 3)).toEqual({ state: 'insufficient', evaluated: 0, worstRelErrPct: null });
    expect(calibrationGate([{ relErrPct: 5, n: 2 }], 15, 3).state).toBe('insufficient');
    expect(calibrationGate([{ relErrPct: 5, n: 10 }, { relErrPct: 20, n: 10 }], 15, 3)).toMatchObject({ state: 'fail', evaluated: 2, worstRelErrPct: 20 });
    expect(calibrationGate([{ relErrPct: 5, n: 10 }], 15, 3)).toMatchObject({ state: 'pass', evaluated: 1 });
  });

  it('classifies BEP position only from configured bands', () => {
    const pump = { bestEfficiencyFlowM3h: 260, bepBandLowRatio: 0.7, bepBandHighRatio: 1.2 };
    expect(bepBandStatus(pump, 260)).toBe('inside');
    expect(bepBandStatus(pump, 100)).toBe('below');
    expect(bepBandStatus(pump, 400)).toBe('above');
    expect(bepBandStatus({}, 260)).toBe('unconfigured');
  });
});

describe('no asset-specific hardcoding in generic production code', () => {
  it('resolves site roles from topology, including on a renamed mine', () => {
    expect(primarySump(MINE)?.id).toBe('smp-201');
    expect(dutyPump(MINE, primarySump(MINE)?.id)?.id).toBe('pmp-201');
    expect(standbyPump(MINE, primarySump(MINE)?.id)?.id).toBe('pmp-202');
    const renamed = structuredClone(MINE);
    for (const zone of renamed.zones) {
      zone.floodControlSumpId = zone.floodControlSumpId.replace('smp-201', 'sump-alpha');
      zone.governedBySumpIds = zone.governedBySumpIds.map((id) => id.replace('smp-201', 'sump-alpha'));
    }
    for (const sump of renamed.sumps) if (sump.id === 'smp-201') sump.id = 'sump-alpha';
    for (const pump of renamed.pumps) {
      if (pump.id === 'pmp-201') pump.id = 'pump-alpha';
      if (pump.sumpId === 'smp-201') pump.sumpId = 'sump-alpha';
    }
    expect(primarySump(renamed)?.id).toBe('sump-alpha');
    expect(dutyPump(renamed, primarySump(renamed)?.id)?.id).toBe('pump-alpha');
  });

  it('treats a station with no configured discharge pipe as invalid, never fabricated', () => {
    const renamed = structuredClone(MINE);
    const sump = renamed.sumps[0];
    delete sump.dischargePipe;
    const pipe = effectivePipe(renamed, emptyOverrides(), sump.id, {});
    expect(Number.isNaN(pipe.staticHeadM)).toBe(true);
  });

  it('wires numeric site assumptions from a pilot config into base assumptions', async () => {
    const config = {
      schemaVersion: 1,
      site: { id: 'site-test', name: 'Site Test' },
      sensors: [{ sourceTag: 'LT1', sensorId: 'sen-x', assetId: 'smp-201', kind: 'level', unit: 'm' }],
      assumptions: { rainfallScenarioMultiplier: 3, notARealAssumption: 5 },
    };
    const textFile = (content: string, name: string, type: string) => {
      const file = new File([content], name, { type });
      // jsdom's File lacks .text(); browsers provide it natively.
      (file as any).text = async () => content;
      return file;
    };
    const result = await useMineStore.getState().loadPilotBundle({
      config: textFile(JSON.stringify(config), 'site.config.json', 'application/json'),
      telemetry: textFile('timestamp,sensor_id,value\n2026-01-01T00:00:00Z,LT1,1.5\n', 'telemetry.csv', 'text/csv'),
    });
    expect(result.ok).toBe(true);
    expect(useMineStore.getState().baseAssumptions.rainfallScenarioMultiplier).toBe(3);
    expect((useMineStore.getState().baseAssumptions as any).notARealAssumption).toBeUndefined();
    // The shipped pilot sample bundle (24 h of 5-minute level + flow) also loads.
    const sampleConfig = readFileSync(join(process.cwd(), 'pilot-data/sample/site.config.json'), 'utf8');
    const sampleTelemetry = readFileSync(join(process.cwd(), 'pilot-data/sample/telemetry.csv'), 'utf8');
    const sampleResult = await useMineStore.getState().loadPilotBundle({
      config: textFile(sampleConfig, 'site.config.json', 'application/json'),
      telemetry: textFile(sampleTelemetry, 'telemetry.csv', 'text/csv'),
    });
    expect(sampleResult.ok).toBe(true);
    expect(useMineStore.getState().pilot.dataset?.samples.length).toBeGreaterThan(500);
    useMineStore.getState().unloadPilot();
  });

  it('contains no literal asset ids in generic src code (fixture data and tests excluded)', () => {
    const root = process.cwd();
    const dirs = ['src/modules', 'src/components', 'src/simulation', 'src/store', 'src/app', 'src/domain', 'src/integration', 'src/workers'];
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) walk(full);
        else if (/\.tsx?$/.test(entry)) files.push(full);
      }
    };
    dirs.forEach((d) => walk(join(root, d)));
    files.push(join(root, 'src/data/scenarios.ts'));
    const literalId = /'(pmp|smp|fdr|sen|zone|plant|mat|thr|inf)-[a-z0-9-]+'/;
    const offenders: string[] = [];
    for (const file of files) {
      readFileSync(file, 'utf8').split(/\r?\n/).forEach((line, i) => {
        if (literalId.test(line) && !line.trim().startsWith('//')) offenders.push(`${file.replace(root, '')}:${i + 1}: ${line.trim().slice(0, 120)}`);
      });
    }
    expect(offenders).toEqual([]);
  });
});
