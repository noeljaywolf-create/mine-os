import type { EChartsOption } from 'echarts';
import type { ForecastPoint, SumpSeverity, SumpThreshold } from '../domain/types';
import { CHART_COLORS, EChart, axisStyle, baseGrid, tooltipStyle } from './EChart';

/* -------------------------------------------------------------------------- */
/* Generic builders                                                           */
/* -------------------------------------------------------------------------- */

export function trendOption(args: {
  categories: Array<string | number>;
  series: Array<{ name: string; data: Array<number | null>; color: string; dashed?: boolean; area?: boolean; width?: number }>;
  yName?: string;
  yMin?: number;
  yMax?: number;
  markLines?: Array<{ y: number; label: string; color: string }>;
  legend?: boolean;
  xFormatter?: (value: number) => string;
}): EChartsOption {
  return {
    animationDuration: 240,
    grid: baseGrid({ top: args.legend ? 30 : 18, bottom: 26, left: 46, right: 16 }),
    legend: args.legend
      ? {
          top: 0,
          right: 0,
          itemWidth: 8,
          itemHeight: 8,
          icon: 'rect',
          textStyle: { color: CHART_COLORS.label, fontSize: 10 },
        }
      : undefined,
    tooltip: {
      trigger: 'axis',
      ...tooltipStyle(),
      axisPointer: { type: 'line', lineStyle: { color: '#71828C', width: 1.5 } },
    },
    xAxis: {
      type: 'category',
      data: args.categories,
      boundaryGap: false,
      ...axisStyle(),
      splitLine: { show: false },
      axisLabel: {
        color: CHART_COLORS.label,
        fontSize: 10,
        fontFamily: 'IBM Plex Mono, Consolas, monospace',
        formatter: args.xFormatter ? (value: number | string) => args.xFormatter!(Number(value)) : undefined,
      },
    },
    yAxis: {
      type: 'value',
      name: args.yName,
      nameTextStyle: { color: CHART_COLORS.label, fontSize: 10 },
      min: args.yMin,
      max: args.yMax,
      scale: args.yMin === undefined,
      ...axisStyle(),
    },
    series: args.series.map((series) => ({
      name: series.name,
      type: 'line' as const,
      data: series.data,
      symbol: 'none',
      smooth: false,
      lineStyle: {
        color: series.color,
        width: series.width ?? 2.4,
        type: series.dashed ? ('dashed' as const) : ('solid' as const),
      },
      itemStyle: { color: series.color },
      areaStyle: series.area ? { color: series.color, opacity: 0.25 } : undefined,
      markLine: series === args.series[0] && args.markLines
        ? {
            silent: true,
            symbol: 'none',
            label: {
              color: CHART_COLORS.label,
              fontSize: 9,
              formatter: '{b}',
              position: 'insideEndTop',
            },
            lineStyle: { width: 1, type: 'dashed' as const },
            data: args.markLines.map((line) => ({
              yAxis: line.y,
              name: line.label,
              lineStyle: { color: line.color, type: 'dashed' as const },
              label: { color: line.color },
            })),
          }
        : undefined,
    })),
  };
}

export function barOption(args: {
  categories: string[];
  series: Array<{ name: string; data: number[]; color: string }>;
  yName?: string;
  horizontal?: boolean;
  stacked?: boolean;
  legend?: boolean;
  max?: number;
}): EChartsOption {
  const categoryAxis = {
    type: 'category' as const,
    data: args.categories,
    ...axisStyle(),
    splitLine: { show: false },
    axisLabel: {
      color: CHART_COLORS.label,
      fontSize: 10,
      fontFamily: 'IBM Plex Mono, Consolas, monospace',
      interval: 0,
      overflow: 'truncate' as const,
      width: 92,
    },
  };
  const valueAxis = {
    type: 'value' as const,
    name: args.yName,
    max: args.max,
    nameTextStyle: { color: CHART_COLORS.label, fontSize: 10 },
    ...axisStyle(),
  };
  return {
    animationDuration: 240,
    grid: baseGrid({ top: args.legend ? 30 : 16, left: args.horizontal ? 96 : 46, right: 18, bottom: 28 }),
    legend: args.legend
      ? { top: 0, right: 0, itemWidth: 8, itemHeight: 8, icon: 'rect', textStyle: { color: CHART_COLORS.label, fontSize: 10 } }
      : undefined,
    tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' }, ...tooltipStyle() },
    xAxis: args.horizontal ? valueAxis : categoryAxis,
    yAxis: args.horizontal ? categoryAxis : valueAxis,
    series: args.series.map((series) => ({
      name: series.name,
      type: 'bar' as const,
      stack: args.stacked ? 'total' : undefined,
      data: series.data,
      barMaxWidth: 22,
      itemStyle: { color: series.color },
      emphasis: { itemStyle: { opacity: 1 } },
    })),
  };
}

