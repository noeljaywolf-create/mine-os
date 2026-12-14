import { useMemo, useState } from 'react';
import { Badge, Button, Field, Notice, Panel, Range, Select, Metric, MetricGrid, MetricCell } from '../design-system';
import { useActiveScenario, useDerived, useDisplayWorld } from '../store/hooks';
import { useMineStore } from '../store/mineStore';
import { configuredPipe, curveSamples, effectivePipe, invalidPipe, type CurvePump } from '../simulation/hydraulics';
import { dutyPump } from '../domain/siteRoles';
import { EChart } from './EChart';
import { EngineeringBasis } from './EngineeringBasis';
import { NoDataState } from './NoDataState';
import type { EChartsOption } from 'echarts';
import type { Pump, PumpRuntimeState, ScenarioOverride } from '../domain/types';

/** Configured curve for one pump (mirrors the plant.ts curve construction). */
function curveForPump(p: Pump, overrides: ScenarioOverride, pumpStates?: Record<string, PumpRuntimeState>): CurvePump {
  return {
    ratedFlowM3h: p.ratedFlowM3h, ratedHeadM: p.ratedHeadM,
    efficiency: overrides.pumpOverrides[p.id]?.efficiency ?? p.efficiency,
    speedRatio: pumpStates?.[p.id]?.hydraulic?.effectiveSpeedRatio ?? overrides.pumpOverrides[p.id]?.speedRatio ?? 1,
    health: overrides.pumpOverrides[p.id]?.health ?? p.health,
    curveScale: overrides.pumpOverrides[p.id]?.curveScale ?? 1,
    shutoffHeadRatio: p.shutoffHeadRatio, maxSpeedRatio: p.maxSpeedRatio, maxFlowRatio: p.maxFlowRatio,
    efficiencyFalloff: p.efficiencyFalloff, minEfficiency: p.minEfficiency,
  };
}

const ALL_PUMP_PALETTE = ['#20D6E8', '#C6B99D', '#22C55E', '#A78BFA', '#C6B99D', '#C6B99D', '#7AE7F5', '#EF4444'];

