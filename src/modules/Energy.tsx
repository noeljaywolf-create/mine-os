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
import { useAnalytics, useAssumptions, useDerived, useForecasts, useRun } from '../store/hooks';
import { useMineStore } from '../store/mineStore';

import { formatDurationHours, formatFlow, formatMoney, formatPower } from '../domain/units';

export function Energy() {
  const mine = useMineStore((s) => s.mine);
  const analytics = useAnalytics();
  const assumptions = useAssumptions();
  const derived = useDerived();
  const forecasts = useForecasts();
  const run = useRun();
  const setFeederStatus = useMineStore((s) => s.setFeederStatus);
  const selectAsset = useMineStore((s) => s.selectAsset);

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
  const burnKw = Math.min(totalDemandKw, generatorKw);
  const fuelCapacityLitres = supply?.fuelCapacityLitres;
  const fuelRate = supply?.fuelConsumptionLitresPerKwh;
  const burnRateLph = fuelRate != null && burnKw > 0 ? burnKw * fuelRate : null;
  const enduranceHours = fuelCapacityLitres != null && burnRateLph != null && burnRateLph > 0 ? fuelCapacityLitres / burnRateLph : null;
  const shortfallKw = Math.max(0, totalDemandKw - generatorKw);
  const productionSupportedPct = totalDemandKw > 0 && generatorKw > 0 ? Math.min(100, (generatorKw / totalDemandKw) * 100) : null;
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
                    <Button size="xs" variant="ghost" onClick={() => setFeederStatus(feeder.id, 'energised')} disabled={state?.status === 'energised'}>
                      restore
                    </Button>
                    <Button size="xs" variant="ghost" onClick={() => setFeederStatus(feeder.id, 'failed')} disabled={state?.status === 'failed'}>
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
