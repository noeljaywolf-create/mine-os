import { useMemo } from 'react';
import type { EChartsOption } from 'echarts';
import { useActiveScenario, useDerived, useDisplayWorld } from '../store/hooks';
import { useMineStore } from '../store/mineStore';
import { EChart, CHART_COLORS } from './EChart';
import { SEVERITY_COLOR } from './charts';
import { NoDataState } from './NoDataState';
import { curveSamples, effectivePipe, type CurvePump } from '../simulation/hydraulics';
import { bepBandStatus } from '../simulation/plant';
import { effectiveSump } from '../simulation/waterNetwork';
import type { Pump, ScenarioOverride } from '../domain/types';

function curveFor(pump: Pump, overrides: ScenarioOverride): CurvePump {
  return {
    ratedFlowM3h: pump.ratedFlowM3h,
    ratedHeadM: pump.ratedHeadM,
    health: overrides.pumpOverrides[pump.id]?.health ?? pump.health,
    efficiency: overrides.pumpOverrides[pump.id]?.efficiency ?? pump.efficiency,
    speedRatio: overrides.pumpOverrides[pump.id]?.speedRatio ?? 1,
    curveScale: overrides.pumpOverrides[pump.id]?.curveScale ?? 1,
    shutoffHeadRatio: pump.shutoffHeadRatio,
    maxSpeedRatio: pump.maxSpeedRatio,
    maxFlowRatio: pump.maxFlowRatio,
    efficiencyFalloff: pump.efficiencyFalloff,
    minEfficiency: pump.minEfficiency,
  };
}

/**
 * Per-asset graph shown when a pump or sump is tapped in the inspector.
 * Every graph is built from the current derived state and configured
 * geometry, so it renders immediately — it never depends on accumulated
 * telemetry history being present. Pumps get their individual pump/system
 * curve with the duty point; sumps get their stage–storage curve with the
 * current operating point and threshold lines.
 */
