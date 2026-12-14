import { useMemo } from 'react';
import {
  Background,
  BackgroundVariant,
  Controls,
  Handle,
  Position,
  ReactFlow,
  type Edge,
  type Node,
  type NodeProps,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { useMineStore } from '../store/mineStore';
import { useDerived } from '../store/hooks';
import type { AssetId, AssetStatus, IndustrialSystem } from '../domain/types';
import { cx, toneForStatus, toneText } from '../design-system';

type AssetNodeData = {
  label: string;
  tag: string;
  kind: string;
  status: AssetStatus;
  impact: number;
  selected: boolean;
  dimmed: boolean;
  root: boolean;
};

type AssetNode = Node<AssetNodeData, 'asset'>;

const STATUS_STROKE: Record<AssetStatus, string> = {
  operational: '#22C55E',
  degraded: '#C6B99D',
  failed: '#EF4444',
  blocked: '#EF4444',
  exposed: '#C6B99D',
  standby: '#20D6E8',
  offline: '#71828C',
};

const STATUS_FILL: Record<AssetStatus, string> = {
  operational: '#10241A',
  degraded: '#2A2519',
  failed: '#33161a',
  blocked: '#33161a',
  exposed: '#2A2519',
  standby: '#0C262B',
  offline: '#222C33',
};

function AssetNodeView({ data }: NodeProps<AssetNode>) {
  return (
    <div
      className={cx(
        'min-h-[112px] w-[212px] rounded-md border bg-ink-850 px-3 py-2 shadow-panel transition-opacity',
        data.selected ? 'ring-1 ring-signal-cyanBright' : '',
        data.dimmed ? 'opacity-60' : 'opacity-100',
      )}
      style={{ borderColor: STATUS_STROKE[data.status], background: STATUS_FILL[data.status] }}
    >
      <Handle type="target" position={Position.Left} isConnectable={false} style={{ opacity: 0 }} />
      <Handle type="source" position={Position.Right} isConnectable={false} style={{ opacity: 0 }} />
      <div className="flex items-center justify-between gap-1">
        <span className="font-mono text-[9px] uppercase tracking-[0.14em] text-ink-400">{data.kind}</span>
        {data.root && <span className="h-1.5 w-1.5 rounded-full bg-signal-red animate-pulse-soft" />}
      </div>
      <div className="mt-1 break-words text-xs leading-4 text-ink-50">{data.label}</div>
      <div className="mt-1 flex items-center justify-between gap-1">
        <span className="num truncate text-[9px] text-ink-400">{data.tag}</span>
        <span className={cx('num text-[9px]', toneText(toneForStatus(data.status)))}>
          {(data.impact * 100).toFixed(0)}%
        </span>
      </div>
      <div className="mt-1 h-[2px] w-full overflow-hidden rounded-full bg-ink-700">
        <div className="h-full" style={{ width: `${Math.min(100, data.impact * 100)}%`, background: STATUS_STROKE[data.status] }} />
      </div>
    </div>
  );
}

const nodeTypes = { asset: AssetNodeView };

export function DependencyGraph({
  systems,
  height = 460,
  selectedId,
  onSelect,
  focusId,
  showSensors = true,
  className,
}: {
  systems?: IndustrialSystem[];
  height?: number;
  selectedId?: AssetId | null;
  onSelect?: (assetId: AssetId) => void;
  focusId?: AssetId | null;
  showSensors?: boolean;
  className?: string;
}) {
  const mine = useMineStore((s) => s.mine);
  const derived = useDerived();
  const selection = useMineStore((s) => s.selection.assetId);
  const selectAsset = useMineStore((s) => s.selectAsset);

  const activeId = selectedId ?? selection;

  const { nodes, edges } = useMemo(() => {
    const visible = mine.assets.filter((asset) => {
      if (!showSensors && asset.kind === 'sensor') return false;
      if (systems && systems.length > 0 && !systems.includes(asset.system)) return false;
      return true;
    });
    const visibleIds = new Set(visible.map((asset) => asset.id));

    const rootIds = new Set(
      Object.values(derived.assetStates)
        .filter((state) => state.status === 'failed' || state.status === 'blocked')
        .flatMap((state) => state.causedBy),
    );

    const dimmed = new Set<AssetId>();
    if (focusId) {
      dimmed.add(focusId);
      for (const id of mine.assets.map((a) => a.id)) {
        if (id !== focusId) dimmed.add(id);
      }
      dimmed.delete(focusId);
      derived.assetStates[focusId]?.exposes.forEach((id) => dimmed.delete(id));
      const deps = mine.dependencies.filter((d) => d.to === focusId).map((d) => d.from);
      deps.forEach((id) => dimmed.delete(id));
    }

    // Presentation lanes are independent of surveyed/geographic coordinates.
    // Reserve positions using all assets so filters do not reshuffle the graph.
    const routeIds = new Set(mine.materialHandling?.routes.map(r => r.id));
    const laneFor = (asset: (typeof mine.assets)[number]) => {
      if (routeIds.has(asset.id)) return 4;
      if (mine.materialHandling?.hoistId && asset.id === mine.materialHandling.hoistId) return 5;
      return ({ feeder: 0, pump: 1, sump: 2, zone: 3, plant: 6, sensor: 7, level: 0, infrastructure: 6 } as const)[asset.kind];
    };
    const rows = Array<number>(8).fill(0);
    const positions = new Map(mine.assets.map(asset => {
      const lane = laneFor(asset);
      return [asset.id, { x: lane * 320, y: rows[lane]++ * 160 }];
    }));
    const flowNodes: AssetNode[] = visible.map((asset) => {
      const state = derived.assetStates[asset.id];
      return {
        id: asset.id,
        type: 'asset' as const,
        position: positions.get(asset.id) ?? { x: 0, y: 0 },
        sourcePosition: Position.Right,
        targetPosition: Position.Left,
        data: {
          label: asset.name,
          tag: asset.tag,
          kind: asset.kind,
          status: state?.status ?? 'operational',
          impact: state?.effectiveness ?? 1,
          selected: activeId === asset.id,
          dimmed: dimmed.size > 0 && dimmed.has(asset.id),
          root: rootIds.has(asset.id) && (state?.status === 'failed' || state?.status === 'blocked'),
        },
        draggable: false,
        selectable: false,
      };
    });

    const flowEdges: Edge[] = mine.dependencies
      .filter((dep) => visibleIds.has(dep.from) && visibleIds.has(dep.to))
      .map((dep) => {
        const sourceState = derived.assetStates[dep.from];
        const targetState = derived.assetStates[dep.to];
        const failed = sourceState?.status === 'failed' || sourceState?.status === 'blocked';
        const degraded = sourceState?.status === 'degraded' || targetState?.status === 'degraded';
        const color = failed ? '#EF4444' : degraded ? '#C6B99D' : dep.criticality >= 4 ? '#AAB5BC' : '#71828C';
        const related = !focusId || dep.from === focusId || dep.to === focusId;
        return {
          id: dep.id,
          source: dep.from,
          target: dep.to,
          type: 'smoothstep',
          animated: failed,
          style: {
            stroke: color,
            strokeWidth: dep.criticality >= 4 ? 2 : 1.5,
            opacity: related ? (failed ? 1 : 0.9) : 0.35,
          },
          markerEnd: { type: 'arrowclosed' as const, width: 10, height: 10, color },
        };
      });

    return { nodes: flowNodes, edges: flowEdges };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mine, derived, systems, activeId, focusId, showSensors]);

  return (
    <div className={cx('relative min-w-0 overflow-hidden', className)} style={{ height }}>
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        fitView
        fitViewOptions={{ padding: 0.18, minZoom: 0.05, maxZoom: 1.1 }}
        minZoom={0.05}
        maxZoom={1.6}
        proOptions={{ hideAttribution: true }}
        nodesDraggable={false}
        nodesConnectable={false}
        elementsSelectable={false}
        onNodeClick={(_, node) => {
          selectAsset({ assetId: node.id });
          onSelect?.(node.id);
        }}
        className="bg-ink-950"
      >
        <Background variant={BackgroundVariant.Dots} gap={22} size={1} color="#34434B" />
        <Controls showInteractive={false} position="bottom-right" />
      </ReactFlow>
      <div className="pointer-events-none absolute left-2 top-2 rounded-[2px] border border-ink-600 bg-ink-900 px-2 py-1">
        <span className="label-micro text-ink-400">Equipment connections · use + to zoom · not a mine survey</span>
      </div>
    </div>
  );
}