export const SEVERITY_COLOR: Record<SumpSeverity, string> = {
  advisory: CHART_COLORS.cyan,
  warning: CHART_COLORS.amber,
  critical: CHART_COLORS.red,
};

export function forecastOption(args: {
  points: ForecastPoint[];
  thresholds: SumpThreshold[];
  horizonHours?: number;
  showBand?: boolean;
  color?: string;
}): EChartsOption {
  const categories = args.points.map((p) => p.tSec / 3600);
  const level = args.points.map((p) => Number(p.levelM.toFixed(3)));
  const low = args.points.map((p) => Number(p.levelLowM.toFixed(3)));
  const high = args.points.map((p) => Number(p.levelHighM.toFixed(3)));
  const band = high.map((h, i) => Number((h - low[i]).toFixed(3)));
  const color = args.color ?? CHART_COLORS.cyan;

  return {
    animationDuration: 240,
    grid: baseGrid({ top: 22, left: 46, right: 18, bottom: 30 }),
    tooltip: {
      trigger: 'axis',
      ...tooltipStyle(),
      formatter: (params: unknown) => {
        const list = params as Array<{ dataIndex: number }>;
        const index = list[0]?.dataIndex ?? 0;
        const point = args.points[index];
        if (!point) return '';
        return [
          `<div style="font-family:monospace;font-size:10px;color:#AAB5BC">T+${(point.tSec / 3600).toFixed(2)} h</div>`,
          `<div style="margin-top:4px">Level <b>${point.levelM.toFixed(2)} m</b></div>`,
          `<div>Band ${point.levelLowM.toFixed(2)} – ${point.levelHighM.toFixed(2)} m</div>`,
          `<div>In ${point.inflowM3h.toFixed(0)} / Out ${point.outflowM3h.toFixed(0)} m³/h</div>`,
        ].join('');
      },
    },
    xAxis: {
      type: 'category',
      data: categories,
      boundaryGap: false,
      ...axisStyle(),
      splitLine: { show: false },
      axisLabel: {
        color: CHART_COLORS.label,
        fontSize: 10,
        fontFamily: 'IBM Plex Mono, Consolas, monospace',
        formatter: (value: number | string) => `${Number(value).toFixed(0)}h`,
      },
    },
    yAxis: {
      type: 'value',
      name: 'm',
      nameTextStyle: { color: CHART_COLORS.label, fontSize: 10 },
      scale: true,
      ...axisStyle(),
    },
    series: [
      {
        name: 'band-base',
        type: 'line',
        data: low,
        stack: 'band',
        symbol: 'none',
        lineStyle: { opacity: 0 },
        areaStyle: { opacity: 0 },
        silent: true,
        z: 1,
      },
      {
        name: 'uncertainty',
        type: 'line',
        data: band,
        stack: 'band',
        symbol: 'none',
        lineStyle: { opacity: 0 },
        areaStyle: { color, opacity: args.showBand === false ? 0 : 0.3 },
        silent: true,
        z: 1,
      },
      {
        name: 'pessimistic',
        type: 'line',
        data: high,
        symbol: 'none',
        lineStyle: { color, width: 1.8, type: 'dashed', opacity: 1 },
        z: 2,
      },
      {
        name: 'central',
        type: 'line',
        data: level,
        symbol: 'none',
        lineStyle: { color, width: 2.8 },
        areaStyle: { color, opacity: 0.2 },
        z: 3,
        markLine: {
          silent: true,
          symbol: 'none',
          label: { color: CHART_COLORS.label, fontSize: 9, position: 'insideEndTop', formatter: '{b}' },
          data: args.thresholds.map((threshold) => ({
            yAxis: threshold.levelM,
            name: threshold.label,
            lineStyle: { color: SEVERITY_COLOR[threshold.severity], type: 'dashed', width: 1 },
            label: { color: SEVERITY_COLOR[threshold.severity] },
          })),
        },
      },
    ],
  };
}

