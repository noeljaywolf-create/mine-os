import type { Scenario } from '../domain/types';
import type { MineDefinition } from '../domain/mine';
import { dutyPump, levelSensorForSump, primaryFeeder, primarySump, primaryZone, standbyPump } from '../domain/siteRoles';
import { cloneScenario, createBaselineScenario, emptyOverrides, type CloneOptions } from '../simulation/scenarios';

/**
 * Pre-built demonstration scenarios.
 *
 * These are ordinary scenarios created through the same clone path the user
 * uses. Nothing here is special-cased in the engine.
 */

export interface ScenarioTemplate {
  id: string;
  name: string;
  shortName: string;
  description: string;
  hypothesis: string;
  severity: 'reference' | 'high' | 'critical' | 'medium';
  build: (baseline: Scenario, mine: MineDefinition, nowMs: number) => CloneOptions;
}

export const SCENARIO_TEMPLATES: ScenarioTemplate[] = [
  {
    id: 'tpl-feeder-failure',
    name: 'Flagship — feeder failure',
    shortName: 'Feeder failure',
    description:
      'The feeder supplying the primary dewatering station fails. Its pumps lose usable power, dewatering discharge collapses, and the governed sumps begin to fill against their thresholds.',
    hypothesis:
      'Loss of the primary feeder removes the primary station pumping. At baseline inflow the primary sump reaches its critical threshold within hours, and the primary orebody becomes production-constrained before any recovery action is taken.',
    severity: 'critical',
    build: (baseline, mine, nowMs) => {
      const feeder = primaryFeeder(mine);
      const sump = primarySump(mine);
      const zone = primaryZone(mine);
      const affectedPumps = feeder ? mine.pumps.filter(p => p.feederId === feeder.id && p.installed !== false) : [];
      return {
        name: `${feeder?.name ?? 'Feeder'} failure`,
        description:
          `Electrical feeder ${feeder?.name ?? '(unconfigured)'} fails at scenario start. ${affectedPumps.map(p => p.name).join(', ') || 'No pumps'} lose supply, so dewatering is lost and the water balance drives the governed sumps upward.`,
        hypothesis:
          `Loss of ${feeder?.name ?? 'the primary feeder'} removes primary pumping; the ${sump?.name ?? 'primary sump'} reaches critical within the forecast horizon and the ${zone?.name ?? 'primary zone'} is constrained.`,
        createdBy: 'Demonstration library',
        nowMs,
        seed: baseline.seed + 101,
        tags: ['flagship', 'electrical', 'cascade'],
        overrides: { feederOverrides: feeder ? { [feeder.id]: { status: 'failed' as const } } : {} },
      };
    },
  },
  {
    id: 'tpl-rainfall-pump-damage',
    name: 'High inflow with damaged duty pump',
    shortName: 'Inflow + damage',
    description:
      'Sustained rainfall raises inflow while the secondary station duty pump operates with a degraded impeller. That sump loses both capacity and margin at the same time.',
    hypothesis:
      'Combined inflow and equipment degradation produce a faster secondary-sump rise than either condition alone, and the available standby capacity is not sufficient to hold level.',
    severity: 'high',
    build: (baseline, mine, nowMs) => {
      const primary = primarySump(mine);
      const secondaryZone = mine.zones.find(z => z.id !== primaryZone(mine)?.id) ?? mine.zones[1];
      const secondarySump = secondaryZone ? mine.sumps.find(s => s.id === secondaryZone.floodControlSumpId) : undefined;
      const damaged = dutyPump(mine, secondarySump?.id);
      return {
        name: `High inflow + damaged ${damaged?.name ?? 'pump'}`,
        description:
          `Rainfall multiplier 2.2, ${damaged?.name ?? 'duty pump'} health reduced to 45% with efficiency 0.58. ${secondarySump?.name ?? 'Secondary sump'} inflow rises while its duty pump delivers roughly half of design flow.`,
        hypothesis:
          `Inflow and pump degradation together overwhelm the ${secondarySump?.name ?? 'secondary sump'} before the ${primary?.name ?? 'primary sump'} becomes critical.`,
        createdBy: 'Demonstration library',
        nowMs,
        seed: baseline.seed + 202,
        tags: ['hydrology', 'reliability'],
        overrides: {
          assumptions: { rainfallScenarioMultiplier: 2.2 },
          sumpOverrides: {
            ...(secondarySump ? { [secondarySump.id]: { inflowMultiplier: 1.35 } } : {}),
            ...(primary ? { [primary.id]: { inflowMultiplier: 1.2 } } : {}),
          },
          pumpOverrides: damaged ? { [damaged.id]: { health: 0.45, efficiency: 0.58 } } : {},
        },
      };
    },
  },
  {
    id: 'tpl-sensor-stale',
    name: 'Instrumentation loss — primary level',
    shortName: 'Sensor stale',
    description:
      'The primary sump level transmitter stops reporting. The physical process is unchanged, but every forecast and diagnosis that depends on the tag must lose confidence instead of inventing certainty.',
    hypothesis:
      'With the primary level tag stale, the primary sump forecast confidence falls sharply and its width grows, while the modelled physical water level remains unchanged. Operators should see reduced confidence, not a fabricated answer.',
    severity: 'medium',
    build: (baseline, mine, nowMs) => {
      const sump = primarySump(mine);
      const sensor = levelSensorForSump(mine, sump?.id);
      return {
        name: `Instrumentation loss — ${sensor?.name ?? 'primary level'}`,
        description:
          `Level transmitter ${sensor?.name ?? '(unconfigured)'} (${sump?.name ?? 'primary sump'}) is marked stale for the whole scenario. Forecasts depending on it must declare reduced confidence.`,
        hypothesis:
          'Lost instrumentation reduces confidence and widens the forecast band without changing the physical water balance.',
        createdBy: 'Demonstration library',
        nowMs,
        seed: baseline.seed + 303,
        tags: ['instrumentation', 'uncertainty'],
        overrides: { sensorOverrides: sensor ? { [sensor.id]: { stale: true } } : {} },
      };
    },
  },
  {
    id: 'tpl-recovery-standby',
    name: 'Recovery — restore feeder and start standby',
    shortName: 'Recovery plan',
    description:
      'The same primary feeder failure, with an immediate recovery: feeder restored within the first modelled interval and the standby pump started to rebuild margin. Used as the comparison branch against the failure.',
    hypothesis:
      'Restoring the primary feeder and starting its standby pump returns the primary sump to a falling trajectory and prevents the primary orebody from reaching a production constraint.',
    severity: 'reference',
    build: (baseline, mine, nowMs) => {
      const feeder = primaryFeeder(mine);
      const sump = primarySump(mine);
      const standby = standbyPump(mine, sump?.id);
      return {
        name: `Recovery — restore ${feeder?.name ?? 'feeder'} and start standby`,
        description:
          `${feeder?.name ?? 'Feeder'} is restored and ${standby?.name ?? 'the standby pump'} is started at scenario start. This is the modelled recovery case, not a claim that the intervention is feasible on a real site.`,
        hypothesis:
          'Restored power plus standby capacity reverses the primary sump trajectory before the critical threshold.',
        createdBy: 'Demonstration library',
        nowMs,
        seed: baseline.seed + 404,
        tags: ['recovery', 'intervention'],
        overrides: {
          feederOverrides: feeder ? { [feeder.id]: { status: 'energised' as const } } : {},
          pumpOverrides: standby ? { [standby.id]: { mode: 'running' as const } } : {},
        },
      };
    },
  },
  {
    id: 'tpl-duty-pump-trip',
    name: 'Duty pump trip at primary station',
    shortName: 'Pump trip',
    description:
      'The primary station duty pump trips to maintenance at scenario start. The station must hold level on its remaining units while inflow continues.',
    hypothesis:
      'Loss of the duty pump reduces station capability below inflow; the primary sump rises until standby capacity or intervention restores the balance.',
    severity: 'high',
    build: (baseline, mine, nowMs) => {
      const sump = primarySump(mine);
      const pump = dutyPump(mine, sump?.id);
      return {
        name: `Duty pump trip — ${pump?.name ?? 'primary pump'}`,
        description:
          `${pump?.name ?? 'Primary duty pump'} is held in maintenance from scenario start. ${sump?.name ?? 'Primary sump'} inflow continues against reduced station capability.`,
        hypothesis:
          'Without the duty unit the station cannot hold level at baseline inflow; storage rises toward the configured thresholds.',
        createdBy: 'Demonstration library',
        nowMs,
        seed: baseline.seed + 505,
        tags: ['mechanical', 'dewatering'],
        overrides: { pumpOverrides: pump ? { [pump.id]: { mode: 'maintenance' as const } } : {} },
      };
    },
  },
  {
    id: 'tpl-degraded-feeder',
    name: 'Degraded feeder with wet shift',
    shortName: 'Degraded supply',
    description:
      'The primary feeder operates degraded (partial supply) while rainfall inflow is elevated. Pumps compete for a rationed motor budget.',
    hypothesis:
      'A degraded feeder rations supply across the station; combined with elevated inflow the primary sump fills faster than either condition alone.',
    severity: 'medium',
    build: (baseline, mine, nowMs) => {
      const feeder = primaryFeeder(mine);
      const sump = primarySump(mine);
      return {
        name: `Degraded ${feeder?.name ?? 'feeder'} + wet shift`,
        description:
          `${feeder?.name ?? 'Primary feeder'} is degraded from scenario start and rainfall multiplier is 1.3. ${sump?.name ?? 'Primary sump'} inflow rises while its pumps share a rationed supply.`,
        hypothesis:
          'Partial supply plus elevated inflow overwhelms the primary station before any single threshold is crossed.',
        createdBy: 'Demonstration library',
        nowMs,
        seed: baseline.seed + 606,
        tags: ['electrical', 'hydrology'],
        overrides: {
          feederOverrides: feeder ? { [feeder.id]: { status: 'degraded' as const } } : {},
          assumptions: { rainfallScenarioMultiplier: 1.3 },
        },
      };
    },
  },
];

export function buildLibrary(baseline: Scenario, mine: MineDefinition, nowMs: number): Scenario[] {
  return SCENARIO_TEMPLATES.map((template, index) => {
    const options = template.build(baseline, mine, nowMs);
    const scenario = cloneScenario(baseline, options);
    return {
      ...scenario,
      id: `scn-lib-${index + 1}`,
      tags: [...scenario.tags, `template:${template.id}`],
    };
  });
}

export function createBaseline(nowMs: number): Scenario {
  return { ...createBaselineScenario(nowMs), overrides: emptyOverrides() };
}
