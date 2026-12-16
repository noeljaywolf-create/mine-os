import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Zap } from 'lucide-react';
import { MODULE_BY_ID } from '../app/modules';
import { EngineeringBasis } from '../components/EngineeringBasis';
import { ModuleHeader, PanelTitle } from '../components/ModuleHeader';
import { BarChart, TrendChart } from '../components/charts';
import {
  Badge,
  Button,
  KeyValue,
  Metric,
  MetricCell,
  MetricGrid,
  Panel,
  TableShell,
  Td,
  Th,
  cx,
} from '../design-system';
import { useActiveScenario, useAnalytics, useAssumptions, useDerived, useDisplayWorld, useForecasts, useRun } from '../store/hooks';
import { backupEndurance } from '../simulation/plant';
import { useMineStore } from '../store/mineStore';

import { formatDurationHours, formatFlow, formatMoney, formatPower } from '../domain/units';

export function Energy() {
  const mine = useMineStore((s) => s.mine);
  const analytics = useAnalytics();
  const assumptions = useAssumptions();
  const derived = useDerived();
  const forecasts = useForecasts();
  const run = useRun();
  const controlFeederStatus = useMineStore((s) => s.controlFeederStatus);
  const controlSourceDevice = useMineStore((s) => s.controlSourceDevice);
  const controlAccess = useMineStore((s) => s.controlAccess);
  const deviceSuffix = controlAccess === 'read-control' ? ' via gateway' : ' (simulated)';
  const selectAsset = useMineStore((s) => s.selectAsset);
  const scenario = useActiveScenario();
  const world = useDisplayWorld();
  const pilot = useMineStore((s) => s.pilot);
  const applyOverrides = useMineStore((s) => s.applyEngineeringOverrides);

  const powerSensors = mine.sensors.filter((sensor) => sensor.kind === 'power');
  const historyLength = Math.min(...powerSensors.map((sensor) => (run.telemetry[sensor.id] ?? []).length));
  const categories =
    Number.isFinite(historyLength) && historyLength > 0
      ? (run.telemetry[powerSensors[0]?.id ?? ''] ?? []).slice(-historyLength).map((point) => Number((point.simSec / 3600).toFixed(2)))
      : [];
  const loadSeries = categories.map((_, index) =>
    powerSensors.reduce((sum, sensor) => sum + ((run.telemetry[sensor.id] ?? [])[Math.max(0, (run.telemetry[sensor.id] ?? []).length - historyLength + index)]?.value ?? 0), 0),
  );

  const demandByFeeder = mine.feeders.map((feeder) => ({
    feeder,
    state: derived.feederStates[feeder.id],
    load: derived.feederStates[feeder.id]?.connectedLoadKw ?? 0,
    capacityKw: mine.assets.find((a) => a.id === feeder.id)?.operatingLimits.maxLoadKw
      ?? feeder.capacityKva * (feeder.powerFactor ?? mine.electricalSupply?.powerFactor ?? 1),
  }));

  const failedFeeders = demandByFeeder.filter((row) => row.state?.supplyRatio < 0.99);

  // Backup endurance is a snapshot estimate from CONFIGURED fuel values only.
  // When fuel capacity/consumption are not configured it reports "not configured"
  // instead of inventing a runtime.
  const supply = mine.electricalSupply;
  const generatorKw = supply?.generatorCapacityKw ?? 0;
  const totalDemandKw = demandByFeeder.reduce((sum, row) => sum + row.load, 0);
  const fuelCapacityLitres = supply?.fuelCapacityLitres;
  const fuelRate = supply?.fuelConsumptionLitresPerKwh;
  const backup = backupEndurance({ demandKw: totalDemandKw, generatorKw, fuelCapacityLitres, fuelConsumptionLitresPerKwh: fuelRate });
  const { burnRateLph, enduranceHours, shortfallKw } = backup;
  const productionSupportedPct = backup.coveragePct;

  // Load-shed planner: running pumps ranked by kW saved per m³/h lost (least
  // efficient duty first). Endurance gains are modelled from configured fuel.
  const [shedSelected, setShedSelected] = useState<string[]>([]);
  const [shedMsg, setShedMsg] = useState('');
  const [deviceMsg, setDeviceMsg] = useState('');
  const shedCandidates = mine.pumps
    .map((pump) => {
      const state = derived.pumpStates[pump.id];
      const runningAtSump = mine.pumps.filter((p) => p.sumpId === pump.sumpId && derived.pumpStates[p.id]?.mode === 'running').length;
      return { pump, state, sumpName: mine.sumps.find((s) => s.id === pump.sumpId)?.name ?? pump.sumpId, soleDuty: runningAtSump <= 1 };
    })
    .filter((row) => row.state?.mode === 'running' && (row.state.powerKw ?? 0) > 0)
    .map((row) => ({ ...row, specific: row.state!.flowM3h > 0 ? row.state!.powerKw / row.state!.flowM3h : Number.POSITIVE_INFINITY }))
    .sort((a, b) => b.specific - a.specific);
  const shedSavingKw = shedCandidates.filter((r) => shedSelected.includes(r.pump.id)).reduce((sum, r) => sum + (r.state?.powerKw ?? 0), 0);
  const shedFlowLost = shedCandidates.filter((r) => shedSelected.includes(r.pump.id)).reduce((sum, r) => sum + (r.state?.flowM3h ?? 0), 0);
  const backupAfterShed = backupEndurance({ demandKw: Math.max(0, totalDemandKw - shedSavingKw), generatorKw, fuelCapacityLitres, fuelConsumptionLitresPerKwh: fuelRate });
  const applyShed = () => {
    const r = applyOverrides({ pumpOverrides: Object.fromEntries(shedSelected.map((id) => [id, { mode: 'stopped' as const }])) });
    setShedMsg(r.message);
    if (r.ok) setShedSelected([]);
  };
  const eng = world.scenarioSnapshot?.engineering ?? scenario.overrides.engineering ?? {};
  const applyDevice = async (target: string, action: string, patch: Parameters<typeof applyOverrides>[0]['engineering']) => {
    const r = await controlSourceDevice(target, action, { engineering: patch });
    setDeviceMsg(r.message);
  };
  const criticalEta = mine.sumps
    .map((s) => ({ sumpName: s.name, eta: forecasts[s.id]?.timeToCriticalHours ?? null }))
    .filter((row) => row.eta != null)
    .sort((a, b) => (a.eta ?? 0) - (b.eta ?? 0))[0];

  return (
    <div>
      <ModuleHeader
        module={MODULE_BY_ID.energy}
        actions={
          <>
            <Link to="/app/engineering?view=resilience" className="text-[10px] text-signal-cyanBright">electrical single-line / backup simulator →</Link>
            <Link to="/app/dewatering" className="text-[10px] text-ink-400 hover:text-ink-100">pump duty →</Link>
            <Badge tone={failedFeeders.length ? 'red' : 'green'} dot>
              {failedFeeders.length ? `${failedFeeders.length} supply constraint${failedFeeders.length === 1 ? '' : 's'}` : 'all feeders supplying'}
            </Badge>
          </>
        }
      >
        <div className="flex flex-wrap items-center gap-2 text-2xs text-ink-500">
          <span>Pumping energy is computed as hydraulic work ÷ wire-to-water efficiency, then priced at the scenario tariff.</span>
          <span className="font-mono text-ink-400">tariff {formatMoney(assumptions.energyTariffUSDPerKwh)}/kWh</span>
        </div>
      </ModuleHeader>
      <div className="my-3 flex flex-wrap gap-2"><EngineeringBasis assetId="site:power" /><EngineeringBasis assetId="site:energy" /></div>

      <MetricGrid cols={5}>
        <MetricCell>
          <Metric label="Connected load" value={formatPower(demandByFeeder.reduce((sum, row) => sum + row.load, 0))} hint="all feeders" tone="neutral" />
        </MetricCell>
        <MetricCell>
          <Metric label="Pumping demand" value={formatPower(analytics.totalPowerKw)} hint={`${analytics.pumpPerformance.filter((row) => row.flowM3h > 0).length} pumps running`} tone="neutral" />
        </MetricCell>
        <MetricCell>
          <Metric label="Specific energy" value={`${analytics.energy.averageSpecificKwhPerM3.toFixed(3)}`} unit="kWh/m³" hint="instantaneous, running pumps" tone={analytics.energy.averageSpecificKwhPerM3 > 0.35 ? 'amber' : 'green'} />
        </MetricCell>
        <MetricCell>
          <Metric label="Energy consumed" value={`${analytics.energy.energyKwh.toFixed(0)}`} unit="kWh" hint="this scenario" tone="neutral" />
        </MetricCell>
        <MetricCell>
          <Metric label="Energy cost" value={formatMoney(analytics.energy.costUSD)} hint={`${analytics.elapsedHours.toFixed(2)} h elapsed`} tone="neutral" />
        </MetricCell>
      </MetricGrid>

      <Panel className="mt-2">
        <PanelTitle right={<Badge tone={generatorKw <= 0 ? 'neutral' : shortfallKw > 0 ? 'amber' : 'green'} dot>{generatorKw <= 0 ? 'no backup configured' : shortfallKw > 0 ? 'backup shortfall at current demand' : 'backup covers current demand'}</Badge>}>Backup power analysis — how long can we run?</PanelTitle>
        <div className="grid gap-2 p-3 md:grid-cols-2">
          <div className="min-w-0">
            <KeyValue label="Generator rating (configured)" value={generatorKw > 0 ? `${generatorKw} kW` : 'Not configured'} />
            <KeyValue label="Current connected demand" value={formatPower(totalDemandKw)} />
            <KeyValue label="Shortfall if utility is lost" value={generatorKw <= 0 ? '—' : shortfallKw > 0 ? `${shortfallKw.toFixed(0)} kW` : 'None at current demand'} tone={shortfallKw > 0 ? 'amber' : 'green'} />
            <KeyValue label="Fuel capacity (configured)" value={fuelCapacityLitres != null ? `${fuelCapacityLitres} L` : 'Not configured'} />
            <KeyValue label="Burn rate at current load (modelled)" value={burnRateLph != null ? `${burnRateLph.toFixed(1)} L/h` : fuelRate == null ? 'Not configured — set fuel consumption' : 'No generator load'} />
            <KeyValue label="Endurance at current load (modelled)" value={enduranceHours != null ? `${enduranceHours.toFixed(1)} h` : fuelCapacityLitres == null || fuelRate == null ? 'Not configured' : 'No generator load'} tone={enduranceHours != null && enduranceHours < 6 ? 'amber' : 'green'} />
            <KeyValue label="Demand coverage on backup (snapshot)" value={productionSupportedPct != null ? `${productionSupportedPct.toFixed(0)}% of current demand` : '—'} />
            <KeyValue label="Earliest sump critical ETA (current forecast)" value={criticalEta ? `${criticalEta.sumpName} · ${formatDurationHours(criticalEta.eta ?? 0)}` : 'None in forecast horizon'} tone={criticalEta && (criticalEta.eta ?? 99) < 6 ? 'red' : 'neutral'} />
            <p className="mt-2 text-[11px] leading-relaxed text-ink-400">
              Snapshot estimate at current modelled demand using the configured fuel values above
              (demo site configuration — replace with measured genset capacity/consumption). It does not simulate
              priority load-shedding: use Engineering Lab → Resilience for a full backup scenario run.
              Cumulative fuel-to-date is not shown because most energy to date was utility-supplied.
            </p>
          </div>
          <div className="min-w-0">
            <BarChart
              categories={['Current connected demand', 'Backup generator capacity']}
              series={[{ name: 'kW', data: [Number(totalDemandKw.toFixed(0)), Number(generatorKw.toFixed(0))], color: '#20D6E8' }]}
              height={210}
              yName="kW"
            />
            <p className="mt-1 text-[10px] leading-relaxed text-ink-500">Configured snapshot values only. If either value is unconfigured the endurance rows above state so explicitly — no runtime is invented.</p>
          </div>
        </div>

        <div className="border-t border-[color:var(--hairline)] px-3 py-3">
          <div className="mb-1 flex flex-wrap items-center gap-2">
            <span className="text-[13px] font-semibold text-ink-100">Switch off to extend operation</span>
            <Badge tone="neutral">ranked: least efficient duty first</Badge>
            {enduranceHours == null && <Badge tone="neutral">endurance not configured — savings shown in kW only</Badge>}
          </div>
          <p className="mb-2 text-[11px] leading-relaxed text-ink-400">
            Select running pumps to shed. While demand exceeds the generator rating, shedding only extends endurance
            once load falls to/below the rating (the generator otherwise still runs at full output) — the gains below
            show that honestly. “Sole duty” pumps are flagged: switching them off risks their sump.
          </p>
          {shedCandidates.length === 0 ? (
            <p className="text-[11px] text-ink-400">No running pumps drawing power in the current step — nothing to shed.</p>
          ) : (
            <div className="space-y-1.5">
              {shedCandidates.map((row) => {
                const kw = row.state?.powerKw ?? 0;
                const after = backupEndurance({ demandKw: Math.max(0, totalDemandKw - kw), generatorKw, fuelCapacityLitres, fuelConsumptionLitresPerKwh: fuelRate });
                const gain = enduranceHours != null && after.enduranceHours != null ? after.enduranceHours - enduranceHours : null;
                const gainText = gain == null ? 'endurance not configured' : gain <= 0.01 ? 'no endurance gain until load ≤ generator rating' : `+${gain.toFixed(1)} h endurance`;
                return (
                  <label key={row.pump.id} className="flex cursor-pointer items-start gap-2 rounded-[2px] border border-[color:var(--hairline)] bg-ink-900 px-2.5 py-2 hover:border-ink-500">
                    <input type="checkbox" className="mt-0.5 shrink-0 accent-[#20D6E8]" checked={shedSelected.includes(row.pump.id)} onChange={(e) => setShedSelected((prev) => e.target.checked ? [...prev, row.pump.id] : prev.filter((id) => id !== row.pump.id))} />
                    <span className="min-w-0 flex-1">
                      <span className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[12px] font-medium text-ink-100">{row.pump.name}</span>
                        <span className="text-[10px] text-ink-500">{row.sumpName}</span>
                        {row.soleDuty && <Badge tone="red">sole duty</Badge>}
                        <span className="ml-auto font-mono text-[10px] text-ink-300">{kw.toFixed(0)} kW · {(row.state?.flowM3h ?? 0).toFixed(0)} m³/h</span>
                      </span>
                      <span className="block text-[10px] leading-relaxed text-ink-500">Shedding saves {kw.toFixed(0)} kW · {gainText}</span>
                    </span>
                  </label>
                );
              })}
            </div>
          )}
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <span className="text-[11px] text-ink-300">
              Selected saving <strong className="text-ink-100">{shedSavingKw.toFixed(0)} kW</strong> · flow lost <strong className="text-ink-100">{shedFlowLost.toFixed(0)} m³/h</strong>
              {shedSelected.length > 0 && <> · endurance now <strong className="text-ink-100">{backupAfterShed.enduranceHours != null ? `${backupAfterShed.enduranceHours.toFixed(1)} h` : 'not configured'}</strong>{enduranceHours != null && backupAfterShed.enduranceHours != null ? ` (was ${enduranceHours.toFixed(1)} h)` : ''} · coverage <strong className="text-ink-100">{backupAfterShed.coveragePct != null ? `${backupAfterShed.coveragePct.toFixed(0)}%` : '—'}</strong></>}
            </span>
            <span className="ml-auto flex items-center gap-1.5">
              <Button size="xs" variant="outline" disabled={!shedSelected.length} onClick={() => setShedSelected([])}>Clear selection</Button>
              <Button size="xs" variant="primary" disabled={!shedSelected.length} onClick={applyShed}>Apply shed to scenario (simulated)</Button>
            </span>
          </div>
          {shedMsg && <p role="status" className="mt-1.5 text-[11px] text-signal-cyanBright">{shedMsg}</p>}
        </div>
      </Panel>

      <Panel className="mt-2">
        <PanelTitle right={<Badge tone={controlAccess === 'read-control' ? 'amber' : pilot.gatewayUrl ? 'green' : 'neutral'} dot>{controlAccess === 'read-control' ? 'read & control · gateway dispatch' : pilot.gatewayUrl ? 'gateway configured · read-only mode' : 'simulation only'}</Badge>}>Connected power sources &amp; control</PanelTitle>
        <div className="grid gap-2 p-3 md:grid-cols-2">
          <div className="rounded-[2px] border border-[color:var(--hairline)] bg-ink-900 px-3 py-2.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[13px] font-semibold text-ink-100">{supply?.utilityName ?? 'Utility supply'}</span>
              <Badge tone={eng.utilityAvailable === false ? 'red' : 'green'}>{eng.utilityAvailable === false ? 'unavailable' : 'available'}</Badge>
              <span className="ml-auto font-mono text-[10px] text-ink-400">{supply?.utilityCapacityKw != null ? `${supply.utilityCapacityKw} kW source budget` : 'capacity not configured'}</span>
            </div>
            <div className="mt-2 flex flex-wrap gap-1.5">
              <Button size="xs" variant="outline" onClick={() => { void applyDevice('utility-supply', eng.utilityAvailable === false ? 'utility.restore' : 'utility.trip', { utilityAvailable: eng.utilityAvailable !== false }); }}>{eng.utilityAvailable === false ? `Restore utility${deviceSuffix}` : `Trip utility${deviceSuffix}`}</Button>
            </div>
          </div>
          <div className="rounded-[2px] border border-[color:var(--hairline)] bg-ink-900 px-3 py-2.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[13px] font-semibold text-ink-100">{supply?.generatorName ?? 'Backup generator'}</span>
              <Badge tone={eng.generatorAvailable === false ? 'red' : 'green'}>{eng.generatorAvailable === false ? 'unavailable' : 'available'}</Badge>
              <Badge tone={eng.backupConnected ? 'green' : 'neutral'}>{eng.backupConnected ? 'connected' : 'disconnected'}</Badge>
              <span className="ml-auto font-mono text-[10px] text-ink-400">{generatorKw > 0 ? `${generatorKw} kW${fuelCapacityLitres != null ? ` · ${fuelCapacityLitres} L fuel` : ''}` : 'not configured'}</span>
            </div>
            <p className="mt-1 text-[10px] leading-relaxed text-ink-500">
              Switching approved: {eng.switchingApproved ? 'yes (scenario prerequisite set)' : 'no — backup cannot supply a failed feeder until an independent path is approved in the scenario'}
            </p>
            <div className="mt-2 flex flex-wrap gap-1.5">
              <Button size="xs" variant="outline" onClick={() => { void applyDevice('backup-generator', eng.backupConnected ? 'generator.disconnect' : 'generator.connect', eng.backupConnected ? { backupConnected: false, switchingApproved: false } : { backupConnected: true, switchingApproved: true }); }}>{eng.backupConnected ? `Disconnect backup${deviceSuffix}` : `Connect backup + approve switching${deviceSuffix}`}</Button>
              <Button size="xs" variant="outline" onClick={() => { void applyDevice('backup-generator', eng.generatorAvailable === false ? 'generator.available' : 'generator.unavailable', { generatorAvailable: eng.generatorAvailable === false }); }}>{eng.generatorAvailable === false ? `Return generator${deviceSuffix}` : `Make generator unavailable${deviceSuffix}`}</Button>
            </div>
          </div>
          {supply?.battery && (
            <div className="rounded-[2px] border border-[color:var(--hairline)] bg-ink-900 px-3 py-2.5 md:col-span-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[13px] font-semibold text-ink-100">{supply.battery.name ?? 'Battery inverter'}</span>
                {(() => {
                  const charge = world.batteryChargeKwh ?? supply.battery.energyCapacityKwh;
                  const pct = supply.battery.energyCapacityKwh > 0 ? Math.min(100, (charge / supply.battery.energyCapacityKwh) * 100) : 0;
                  const discharging = Object.values(world.feeders).reduce((s, f) => s + (f.batteryAllocatedKw ?? 0), 0) > 0;
                  const status = eng.batteryConnected === false ? 'disconnected' : discharging ? 'discharging' : eng.utilityAvailable === false ? 'standby (utility lost)' : charge >= supply.battery.energyCapacityKwh ? 'full' : 'charging / standby';
                  return (
                    <>
                      <Badge tone={eng.batteryConnected === false ? 'neutral' : discharging ? 'cyan' : 'green'}>{status}</Badge>
                      <span className="ml-auto font-mono text-[10px] text-ink-400">{charge.toFixed(0)} / {supply.battery.energyCapacityKwh} kWh · SOC {pct.toFixed(0)}% · {supply.battery.capacityKw} kW inverter</span>
                    </>
                  );
                })()}
              </div>
              <div className="mt-2 h-2 overflow-hidden rounded-full bg-ink-750" role="img" aria-label="Battery state of charge">
                <div className="h-full bg-signal-cyan" style={{ width: `${Math.min(100, ((world.batteryChargeKwh ?? supply.battery.energyCapacityKwh) / Math.max(1, supply.battery.energyCapacityKwh)) * 100).toFixed(1)}%` }} />
              </div>
              <p className="mt-1.5 text-[10px] leading-relaxed text-ink-500">
                Modelled SOC: discharges on utility loss after the generator pool, charges from surplus utility capacity.
                Battery alone at current demand:{' '}
                {totalDemandKw > 0 ? `${((world.batteryChargeKwh ?? supply.battery.energyCapacityKwh) / Math.min(supply.battery.capacityKw, totalDemandKw)).toFixed(1)} h` : 'no load'}
                {' '}— replace with BMS telemetry/limits for real operation.
              </p>
              <div className="mt-2 flex flex-wrap gap-1.5">
                <Button size="xs" variant="outline" onClick={() => { void applyDevice('battery-inverter', eng.batteryConnected === false ? 'battery.connect' : 'battery.disconnect', { batteryConnected: eng.batteryConnected === false }); }}>{eng.batteryConnected === false ? `Connect battery${deviceSuffix}` : `Disconnect battery${deviceSuffix}`}</Button>
              </div>
            </div>
          )}
        </div>
        <div className="border-t border-[color:var(--hairline)] px-3 py-2">
          <p className="text-[11px] leading-relaxed text-ink-400">
            Control readiness:{' '}
            {controlAccess === 'read-control'
              ? <>read &amp; control is enabled — the buttons above dispatch to <span className="font-mono text-ink-200">{pilot.gatewayUrl}</span> first and mirror into this scenario only on gateway acknowledgement (fail-closed on rejection/outage). Switch back to read-only in Governance to return to simulation-only control.</>
              : pilot.gatewayUrl
              ? <>gateway <span className="font-mono text-ink-200">{pilot.gatewayUrl}</span> is configured but control access is <strong>read-only</strong> — the buttons above act on this simulation scenario only and send nothing. Enable read &amp; control in Governance (requires Operational mode + gateway + scenario.execute) for real dispatch.</>
              : <>no gateway is configured — these buttons control the simulation scenario only. Real generator/inverter/feeder control requires a commissioned read/write gateway, Operational mode, read &amp; control access, and safety approvals (see Governance). Feeders are tripped/restored in the register below; pumps are started/stopped in DeepWater.</>}
          </p>
          {deviceMsg && <p role="status" className="mt-1 text-[11px] text-signal-cyanBright">{deviceMsg}</p>}
        </div>
      </Panel>

      <Panel className="mt-2">
        <PanelTitle right={<span className="font-mono text-[9px] text-ink-500">audit · derived from loaded mine</span>}>Control coverage inventory — what must be controlled, and what is</PanelTitle>
        <TableShell>
          <thead>
            <tr>
              <Th>Device class</Th>
              <Th align="right">Instances</Th>
              <Th>Control points today (simulated)</Th>
              <Th>Coverage</Th>
              <Th>Operator value</Th>
              <Th>Real control still needs</Th>
            </tr>
          </thead>
          <tbody>
            {[
              { device: supply?.utilityName ?? 'Utility incomer', instances: supply?.utilityCapacityKw ? 1 : 0, points: 'Trip / restore (panel above)', coverage: 'Simulated' as const, value: 'Blackout drills and backup coordination without guesswork', needs: 'Breaker control point + interlock proving' },
              { device: supply?.generatorName ?? 'Backup generator', instances: generatorKw > 0 ? 1 : 0, points: 'Available, connect/disconnect, switching approval', coverage: 'Simulated' as const, value: 'Keeps dewatering alive on utility loss; endurance planner above', needs: 'Genset controller interface, auto-start/transfer logic proving' },
              { device: 'VSD drives (pump speed)', instances: mine.pumps.length, points: 'Speed setpoint per pump (Hydraulic Lab)', coverage: 'Simulated' as const, value: 'Cuts kWh/m³ and softens duty-point shocks', needs: 'Drive comms + speed feedback per pump' },
              { device: supply?.battery?.name ?? 'Battery / UPS / standalone inverters', instances: supply?.battery ? 1 : 0, points: supply?.battery ? 'Connect/disconnect; auto-discharge on utility loss after generator; charge from surplus' : '—', coverage: supply?.battery ? 'Simulated' as const : 'Not modelled' as const, value: 'Ride-through for controls/comms during transfer; extends backup endurance', needs: 'BMS SOC telemetry + charge/discharge limits from gateway before real dispatch' },
              { device: 'Feeders / breakers', instances: mine.feeders.length, points: 'Trip / restore / degraded / isolated / maintenance (register below)', coverage: 'Simulated' as const, value: 'Fault isolation and deliberate load shedding', needs: 'Breaker points, protection interlocks, arc-flash study reference' },
              { device: 'Dewatering pumps', instances: mine.pumps.filter((p) => p.installed !== false).length, points: 'Start / stop / standby / maintenance; shed planner above', coverage: 'Simulated' as const, value: 'Core flood-prevention control', needs: 'MCC/PLC starters, run feedback, dry-run interlocks' },
              { device: 'Discharge valves (per sump main)', instances: mine.sumps.filter((s) => s.dischargePipe).length, points: 'Valve openness + pipe assumptions (Hydraulic Lab)', coverage: 'Simulated' as const, value: 'Throttle stations and balance duty points', needs: 'Actuator position feedback, travel limits, fail-safe state' },
              { device: 'Hoist & ore routes', instances: (mine.materialHandling?.routes.length ?? 0) + (mine.materialHandling?.hoistId ? 1 : 0), points: 'Route enable, hoist run, route/hoist capacities (Production)', coverage: 'Simulated' as const, value: 'Production continuity during disruption', needs: 'PLC route interlocks, capacity proving under load' },
              { device: 'Plant production load', instances: 1, points: 'Production load scale + shift schedule (Engineering Lab)', coverage: 'Simulated' as const, value: 'Deliberate curtailment frees power for dewatering', needs: 'Plant control interface + production authority' },
              { device: 'Sensors & telemetry', instances: mine.sensors.length, points: 'None — read-only by design (stale-forcing exists only as a test tool)', coverage: 'Read-only' as const, value: 'Trustworthy feedback for every control loop above', needs: 'Historian read path (pluggable — Integrations page)' },
            ].map((row) => (
              <tr key={row.device} className="hover:bg-ink-800">
                <Td><span className="text-[11.5px] font-medium text-ink-100">{row.device}</span></Td>
                <Td align="right" className="num">{row.instances}</Td>
                <Td className="text-2xs leading-relaxed text-ink-300">{row.points}</Td>
                <Td><Badge tone={row.coverage === 'Simulated' ? 'cyan' : row.coverage === 'Not modelled' ? 'amber' : 'neutral'}>{row.coverage}</Badge></Td>
                <Td className="max-w-[240px] text-2xs leading-relaxed text-ink-400">{row.value}</Td>
                <Td className="max-w-[260px] text-2xs leading-relaxed text-ink-400">{row.needs}</Td>
              </tr>
            ))}
          </tbody>
        </TableShell>
        <div className="border-t border-[color:var(--hairline)] px-3 py-2 text-[11px] leading-relaxed text-ink-400">
          “Simulated” means the control acts on this scenario’s model today, with the same state the forecasts and
          analytics use. Real plant control additionally requires commissioned gateway points, feedback proving and
          interlocks under Operational mode (Governance) — this inventory maps 1:1 to the gateway tag list to build.
        </div>
      </Panel>

      <div className="mt-2 grid gap-2 xl:grid-cols-[1.3fr_1fr]">
        <Panel>
          <PanelTitle right={<span className="font-mono text-[9px] text-ink-500">kW · logged telemetry</span>}>
            Feeder load vs firm capability
          </PanelTitle>
          <div className="p-2">
            <BarChart
              categories={demandByFeeder.map((row) => row.feeder.name.replace('Feeder ', 'F-'))}
              series={[
                { name: 'connected load', data: demandByFeeder.map((row) => Number(row.load.toFixed(0))), color: '#20D6E8' },
                { name: 'firm capability', data: demandByFeeder.map((row) => Number(row.capacityKw.toFixed(0))), color: '#AAB5BC' },
              ]}
              height={210}
              yName="kW"
              legend
            />
          </div>
          {categories.length > 1 && (
            <div className="border-t border-[color:var(--hairline)] p-2">
              <div className="label-micro mb-1">Total measured feeder power over scenario time (h)</div>
              <TrendChart
                categories={categories}
                series={[{ name: 'measured load', data: loadSeries.map((value) => Number(value.toFixed(1))), color: '#20D6E8', area: true }]}
                height={150}
                yName="kW"
              />
            </div>
          )}
        </Panel>

        <Panel>
          <PanelTitle right={<span className="font-mono text-[9px] text-ink-500">interventions are role-gated</span>}>
            Feeder register
          </PanelTitle>
          <div className="divide-y divide-[color:var(--hairline)]">
            {demandByFeeder.map(({ feeder, state }) => (
              <div key={feeder.id} className="px-3 py-2">
                <div className="flex items-center gap-1.5">
                  <button onClick={() => selectAsset({ assetId: feeder.id })} className="text-[11.5px] text-ink-100 hover:text-signal-cyanBright">
                    {feeder.name}
                  </button>
                  <Badge tone={state?.supplyRatio === 1 ? 'green' : state?.supplyRatio === 0 ? 'red' : 'amber'}>
                    {state?.status ?? feeder.status}
                  </Badge>
                  <span className="ml-auto font-mono text-[9px] text-ink-500">{feeder.voltageV / 1000} kV</span>
                </div>
                <div className="mt-1 flex items-center justify-between font-mono text-[9.5px] text-ink-400">
                  <span>supply {(state?.supplyRatio ?? 1) * 100 > 99 ? '100' : ((state?.supplyRatio ?? 0) * 100).toFixed(0)}%</span>
                  <span>{feeder.route}</span>
                </div>
                <div className="mt-1 flex items-center gap-1">
                  <span className="truncate text-[9px] text-ink-500">{state?.statusReason}</span>
                  <div className="ml-auto flex gap-1">
                    <Button size="xs" variant="ghost" onClick={() => { void controlFeederStatus(feeder.id, 'energised'); }} disabled={state?.status === 'energised'}>
                      restore
                    </Button>
                    <Button size="xs" variant="ghost" onClick={() => { void controlFeederStatus(feeder.id, 'failed'); }} disabled={state?.status === 'failed'}>
                      trip
                    </Button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </Panel>
      </div>

      <div className="mt-2 grid gap-2 xl:grid-cols-[1.3fr_1fr]">
        <Panel>
          <PanelTitle right={<span className="font-mono text-[9px] text-ink-500">per machine</span>}>Pump electrical performance</PanelTitle>
          <TableShell>
            <thead>
              <tr>
                <Th>Pump</Th>
                <Th>Sump</Th>
                <Th>Feeder</Th>
                <Th align="right">Flow</Th>
                <Th align="right">Power</Th>
                <Th align="right">kWh/m³</Th>
                <Th align="right">Energy</Th>
                <Th align="right">Cost</Th>
                <Th>Status</Th>
              </tr>
            </thead>
            <tbody>
              {analytics.pumpPerformance.map((row) => {
                const energy = analytics.energy.byPump.find((item) => item.pumpId === row.pumpId);
                return (
                  <tr key={row.pumpId} className="hover:bg-ink-800">
                    <Td>
                      <button onClick={() => selectAsset({ assetId: row.pumpId })} className="text-left hover:text-signal-cyanBright">
                        {row.pumpName}
                      </button>
                    </Td>
                    <Td className="text-2xs text-ink-400">{row.sumpName}</Td>
                    <Td className="text-2xs text-ink-400">{row.feederName}</Td>
                    <Td align="right" className="num">{formatFlow(row.flowM3h)}</Td>
                    <Td align="right" className="num">{row.powerKw.toFixed(0)} kW</Td>
                    <Td align="right" className="num">{row.specificEnergyKwhPerM3 > 0 ? row.specificEnergyKwhPerM3.toFixed(3) : '—'}</Td>
                    <Td align="right" className="num">{row.energyKwh.toFixed(0)}</Td>
                    <Td align="right" className="num">{formatMoney(energy?.energyCostUSD ?? 0)}</Td>
                    <Td>
                      <span className={cx('font-mono text-[9px]', row.powered ? 'text-signal-green' : 'text-signal-red')}>
                        {row.powered ? row.mode : 'unpowered'}
                      </span>
                    </Td>
                  </tr>
                );
              })}
            </tbody>
          </TableShell>
        </Panel>

        <div className="space-y-2">
          <Panel>
            <PanelTitle>Cost of moving water</PanelTitle>
            <div className="px-3 py-2">
              <KeyValue label="Tariff" value={`${formatMoney(assumptions.energyTariffUSDPerKwh)} / kWh`} />
              <KeyValue label="Running demand" value={formatPower(analytics.energy.runningPowerKw)} />
              <KeyValue label="Energy to date" value={`${analytics.energy.energyKwh.toFixed(1)} kWh`} />
              <KeyValue label="Cost to date" value={formatMoney(analytics.energy.costUSD)} />
              <KeyValue label="Average specific energy" value={`${analytics.energy.averageSpecificKwhPerM3.toFixed(3)} kWh/m³`} />
            </div>
            <div className="border-t border-[color:var(--hairline)] px-3 py-2">
              <div className="label-micro mb-1">Top consumers</div>
              {[...analytics.energy.byPump]
                .sort((a, b) => b.energyKwh - a.energyKwh)
                .slice(0, 5)
                .map((row) => (
                  <div key={row.pumpId} className="flex items-center justify-between gap-2 py-0.5 font-mono text-[9.5px]">
                    <span className="text-ink-300">{row.pumpName}</span>
                    <span className="text-ink-400">{row.energyKwh.toFixed(0)} kWh · {formatMoney(row.energyCostUSD)}</span>
                  </div>
                ))}
            </div>
          </Panel>

          <Panel>
            <PanelTitle>Electrical dependency</PanelTitle>
            <div className="space-y-1.5 px-3 py-2 text-2xs leading-relaxed text-ink-400">
              <p><Zap size={10} className="mr-1 inline text-signal-amber" /> A feeder trip reduces every downstream pump's supply ratio in the next model step.</p>
              <p>Pump flow is limited by head and health, then by available power. Tripping a feeder is therefore visible in sump level and production within seconds of simulated time.</p>
              <p className="text-ink-500">Specific energy rises when a pump degrades, which is the earliest economic signal of a mechanical problem.</p>
            </div>
          </Panel>
        </div>
      </div>
    </div>
  );
}
