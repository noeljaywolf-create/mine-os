import type { ElectricalFeeder, ProductionZone, Pump, Sensor, Sump } from './types';
import type { MineDefinition } from './mine';

/**
 * Topology-derived site roles.
 *
 * Generic code must never assume a specific asset id (a "flagship" pump or
 * sump). These helpers resolve the equivalent role from the loaded mine
 * definition itself: the primary zone is the largest production share, its
 * flood-control sump is the primary sump, and duty/standby pumps are the
 * first installed running/standby units at a given sump. A differently
 * configured site therefore selects its own equivalents automatically.
 */

export function primaryZone(mine: MineDefinition): ProductionZone | undefined {
  if (!mine.zones.length) return undefined;
  return mine.zones.reduce((best, zone) => (zone.productionSharePct > best.productionSharePct ? zone : best), mine.zones[0]);
}

export function primarySump(mine: MineDefinition): Sump | undefined {
  const zone = primaryZone(mine);
  return (zone ? mine.sumps.find((s) => s.id === zone.floodControlSumpId) : undefined) ?? mine.sumps[0];
}

export function dutyPump(mine: MineDefinition, sumpId?: string): Pump | undefined {
  const atSump = sumpId ? mine.pumps.filter((p) => p.sumpId === sumpId) : mine.pumps;
  return atSump.find((p) => p.installed !== false && p.mode === 'running')
    ?? atSump.find((p) => p.installed !== false)
    ?? atSump[0];
}

export function standbyPump(mine: MineDefinition, sumpId?: string): Pump | undefined {
  const atSump = sumpId ? mine.pumps.filter((p) => p.sumpId === sumpId) : mine.pumps;
  return atSump.find((p) => p.installed !== false && p.mode === 'standby');
}

export function uninstalledPump(mine: MineDefinition): Pump | undefined {
  return mine.pumps.find((p) => p.installed === false);
}

export function feederById(mine: MineDefinition, feederId?: string): ElectricalFeeder | undefined {
  return feederId ? mine.feeders.find((f) => f.id === feederId) : undefined;
}

/** Feeder supplying the primary sump's duty pump — the usual "flagship" feeder role. */
export function primaryFeeder(mine: MineDefinition): ElectricalFeeder | undefined {
  const sump = primarySump(mine);
  const pump = dutyPump(mine, sump?.id);
  return feederById(mine, pump?.feederId) ?? mine.feeders[0];
}

export function levelSensorForSump(mine: MineDefinition, sumpId?: string): Sensor | undefined {
  return sumpId ? mine.sensors.find((s) => s.assetId === sumpId && s.kind === 'level') : undefined;
}

export function hoistId(mine: MineDefinition): string | undefined {
  return mine.materialHandling?.hoistId;
}
