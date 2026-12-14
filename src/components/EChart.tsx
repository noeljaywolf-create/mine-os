import { useEffect, useRef } from 'react';
import * as echarts from 'echarts/core';
import { BarChart, GaugeChart, HeatmapChart, LineChart, PieChart, ScatterChart } from 'echarts/charts';
import {
  DataZoomComponent,
  GraphicComponent,
  GridComponent,
  LegendComponent,
  MarkAreaComponent,
  MarkLineComponent,
  MarkPointComponent,
  TooltipComponent,
  VisualMapComponent,
} from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';
import type { EChartsOption } from 'echarts';
import { cx } from '../design-system';

echarts.use([
  LineChart,
  BarChart,
  GaugeChart,
  HeatmapChart,
  PieChart,
  ScatterChart,
  GraphicComponent,
  GridComponent,
  TooltipComponent,
  LegendComponent,
  MarkLineComponent,
  MarkAreaComponent,
  MarkPointComponent,
  VisualMapComponent,
  DataZoomComponent,
  CanvasRenderer,
]);

export const CHART_COLORS = {
  grid: '#34434B',
  axis: '#71828C',
  label: '#AAB5BC',
  text: '#EAF0F2',
  blue: '#20D6E8',
  cyan: '#20D6E8',
  cyanBright: '#7AE7F5',
  green: '#22C55E',
  amber: '#C6B99D',
  red: '#EF4444',
  violet: '#A78BFA',
  teal: '#C6B99D',
};

export function baseGrid(overrides?: Partial<{ top: number; bottom: number; left: number; right: number }>) {
  return {
    top: overrides?.top ?? 18,
    bottom: overrides?.bottom ?? 26,
    left: overrides?.left ?? 44,
    right: overrides?.right ?? 14,
    containLabel: false,
  };
}

export function axisStyle() {
  return {
    axisLine: { lineStyle: { color: CHART_COLORS.grid } },
    axisTick: { show: false },
    axisLabel: { color: CHART_COLORS.label, fontSize: 10, fontFamily: 'IBM Plex Mono, Consolas, monospace' },
    splitLine: { lineStyle: { color: CHART_COLORS.grid, type: 'dashed' as const } },
  };
}

export function tooltipStyle() {
  return {
    backgroundColor: '#0B1220',
    borderColor: '#42535C',
    borderWidth: 1,
    padding: [8, 10] as [number, number],
    textStyle: { color: '#EAF0F2', fontSize: 11 },
    extraCssText: 'box-shadow: 0 18px 40px -20px rgba(0,0,0,0.9); border-radius: 2px;',
  };
}

export function EChart({
  option,
  height = 220,
  className,
  notMerge = true,
  onEvents,
}: {
  option: EChartsOption;
  height?: number | string;
  className?: string;
  notMerge?: boolean;
  onEvents?: Record<string, (params: unknown) => void>;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const chartRef = useRef<echarts.ECharts | null>(null);
  const eventsRef = useRef(onEvents);
  eventsRef.current = onEvents;

  useEffect(() => {
    if (!ref.current) return;
    const chart = echarts.init(ref.current, undefined, { renderer: 'canvas' });
    chartRef.current = chart;
    const observer = new ResizeObserver(() => chart.resize());
    observer.observe(ref.current);
    return () => {
      observer.disconnect();
      chart.dispose();
      chartRef.current = null;
    };
  }, []);

  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    chart.setOption(option, { notMerge });
    const handlers = eventsRef.current;
    if (handlers) {
      for (const [event, handler] of Object.entries(handlers)) chart.on(event, handler);
    }
    return () => {
      if (handlers) {
        for (const event of Object.keys(handlers)) chart.off(event);
      }
    };
  }, [option, notMerge]);

  return <div ref={ref} className={cx('w-full', className)} style={{ height }} role="img" />;
}