export function gaugeOption(args: {
  value: number;
  max: number;
  label: string;
  unit: string;
  color: string;
  thresholds?: Array<{ value: number; color: string }>;
}): EChartsOption {
  return {
    animationDuration: 300,
    series: [
      {
        type: 'gauge',
        startAngle: 210,
        endAngle: -30,
        min: 0,
        max: args.max,
        progress: { show: true, width: 6, itemStyle: { color: args.color } },
        axisLine: {
          lineStyle: {
            width: 6,
            color: (args.thresholds ?? [{ value: args.max, color: '#34434B' }]).map((t) => [t.value / args.max, t.color]),
          },
        },
        pointer: { show: false },
        axisTick: { show: false },
        splitLine: { show: false },
        axisLabel: { show: false },
        anchor: { show: false },
        title: {
          show: true,
          offsetCenter: [0, '32%'],
          color: CHART_COLORS.label,
          fontSize: 9,
          fontFamily: 'IBM Plex Mono, Consolas, monospace',
        },
        detail: {
          valueAnimation: true,
          offsetCenter: [0, '-2%'],
          color: CHART_COLORS.text,
          fontSize: 20,
          fontFamily: 'IBM Plex Mono, Consolas, monospace',
          formatter: (value: number) => `${value.toFixed(0)}`,
        },
        data: [{ value: args.value, name: `${args.label} · ${args.unit}` }],
      },
    ],
  };
}

export function heatmapOption(args: {
  xLabels: string[];
  yLabels: string[];
  data: Array<[number, number, number]>;
  max: number;
  unit: string;
}): EChartsOption {
  return {
    animationDuration: 240,
    grid: { top: 10, bottom: 40, left: 92, right: 20 },
    tooltip: {
      ...tooltipStyle(),
      formatter: (params: unknown) => {
        const p = params as { value: [number, number, number] };
        return `${args.yLabels[p.value[1]]} · ${args.xLabels[p.value[0]]}<br/><b>${p.value[2].toFixed(2)} ${args.unit}</b>`;
      },
    },
    xAxis: {
      type: 'category',
      data: args.xLabels,
      ...axisStyle(),
      splitLine: { show: false },
      axisLabel: { color: CHART_COLORS.label, fontSize: 10, fontFamily: 'IBM Plex Mono, monospace' },
    },
    yAxis: {
      type: 'category',
      data: args.yLabels,
      ...axisStyle(),
      splitLine: { show: false },
      axisLabel: { color: CHART_COLORS.label, fontSize: 10 },
    },
    visualMap: {
      min: 0,
      max: args.max,
      calculable: false,
      orient: 'horizontal',
      left: 'center',
      bottom: 0,
      itemWidth: 10,
      itemHeight: 80,
      textStyle: { color: CHART_COLORS.label, fontSize: 9 },
      inRange: { color: ['#222C33', '#29353D', '#20D6E8', '#22C55E', '#C6B99D', '#EF4444'] },
    },
    series: [
      {
        type: 'heatmap',
        data: args.data,
        itemStyle: { borderColor: '#101418', borderWidth: 1 },
        emphasis: { itemStyle: { borderColor: '#EAF0F2', borderWidth: 1 } },
      },
    ],
  };
}

/* -------------------------------------------------------------------------- */
/* Wrappers                                                                   */
/* -------------------------------------------------------------------------- */

export function TrendChart(props: {
  categories: Array<string | number>;
  series: Array<{ name: string; data: Array<number | null>; color: string; dashed?: boolean; area?: boolean }>;
  yName?: string;
  yMin?: number;
  yMax?: number;
  markLines?: Array<{ y: number; label: string; color: string }>;
  legend?: boolean;
  height?: number;
  xFormatter?: (value: number) => string;
}) {
  const { height = 200, ...rest } = props;
  return <EChart option={trendOption(rest)} height={height} />;
}

export function ForecastChart(props: {
  points: ForecastPoint[];
  thresholds: SumpThreshold[];
  height?: number;
  color?: string;
  showBand?: boolean;
}) {
  return <div>
    <EChart option={forecastOption(props)} height={props.height ?? 220} />
    <p className="px-2 pb-2 text-xs leading-relaxed text-ink-300">Solid line: projected water level · Dashed upper line and shading, when shown: higher-inflow scenario range · Labeled horizontal lines: configured thresholds. Estimates are simulated, not probabilities.</p>
  </div>;
}

export function BarChart(props: {
  categories: string[];
  series: Array<{ name: string; data: number[]; color: string }>;
  yName?: string;
  horizontal?: boolean;
  stacked?: boolean;
  legend?: boolean;
  max?: number;
  height?: number;
}) {
  const { height = 200, ...rest } = props;
  return <EChart option={barOption(rest)} height={height} />;
}

export function Gauge(props: {
  value: number;
  max: number;
  label: string;
  unit: string;
  color: string;
  thresholds?: Array<{ value: number; color: string }>;
  height?: number;
}) {
  const { height = 140, ...rest } = props;
  return <EChart option={gaugeOption(rest)} height={height} />;
}

export function Heatmap(props: {
  xLabels: string[];
  yLabels: string[];
  data: Array<[number, number, number]>;
  max: number;
  unit: string;
  height?: number;
}) {
  return <EChart option={heatmapOption(props)} height={props.height ?? 220} />;
}

