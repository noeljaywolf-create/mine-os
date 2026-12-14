import { useMemo } from 'react';
import type { EChartsOption } from 'echarts';
import { useActiveScenario, useDerived, useDisplayWorld } from '../store/hooks';
import { useMineStore } from '../store/mineStore';
import { EChart, CHART_COLORS } from './EChart';
import { SEVERITY_COLOR } from './charts';
import { NoDataState } from './NoDataState';
import { curveSamples, effectivePipe, type CurvePump } from '../simulation/hydraulics';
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
export function AssetGraph({ assetId }: { assetId: string }) {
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
        { name: `${pump.name} curve`, type: 'line', smooth: 0.2, showSymbol: false, data: samples.map((p) => [p.flowM3h, p.pumpHeadM]), lineStyle: { color: CHART_COLORS.cyan, width: 3 }, areaStyle: { color: CHART_COLORS.cyan, opacity: 0.16 }, z: 2 },
        { name: 'System curve', type: 'line', smooth: 0.2, showSymbol: false, data: samples.map((p) => [p.flowM3h, p.systemHeadM]), lineStyle: { color: CHART_COLORS.amber, width: 2.5, type: 'dashed' }, z: 2 },
        ...(duty ? [{ name: 'Duty point', type: 'scatter' as const, data: [duty], symbol: 'circle', symbolSize: 12, itemStyle: { color: CHART_COLORS.green, borderColor: '#EAF0F2', borderWidth: 2 }, label: { show: true, position: 'top' as const, distance: 8, color: '#EAF0F2', fontSize: 10, formatter: () => `${duty[0].toFixed(1)} m³/h · ${duty[1].toFixed(1)} m` }, z: 10 }] : []),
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

  if (pump) {
    return (
      <div>
        <div className="label-micro mb-1.5">Pump curve — {pump.name}</div>
        {pumpOption ? <EChart option={pumpOption} height={220} /> : <NoDataState title="No configured discharge pipe" detail="This pump station has no configured discharge pipe in the mine definition, so no system curve can be drawn. Configure the sump discharge pipe in site configuration." />}
      </div>
    );
  }
  if (sump) {
    return (
      <div>
        <div className="label-micro mb-1.5">Stage–storage — {sump.name}</div>
        {sumpOption ? <EChart option={sumpOption} height={220} /> : <NoDataState title="No sump state" detail="This sump has no displayed state in the current world." />}
      </div>
    );
  }
  return null;
}