export function HydraulicAnalyser() {
  const mine = useMineStore(s => s.mine);
  const selected = useMineStore(s => s.selection.assetId);
  const select = useMineStore(s => s.selectAsset);
  const patch = useMineStore(s => s.applyEngineeringOverrides);
  const branch = useMineStore(s => s.createScenarioBranch);
  const replay = useMineStore(s => s.replayActive);
  const scenario = useActiveScenario();
  const world = useDisplayWorld();
  const derived = useDerived();
  const [message, setMessage] = useState('');
  const [graphMode, setGraphMode] = useState<'station' | 'all'>('station');
  const selectedSumpId = useMineStore(s => s.selection.sumpId);
  const pump = mine.pumps.find(p => p.id === selected) ?? dutyPump(mine, selectedSumpId ?? undefined) ?? dutyPump(mine) ?? mine.pumps[0];
  const state = pump ? derived.pumpStates[pump.id] : undefined;
  const scenarioInputs = replay ? world.scenarioSnapshot ?? scenario.overrides : scenario.overrides;
  const pipe = pump ? { ...(configuredPipe(mine, pump.sumpId) ?? invalidPipe()), ...scenarioInputs.engineering?.pipes?.[pump.sumpId] } : invalidPipe();
  const plotPipe = pump ? effectivePipe(mine, scenarioInputs, pump.sumpId, world.sumps) : pipe;
  const curves = pump ? mine.pumps.filter(p => p.sumpId === pump.sumpId && derived.pumpStates[p.id]?.mode === 'running' && derived.pumpStates[p.id]?.powered)
    .map(p => ({ ratedFlowM3h: p.ratedFlowM3h, ratedHeadM: p.ratedHeadM,
      efficiency: scenarioInputs.pumpOverrides[p.id]?.efficiency ?? p.efficiency,
      speedRatio: derived.pumpStates[p.id]?.hydraulic?.effectiveSpeedRatio ?? scenarioInputs.pumpOverrides[p.id]?.speedRatio ?? 1,
      health: scenarioInputs.pumpOverrides[p.id]?.health ?? p.health,
      curveScale: scenarioInputs.pumpOverrides[p.id]?.curveScale ?? 1,
      shutoffHeadRatio: p.shutoffHeadRatio, maxSpeedRatio: p.maxSpeedRatio, maxFlowRatio: p.maxFlowRatio,
      efficiencyFalloff: p.efficiencyFalloff, minEfficiency: p.minEfficiency } satisfies CurvePump)) : [];
  const series = curveSamples(curves, plotPipe, pump ? mine.pumps.filter(p => p.sumpId === pump.sumpId).reduce((q, p) => q + p.ratedFlowM3h, 0) * 1.3 : 0);
  const stationFlow = pump ? mine.pumps.filter(p => p.sumpId === pump.sumpId).reduce((q, p) => q + (derived.pumpStates[p.id]?.dischargeContributionM3h ?? 0), 0) : 0;
  const pumpSump = pump ? mine.sumps.find(s => s.id === pump.sumpId) : undefined;
  const option = useMemo<EChartsOption>(() => {
    const frame = (maxFlow: number, maxHead: number) => ({
      backgroundColor: 'transparent',
      tooltip: { trigger: 'axis' as const, axisPointer: { type: 'cross' as const, label: { backgroundColor: '#29353D', color: '#EAF0F2' } }, backgroundColor: '#101418', borderColor: '#42535C', textStyle: { color: '#EAF0F2', fontSize: 12 } },
      grid: { left: 60, right: 28, top: 44, bottom: 56 },
      xAxis: { type: 'value' as const, name: 'Flow rate Q (m³/h)', nameLocation: 'middle' as const, nameGap: 34, min: 0, max: maxFlow, axisLine: { lineStyle: { color: '#34434B' } }, axisLabel: { color: '#AAB5BC', fontFamily: 'IBM Plex Mono, monospace' }, splitLine: { lineStyle: { color: '#29353D' } } },
      yAxis: { type: 'value' as const, name: 'Head H (m)', nameLocation: 'middle' as const, nameGap: 44, min: 0, max: maxHead, axisLine: { lineStyle: { color: '#34434B' } }, axisLabel: { color: '#AAB5BC', fontFamily: 'IBM Plex Mono, monospace' }, splitLine: { lineStyle: { color: '#29353D' } } },
    });

    if (graphMode === 'all') {
      // One overview graph representing every pump and sump on the mine:
      // each installed pump's own curve, each sump's system curve (dashed),
      // and every solved duty point.
      const allSeries: NonNullable<EChartsOption['series']> = [];
      const dutyPoints: Array<[number, number]> = [];
      let maxFlow = 10; let maxHead = 10;
      mine.pumps.filter(p => p.installed !== false).forEach((p, idx) => {
        const pPipe = effectivePipe(mine, scenarioInputs, p.sumpId, world.sumps);
        if (!Number.isFinite(pPipe.staticHeadM) || pPipe.diameterM <= 0) return;
        const samples = curveSamples([curveForPump(p, scenarioInputs, derived.pumpStates)], pPipe, p.ratedFlowM3h * 1.3);
        allSeries.push({ name: p.name, type: 'line', smooth: 0.2, showSymbol: false, data: samples.map(s2 => [s2.flowM3h, s2.pumpHeadM]), lineStyle: { color: ALL_PUMP_PALETTE[idx % ALL_PUMP_PALETTE.length], width: 1.8 }, z: 2 });
        for (const s2 of samples) { maxFlow = Math.max(maxFlow, s2.flowM3h); maxHead = Math.max(maxHead, s2.pumpHeadM, s2.systemHeadM); }
        const st = derived.pumpStates[p.id];
        if (st?.hydraulic?.status === 'solved') dutyPoints.push([st.flowM3h, st.hydraulic.headM]);
      });
      for (const sump of mine.sumps) {
        const sPipe = effectivePipe(mine, scenarioInputs, sump.id, world.sumps);
        if (!Number.isFinite(sPipe.staticHeadM) || sPipe.diameterM <= 0) continue;
        const stationMax = Math.max(10, ...mine.pumps.filter(p => p.sumpId === sump.id).map(p => p.ratedFlowM3h)) * 1.3;
        const samples = curveSamples([], sPipe, stationMax);
        allSeries.push({ name: `${sump.name} system`, type: 'line', smooth: 0.2, showSymbol: false, data: samples.map(s2 => [s2.flowM3h, s2.systemHeadM]), lineStyle: { color: '#C6B99D', width: 1.5, type: 'dashed', opacity: 0.85 }, z: 1 });
        for (const s2 of samples) maxHead = Math.max(maxHead, s2.systemHeadM);
      }
      if (dutyPoints.length) allSeries.push({ name: 'Duty points', type: 'scatter', data: dutyPoints, symbol: 'circle', symbolSize: 11, itemStyle: { color: '#22C55E', borderColor: '#EAF0F2', borderWidth: 2 }, z: 10 });
      return {
        ...frame(maxFlow * 1.08 || 100, maxHead * 1.12 || 120),
        legend: { top: 0, left: 'center', itemGap: 12, icon: 'roundRect', type: 'scroll', textStyle: { color: '#EAF0F2', fontSize: 11 } },
        series: allSeries,
      };
    }

    const individual = pump ? curveSamples([curveForPump(pump, scenarioInputs, derived.pumpStates)], plotPipe, pump.ratedFlowM3h * 1.3) : [];
    const maxHead = Math.max(0, ...series.map(p => Math.max(p.pumpHeadM, p.systemHeadM)), ...individual.map(p => p.pumpHeadM), pipe.staticHeadM * 1.5, (state?.hydraulic?.headM ?? 0) * 1.2) * 1.15 || 120;
    const maxFlow = Math.max(10, ...series.map(p => p.flowM3h), ...individual.map(p => p.flowM3h), stationFlow * 1.2) * 1.05 || 100;
    const duty = state?.hydraulic?.status === 'solved' ? [stationFlow, state.hydraulic.headM] : null;
    return {
      ...frame(maxFlow, maxHead),
      legend: { top: 0, left: 'center', itemGap: 18, icon: 'roundRect', textStyle: { color: '#EAF0F2', fontSize: 11 } },
      series: [
        { name: 'Pump curve (station)', type: 'line', smooth: 0.2, showSymbol: false, data: series.map(p => [p.flowM3h, p.pumpHeadM]), lineStyle: { color: '#20D6E8', width: 3 }, areaStyle: { color: '#20D6E8', opacity: 0.18 }, z: 2 },
        ...(pump ? [{ name: `${pump.name} (individual)`, type: 'line' as const, smooth: 0.2, showSymbol: false, data: individual.map(p => [p.flowM3h, p.pumpHeadM]), lineStyle: { color: '#A78BFA', width: 2 }, z: 3,
          ...(pump.bestEfficiencyFlowM3h ? [{ markArea: { silent: true, itemStyle: { color: 'rgba(167,139,250,0.13)' }, label: { show: true, formatter: 'Efficient band (configured)', color: '#C4B5FD', fontSize: 9, position: 'insideTop' as const }, data: [[{ xAxis: pump.bestEfficiencyFlowM3h * (pump.bepBandLowRatio ?? 0.7) }, { xAxis: pump.bestEfficiencyFlowM3h * (pump.bepBandHighRatio ?? 1.2) }]] } }] : []) }] : []),
        { name: 'System curve', type: 'line', smooth: 0.2, showSymbol: false, data: series.map(p => [p.flowM3h, p.systemHeadM]), lineStyle: { color: '#C6B99D', width: 2.5, type: 'dashed' }, z: 2 },
        ...(duty ? [{ name: 'Operating duty', type: 'scatter', data: [duty], symbol: 'circle', symbolSize: 14, itemStyle: { color: '#22C55E', borderColor: '#EAF0F2', borderWidth: 2, shadowBlur: 10, shadowColor: 'rgba(34,197,94,0.4)' }, label: { show: true, position: 'top', distance: 10, color: '#EAF0F2', fontSize: 10, lineHeight: 14, formatter: () => `Duty point\n${stationFlow.toFixed(1)} m³/h · ${(state?.hydraulic?.headM ?? 0).toFixed(1)} m` }, markLine: { silent: true, symbol: ['none', 'none'], lineStyle: { color: '#22C55E', type: 'dotted', width: 1.5 }, label: { show: false }, data: [{ xAxis: stationFlow }, { yAxis: state?.hydraulic?.headM ?? 0 }] }, z: 10 } as any] : []),
      ],
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [series, stationFlow, state?.hydraulic, pipe.staticHeadM, graphMode, mine, pump?.id, plotPipe, scenarioInputs, derived.pumpStates, world.sumps]);
  const editable = !scenario.isBaseline && !replay;
  const apply = (p: Parameters<typeof patch>[0]) => setMessage(patch(p).message);
  const changePipe = (p: Partial<typeof pipe>) => { if (!pump) return; apply({ engineering: { pipes: { [pump.sumpId]: { ...pipe, ...p } } } }); };
  if (!pump || !state) return <Panel className="mt-2 p-3"><NoDataState title="No pump station loaded" detail="This hydraulic laboratory needs a pump and its sump. Enable Synthetic demo data in Telemetry & Integrations, load a pilot bundle containing pumps/sumps, or connect a live gateway, then return here. No duty point is inferred from absent equipment." /></Panel>;
  return <Panel className="mt-2 p-3">
    <div className="mb-3 flex flex-wrap items-center gap-2"><h2 className="label-micro">Hydraulic engineering laboratory</h2>
      <Badge tone={state.hydraulic?.status === 'solved' ? 'green' : 'amber'}>{state.hydraulic?.status ?? 'unsupported'}</Badge>
      <output data-testid="pump-operating-flow" className="font-mono text-xs text-ink-300">{state.flowM3h.toFixed(3)} m³/h</output>
      <EngineeringBasis assetId={pump.id} />
      {scenario.isBaseline && <Button size="xs" onClick={() => branch({ name: 'Hydraulic engineering branch', description: 'Interactive shared-state engineering evaluation.', hypothesis: 'Pump/system duty changes with resistance and available supply.' })}>Create editable branch</Button>}
    </div>
    <div className="grid gap-4 lg:grid-cols-[1fr_300px]">
      <div><Field label="Pump / train"><Select value={pump.id} onChange={e => select({ assetId: e.target.value, sumpId: mine.pumps.find(p => p.id === e.target.value)?.sumpId ?? null })}>{mine.pumps.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</Select></Field>
        <div className="mt-2 flex gap-1" role="group" aria-label="Graph scope">
          <Button size="xs" variant={graphMode === 'station' ? 'primary' : 'outline'} onClick={() => setGraphMode('station')}>Selected station + pump</Button>
          <Button size="xs" variant={graphMode === 'all' ? 'primary' : 'outline'} onClick={() => setGraphMode('all')}>All pumps &amp; sumps</Button>
        </div>
        <EChart option={option} height={340} />
        <MetricGrid cols={4}><MetricCell><Metric label="Selected pump flow" value={state.flowM3h.toFixed(1)} unit="m³/h" /></MetricCell>
          <MetricCell><Metric label="Station head" value={(state.hydraulic?.headM ?? 0).toFixed(1)} unit="m" /></MetricCell>
          <MetricCell><Metric label="Input power" value={state.powered && state.hydraulic?.status !== 'solved' ? 'Not modelled' : state.powerKw.toFixed(1)} unit="kW" /></MetricCell>
          <MetricCell><Metric label="Estimated η" value={((state.hydraulic?.efficiency ?? 0) * 100).toFixed(1)} unit="%" /></MetricCell></MetricGrid>
        <p className="mt-2 text-xs text-ink-400">Hydraulic power {(state.hydraulic?.hydraulicPowerKw ?? 0).toFixed(2)} kW · head residual {state.hydraulic?.residualM?.toExponential(2) ?? 'no solution'} m · effective speed {(state.hydraulic?.effectiveSpeedRatio ?? 0).toFixed(3)}.</p>
        <p className="mt-1 text-xs text-signal-amber">{state.statusReason}</p>
      </div>
      <fieldset disabled={!editable} className="space-y-3 disabled:opacity-60">
        <Range label="Speed / rated" min={0.5} max={1.2} step={0.01} value={scenarioInputs.pumpOverrides[pump.id]?.speedRatio ?? 1} onChange={v => apply({ pumpOverrides: { [pump.id]: { speedRatio: v } } })} />
        <Range label="Characteristic condition" min={0.2} max={1} step={0.01} value={scenarioInputs.pumpOverrides[pump.id]?.health ?? pump.health} onChange={v => apply({ pumpOverrides: { [pump.id]: { health: v } } })} />
        <Range label="Wire-to-water efficiency assumption" min={0.3} max={0.9} step={0.01} value={scenarioInputs.pumpOverrides[pump.id]?.efficiency ?? pump.efficiency} onChange={v => apply({ pumpOverrides: { [pump.id]: { efficiency: v } } })} />
        <Range label="Additional suction loss coefficient K" min={0} max={80} step={1} value={scenarioInputs.pumpOverrides[pump.id]?.suctionK ?? 0} onChange={v => apply({ pumpOverrides: { [pump.id]: { suctionK: v } } })} />
        <Range label="Main diameter (m)" min={0.1} max={0.4} step={0.01} value={pipe.diameterM} onChange={v => changePipe({ diameterM: v })} />
        <Range label="Main length (m)" min={50} max={2000} step={10} value={pipe.lengthM} onChange={v => changePipe({ lengthM: v })} />
        <Range label="Valve opening fraction" min={0} max={1} step={0.05} value={pipe.valveOpen} onChange={v => changePipe({ valveOpen: v })} />
        <Range label="Backpressure (kPa)" min={0} max={500} step={10} value={pipe.backPressureKpa} onChange={v => changePipe({ backPressureKpa: v })} />
        <Field label="Station configuration"><Select value={pipe.configuration} onChange={e => changePipe({ configuration: e.target.value as 'series' | 'parallel' })}><option value="parallel">Parallel shared main</option><option value="series">Series heads (hypothetical repiping)</option></Select></Field>
        <Field label="Controlled discharge routing"><Select value={pipe.destinationSumpId ?? ''} onChange={e => changePipe({ destinationSumpId: e.target.value || null })}><option value="">Intermediate boundary reservoir</option>{mine.sumps.filter(s => pumpSump != null && s.floorElevationM > pumpSump.floorElevationM).map(s => <option key={s.id} value={s.id}>{s.name}</option>)}</Select></Field>
        <div className="flex gap-1"><Button size="xs" onClick={() => apply({ pumpOverrides: { [pump.id]: { mode: 'running' } } })}>Start</Button><Button size="xs" onClick={() => apply({ pumpOverrides: { [pump.id]: { mode: 'stopped' } } })}>Stop</Button></div>
      </fieldset>
    </div>
    {message && <p role="status" className="mt-2 text-xs text-signal-cyanBright">{message}</p>}
    <Notice tone="amber" title="Engineering model boundaries">Synthetic pump curves and intermediate reservoir lifts; no manufacturer or field validation. Clean-water steady-state Darcy–Weisbach with Haaland (turbulent), 64/Re (laminar); transitional final duty is rejected. VSD speed limiting is assumed. Series repiping, NPSH, transients and physical switch approval require engineering review.</Notice>
  </Panel>;
}