export function pieOption(args: {
  data: Array<{ name: string; value: number; color: string }>;
  unit?: string;
  donut?: boolean;
}): EChartsOption {
  const total = args.data.reduce((sum, d) => sum + Math.max(0, d.value), 0);
  return {
    animationDuration: 240,
    tooltip: {
      trigger: 'item',
      ...tooltipStyle(),
      formatter: (params: unknown) => {
        const p = params as { name: string; value: number; percent: number };
        return `${p.name}<br/><b>${p.value.toLocaleString()}${args.unit ?? ''}</b> · ${p.percent.toFixed(1)}%`;
      },
    },
    legend: {
      bottom: 0,
      left: 'center',
      type: 'scroll',
      itemWidth: 10,
      itemHeight: 10,
      icon: 'circle',
      textStyle: { color: CHART_COLORS.label, fontSize: 10 },
    },
    series: [
      {
        type: 'pie',
        radius: args.donut === false ? '68%' : ['48%', '70%'],
        center: ['50%', '44%'],
        avoidLabelOverlap: true,
        itemStyle: { borderColor: '#101418', borderWidth: 2 },
        label: {
          color: CHART_COLORS.label,
          fontSize: 10,
          fontFamily: 'IBM Plex Mono, monospace',
          formatter: (params: unknown) => {
            const p = params as { percent: number };
            return `${p.percent.toFixed(0)}%`;
          },
        },
        emphasis: { label: { fontSize: 12, fontWeight: 'bold' as const } },
        data: args.data.filter((d) => d.value > 0).map((d) => ({ name: d.name, value: Math.max(0, d.value), itemStyle: { color: d.color } })),
      },
    ],
    graphic: total === 0
      ? [{ type: 'text', left: 'center', top: 'middle', style: { text: 'No data', fill: CHART_COLORS.label, fontSize: 12 } }]
      : undefined,
  };
}

/** Donut/pie share chart for at-a-glance analysis panels. */
export function PieChart(props: {
  data: Array<{ name: string; value: number; color: string }>;
  unit?: string;
  donut?: boolean;
  height?: number;
}) {
  const { height = 210, ...rest } = props;
  return <EChart option={pieOption(rest)} height={height} />;
}

export function histogramOption(args: {
  values: number[];
  bins?: number;
  unit?: string;
  color?: string;
}): EChartsOption {
  const bins = Math.max(2, Math.min(12, args.bins ?? 6));
  const finite = args.values.filter((v) => Number.isFinite(v));
  if (!finite.length) {
    return {
      animationDuration: 240,
      graphic: [{ type: 'text', left: 'center', top: 'middle', style: { text: 'No data', fill: CHART_COLORS.label, fontSize: 12 } }],
      series: [{ type: 'bar', data: [] }],
    };
  }
  const lo = Math.min(...finite);
  const hi = Math.max(...finite);
  const span = hi - lo || Math.abs(hi) || 1;
  const width = span / bins;
  const counts = new Array<number>(bins).fill(0);
  for (const v of finite) {
    const idx = Math.min(bins - 1, Math.floor((v - lo) / width));
    counts[idx] += 1;
  }
  const categories = counts.map((_, i) => `${(lo + i * width).toFixed(2)}–${(lo + (i + 1) * width).toFixed(2)}`);
  return {
    animationDuration: 240,
    grid: baseGrid({ top: 18, bottom: 34, left: 40, right: 14 }),
    tooltip: { trigger: 'item', ...tooltipStyle(), formatter: (p: unknown) => { const d = p as { name: string; value: number }; return `${d.name}${args.unit ?? ''}<br/><b>${d.value}</b> item(s)`; } },
    xAxis: {
      type: 'category',
      data: categories,
      ...axisStyle(),
      splitLine: { show: false },
      axisLabel: { color: CHART_COLORS.label, fontSize: 9, fontFamily: 'IBM Plex Mono, monospace', interval: 0, rotate: 0, overflow: 'truncate' as const, width: 72 },
    },
    yAxis: {
      type: 'value',
      name: 'count',
      nameTextStyle: { color: CHART_COLORS.label, fontSize: 10 },
      minInterval: 1,
      ...axisStyle(),
    },
    series: [
      {
        name: 'count',
        type: 'bar' as const,
        data: counts,
        barMaxWidth: 34,
        itemStyle: { color: args.color ?? CHART_COLORS.cyan },
        emphasis: { itemStyle: { opacity: 1 } },
      },
    ],
  };
}

/** Histogram of a numeric sample (counts per equal-width bin). */
export function HistogramChart(props: { values: number[]; bins?: number; unit?: string; color?: string; height?: number }) {
  const { height = 210, ...rest } = props;
  return <EChart option={histogramOption(rest)} height={height} />;
}

export { CHART_COLORS };