export function AssetGraph({ assetId, large = false }: { assetId: string; large?: boolean }) {
  const mine = useMineStore((s) => s.mine);
  const scenario = useActiveScenario();
  const world = useDisplayWorld();
  const derived = useDerived();
  const scenarioInputs = world.scenarioSnapshot ?? scenario.overrides;

  const pump = mine.pumps.find((p) => p.id === assetId);
  const sump = mine.sumps.find((s) => s.id === assetId);
  const pumpState = pump ? derived.pumpStates[pump.id] : undefined;
  const sumpState = sump ? world.sumps[sump.id] : undefined;
  const pipe = pump ? effectivePipe(mine, scenarioInputs, pump.sumpId, world.sumps) : undefined;

  const pumpOption = useMemo<EChartsOption | null>(() => {
    if (!pump || !pipe || !Number.isFinite(pipe.staticHeadM) || pipe.diameterM <= 0) return null;
    const samples = curveSamples([curveFor(pump, scenarioInputs)], pipe, pump.ratedFlowM3h * 1.4);
    const duty = pumpState?.hydraulic?.status === 'solved' ? [pumpState.flowM3h, pumpState.hydraulic.headM] : null;
    const maxFlow = Math.max(10, ...samples.map((p) => p.flowM3h), duty?.[0] ?? 0) * 1.08;
    const maxHead = Math.max(10, ...samples.map((p) => Math.max(p.pumpHeadM, p.systemHeadM)), duty?.[1] ?? 0) * 1.12;
    return {
      animationDuration: 240,
      tooltip: { trigger: 'axis', axisPointer: { type: 'cross', label: { backgroundColor: '#29353D', color: '#EAF0F2' } }, backgroundColor: '#101418', borderColor: '#42535C', textStyle: { color: '#EAF0F2', fontSize: 11 } },
      legend: { top: 0, left: 'center', itemGap: 12, icon: 'roundRect', textStyle: { color: '#EAF0F2', fontSize: 10 } },
      grid: { left: 46, right: 12, top: 30, bottom: 40 },
      xAxis: { type: 'value', name: 'Q (m³/h)', nameLocation: 'middle', nameGap: 26, min: 0, max: maxFlow, axisLine: { lineStyle: { color: '#34434B' } }, axisLabel: { color: '#AAB5BC', fontSize: 10, fontFamily: 'IBM Plex Mono, monospace' }, splitLine: { lineStyle: { color: '#29353D' } } },
      yAxis: { type: 'value', name: 'H (m)', nameLocation: 'middle', nameGap: 36, min: 0, max: maxHead, axisLine: { lineStyle: { color: '#34434B' } }, axisLabel: { color: '#AAB5BC', fontSize: 10, fontFamily: 'IBM Plex Mono, monospace' }, splitLine: { lineStyle: { color: '#29353D' } } },
      series: [
        { name: `${pump.name} curve`, type: 'line', smooth: 0.2, showSymbol: false, data: samples.map((p) => [p.flowM3h, p.pumpHeadM]), lineStyle: { color: CHART_COLORS.cyan, width: 3 }, areaStyle: { color: CHART_COLORS.cyan, opacity: 0.16 }, z: 2,
          ...(pump.bestEfficiencyFlowM3h ? [{ markArea: { silent: true, itemStyle: { color: 'rgba(167,139,250,0.13)' }, label: { show: true, formatter: 'Efficient band (configured)', color: '#C4B5FD', fontSize: 9, position: 'insideTop' as const }, data: [[{ xAxis: pump.bestEfficiencyFlowM3h * (pump.bepBandLowRatio ?? 0.7) }, { xAxis: pump.bestEfficiencyFlowM3h * (pump.bepBandHighRatio ?? 1.2) }]] } }] : []) },
        { name: 'System curve', type: 'line', smooth: 0.2, showSymbol: false, data: samples.map((p) => [p.flowM3h, p.systemHeadM]), lineStyle: { color: CHART_COLORS.amber, width: 2.5, type: 'dashed' }, z: 2 },
        ...(duty ? [{ name: 'Duty point', type: 'scatter' as const, data: [duty], symbol: 'circle', symbolSize: 12, itemStyle: { color: CHART_COLORS.green, borderColor: '#EAF0F2', borderWidth: 2 }, label: { show: true, position: 'top' as const, distance: 8, color: '#EAF0F2', fontSize: 10, formatter: () => `${duty[0].toFixed(1)} m³/h · ${duty[1].toFixed(1)} m${bepBandStatus(pump, duty[0]) === 'inside' || bepBandStatus(pump, duty[0]) === 'unconfigured' ? '' : ' · OFF-BEP'}` }, z: 10 }] : []),
      ],
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [assetId, pump?.id, pumpState?.hydraulic?.status, pumpState?.flowM3h]);

  const sumpOption = useMemo<EChartsOption | null>(() => {
    if (!sump || !sumpState) return null;
    const geometry = effectiveSump(sump, scenarioInputs);
    const points = geometry.stageStorage && geometry.stageStorage.length > 1
      ? geometry.stageStorage.map((p) => [p.volumeM3, p.levelM])
      : [[0, 0], [geometry.capacityM3, geometry.capacityM3 / Math.max(1, geometry.areaM2)]];
    const point: [number, number] = [sumpState.volumeM3, sumpState.levelM];
    return {
      animationDuration: 240,
      tooltip: { trigger: 'axis', axisPointer: { type: 'cross', label: { backgroundColor: '#29353D', color: '#EAF0F2' } }, backgroundColor: '#101418', borderColor: '#42535C', textStyle: { color: '#EAF0F2', fontSize: 11 } },
      legend: { top: 0, left: 'center', itemGap: 12, icon: 'roundRect', textStyle: { color: '#EAF0F2', fontSize: 10 } },
      grid: { left: 46, right: 12, top: 30, bottom: 40 },
      xAxis: { type: 'value', name: 'Volume (m³)', nameLocation: 'middle', nameGap: 26, min: 0, axisLine: { lineStyle: { color: '#34434B' } }, axisLabel: { color: '#AAB5BC', fontSize: 10, fontFamily: 'IBM Plex Mono, monospace' }, splitLine: { lineStyle: { color: '#29353D' } } },
      yAxis: { type: 'value', name: 'Level (m)', nameLocation: 'middle', nameGap: 36, min: 0, axisLine: { lineStyle: { color: '#34434B' } }, axisLabel: { color: '#AAB5BC', fontSize: 10, fontFamily: 'IBM Plex Mono, monospace' }, splitLine: { lineStyle: { color: '#29353D' } } },
      series: [
        { name: 'Stage–storage', type: 'line', smooth: false, showSymbol: false, data: points, lineStyle: { color: CHART_COLORS.cyan, width: 3 }, areaStyle: { color: CHART_COLORS.cyan, opacity: 0.16 }, z: 2 },
        { name: 'Operating point', type: 'scatter', data: [point], symbol: 'circle', symbolSize: 12, itemStyle: { color: sumpState.breach ? CHART_COLORS.red : CHART_COLORS.green, borderColor: '#EAF0F2', borderWidth: 2 }, label: { show: true, position: 'top' as const, distance: 8, color: '#EAF0F2', fontSize: 10, formatter: () => `${sumpState.volumeM3.toFixed(0)} m³ · ${sumpState.levelM.toFixed(2)} m` }, z: 10,
          markLine: { silent: true, symbol: 'none' as const, label: { color: '#AAB5BC', fontSize: 9, position: 'insideEndTop' as const, formatter: '{b}' }, lineStyle: { width: 1.5, type: 'dashed' as const }, data: sump.thresholds.map((t) => ({ yAxis: t.levelM, name: t.label, lineStyle: { color: SEVERITY_COLOR[t.severity], type: 'dashed' as const, width: 1.5 }, label: { color: SEVERITY_COLOR[t.severity] } })) } },
      ],
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [assetId, sump?.id, sumpState?.volumeM3, sumpState?.levelM]);

  const perfOption = useMemo<EChartsOption | null>(() => {
    if (!pump || !pumpState) return null;
    const flowPct = pump.ratedFlowM3h > 0 ? (pumpState.flowM3h / pump.ratedFlowM3h) * 100 : null;
    const powerPct = pump.powerRequiredKw > 0 ? (pumpState.powerKw / pump.powerRequiredKw) * 100 : null;
    const effPct = pumpState.hydraulic?.status === 'solved' && pump.efficiency > 0 ? (pumpState.hydraulic.efficiency / pump.efficiency) * 100 : null;
    const values = [flowPct, powerPct, effPct].map((v) => (v == null ? null : Number(v.toFixed(1))));
    const maxY = Math.max(100, ...values.map((v) => v ?? 0)) * 1.18;
    return {
      animationDuration: 240,
      tooltip: { trigger: 'item', backgroundColor: '#101418', borderColor: '#42535C', textStyle: { color: '#EAF0F2', fontSize: 11 }, formatter: (p: unknown) => { const d = p as { name: string; value: number | null }; return `${d.name}<br/><b>${d.value == null ? 'not available (no solved duty)' : `${d.value}% of rated`}</b>`; } },
      grid: { left: 40, right: 12, top: 18, bottom: 30 },
      xAxis: { type: 'category' as const, data: ['Flow vs rated', 'Power vs required', 'Efficiency vs rated'], axisLabel: { color: '#AAB5BC', fontSize: 9, fontFamily: 'IBM Plex Mono, monospace', interval: 0, overflow: 'truncate' as const, width: 84 }, axisLine: { lineStyle: { color: '#34434B' } }, splitLine: { show: false } },
      yAxis: { type: 'value' as const, max: maxY, name: '%', nameTextStyle: { color: '#AAB5BC', fontSize: 10 }, axisLabel: { color: '#AAB5BC', fontSize: 10, fontFamily: 'IBM Plex Mono, monospace', formatter: '{value}%' }, splitLine: { lineStyle: { color: '#29353D' } } },
      series: [
        {
          name: 'Performance',
          type: 'bar' as const,
          barMaxWidth: 34,
          data: values.map((v, i) => ({ value: v, itemStyle: { color: ['#20D6E8', '#22C55E', '#A78BFA'][i] } })),
          label: { show: true, position: 'top' as const, color: '#EAF0F2', fontSize: 10, fontFamily: 'IBM Plex Mono, monospace', formatter: (p: unknown) => { const d = p as { value: number | null }; return d.value == null ? '—' : `${d.value}%`; } },
        },
      ],
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [assetId, pump?.id, pumpState?.flowM3h, pumpState?.powerKw, pumpState?.hydraulic?.status, pumpState?.hydraulic?.efficiency]);

  if (pump) {
    return (
      <div>
        <div className="label-micro mb-1.5">Pump curve — {pump.name}</div>
        {pumpOption ? <EChart option={pumpOption} height={large ? 360 : 220} /> : <NoDataState title="No configured discharge pipe" detail="This pump station has no configured discharge pipe in the mine definition, so no system curve can be drawn. Configure the sump discharge pipe in site configuration." />}
        {perfOption && (
          <div className="mt-3">
            <div className="label-micro mb-1.5">Performance vs rated — current step</div>
            <EChart option={perfOption} height={large ? 190 : 150} />
            <p className="mt-1 text-[10px] leading-relaxed text-ink-500">Modelled snapshot ratios. Efficiency shows “—” unless the hydraulic duty solved this step.</p>
          </div>
        )}
      </div>
    );
  }
  if (sump) {
    return (
      <div>
        <div className="label-micro mb-1.5">Stage–storage — {sump.name}</div>
        {sumpOption ? <EChart option={sumpOption} height={large ? 360 : 220} /> : <NoDataState title="No sump state" detail="This sump has no displayed state in the current world." />}
      </div>
    );
  }
  return null;
}
