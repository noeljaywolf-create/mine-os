import type { Assumptions } from '../domain/types';

/**
 * Default engineering assumptions.
 *
 * Every number here is illustrative and synthetic. They exist so that the
 * consequences of a modelled state change can be expressed in physical and
 * commercial terms, and so that a user can change them and immediately see the
 * effect. They are NOT site data and must be re-derived from real operating
 * data before any operational use.
 */
export const DEFAULT_ASSUMPTIONS: Assumptions = {
  valuePerTonneUSD: 78,
  operatingCostPerHourUSD: 4200,
  fixedOverheadPerHourUSD: 18500,
  inflowUncertaintyPct: 18,
  rainfallScenarioMultiplier: 1,
  forecastHorizonHours: 24,
  timeStepSeconds: 60,
  restartRampHours: 0.75,
  sensorConfidenceDiscount: 0.35,
  pumpDegradationPerHour: 0.0004,
  crewCalloutCostUSD: 2400,
  energyTariffUSDPerKwh: 0.14,
  plannedShiftHours: 24,
  shiftStartHour: 0,
  inflowNoiseAmplitude: 0.03,
  maxInflowUncertaintyPct: 90,
  degradedUncertaintyMultiplier: 2,
  recoveryThroughputFraction: 0.95,
  recoverySustainSec: 900,
  recoveryMaxSampleGapSec: 300,
  recoveryStorageToleranceM3: 0.01,
  pumpDegradedHealthThreshold: 0.65,
  maximumPumpSwitches: 2,
  requiredReservePumps: 0,
  forecastLevelSensorWeight: 0.7,
  forecastPressureSensorWeight: 0.3,
  staleFreshnessFactor: 0.45,
  expiredFreshnessFactor: 0.1,
  calibrationMaxRelMaePct: 15,
  calibrationMinSamples: 3,
};

export const ASSUMPTION_LABELS: Record<keyof Assumptions, string> = {
  valuePerTonneUSD: 'Realised value per tonne (USD)',
  operatingCostPerHourUSD: 'Idle operating cost per hour (USD)',
  fixedOverheadPerHourUSD: 'Site fixed overhead per hour (USD)',
  inflowUncertaintyPct: 'Inflow uncertainty band (± %)',
  rainfallScenarioMultiplier: 'Rainfall / inflow scenario multiplier',
  forecastHorizonHours: 'Forecast horizon (hours)',
  timeStepSeconds: 'Simulation time step (seconds)',
  restartRampHours: 'Production restart ramp (hours)',
  sensorConfidenceDiscount: 'Confidence penalty for stale instrumentation',
  pumpDegradationPerHour: 'Pump degradation per operating hour',
  crewCalloutCostUSD: 'Crew call-out cost (USD)',
  energyTariffUSDPerKwh: 'Electrical tariff (USD per kWh)',
  plannedShiftHours: 'Planned shift (hours per day)',
  shiftStartHour: 'Shift start hour (sim clock)',
  inflowNoiseAmplitude: 'Deterministic inflow noise amplitude',
  maxInflowUncertaintyPct: 'Maximum inflow uncertainty band (%)',
  degradedUncertaintyMultiplier: 'Uncertainty widening when instrumentation is degraded',
  recoveryThroughputFraction: 'Recovery throughput fraction required',
  recoverySustainSec: 'Recovery sustain time (seconds)',
  recoveryMaxSampleGapSec: 'Maximum recovery sample gap (seconds)',
  recoveryStorageToleranceM3: 'Recovery storage tolerance (m³)',
  pumpDegradedHealthThreshold: 'Pump condition classified as degraded below',
  maximumPumpSwitches: 'Maximum pump switches in a strategy comparison',
  requiredReservePumps: 'Required standby reserve in a strategy comparison',
  forecastLevelSensorWeight: 'Forecast weight for level sensor contributions',
  forecastPressureSensorWeight: 'Forecast weight for pressure sensor contributions',
  staleFreshnessFactor: 'Confidence factor for stale contributions',
  expiredFreshnessFactor: 'Confidence factor for expired contributions',
  calibrationMaxRelMaePct: 'Calibration gate max relative error (%)',
  calibrationMinSamples: 'Calibration gate min samples per sensor',
};

export const ASSUMPTION_DESCRIPTIONS: Record<keyof Assumptions, string> = {
  valuePerTonneUSD:
    'Illustrative realised value of a tonne of ore. Used to convert modelled production loss into an exposure figure.',
  operatingCostPerHourUSD:
    'Variable and standby cost that continues while production is restricted. Applied to restricted hours.',
  fixedOverheadPerHourUSD:
    'Unavoidable site cost over the event window. Reported separately because it is not a consequence of the disruption.',
  inflowUncertaintyPct:
    'Half-width of the modelled inflow band. The forecast band is produced by re-running the balance with inflow scaled by ± this value.',
  rainfallScenarioMultiplier:
    'Multiplier applied to the rainfall-sensitive portion of sump inflow. 1.0 is the modelled baseline.',
  forecastHorizonHours: 'How far ahead the deterministic water forecast projects.',
  timeStepSeconds: 'Integration step for the water balance. Smaller steps improve integration accuracy.',
  restartRampHours:
    'Time for a production zone to recover full throughput after the constraint is removed.',
  sensorConfidenceDiscount:
    'How much a stale sensor reduces the confidence of every forecast that depends on it.',
  pumpDegradationPerHour:
    'Incremental reduction of pump health per operating hour, used for reliability trend modelling.',
  crewCalloutCostUSD:
    'One-off cost of mobilising a response crew, applied when a mitigation is executed.',
  energyTariffUSDPerKwh:
    'Illustrative industrial tariff used to convert modelled pumping energy into a cost figure.',
  plannedShiftHours:
    'Default scheduled production hours per day when a scenario does not set its own shift.',
  shiftStartHour:
    'Sim-clock hour at which the planned shift starts, used with the planned shift duration.',
  inflowNoiseAmplitude:
    'Amplitude of the deterministic per-step inflow variation applied to each sump.',
  maxInflowUncertaintyPct:
    'Cap applied to the modelled inflow uncertainty band percentage.',
  degradedUncertaintyMultiplier:
    'Factor by which the uncertainty band widens when contributing instrumentation is degraded.',
  recoveryThroughputFraction:
    'Zone and plant throughput fraction that must be restored to confirm recovery.',
  recoverySustainSec:
    'How long recovery conditions must hold continuously before recovery is confirmed.',
  recoveryMaxSampleGapSec:
    'Largest sampled-frame gap permitted inside a recovery confirmation window.',
  recoveryStorageToleranceM3:
    'Tolerance on storage growth permitted inside a recovery confirmation window.',
  pumpDegradedHealthThreshold:
    'Pump condition below which runtime status is classified as degraded.',
  maximumPumpSwitches:
    'Default switching constraint applied in recovery strategy comparisons when a scenario does not set its own.',
  requiredReservePumps:
    'Default conditional standby reserve required in strategy comparisons when a scenario does not set its own.',
  forecastLevelSensorWeight:
    'Weight given to a level sensor in a sump forecast confidence index.',
  forecastPressureSensorWeight:
    'Weight given to a pressure sensor in a sump forecast confidence index.',
  staleFreshnessFactor:
    'Factor applied to a stale sensor confidence when weighting forecast confidence.',
  expiredFreshnessFactor:
    'Factor applied to an expired sensor confidence when weighting forecast confidence.',
  calibrationMaxRelMaePct:
    'Maximum allowed relative error between the latest pilot observation and the model reference for calibration to pass.',
  calibrationMinSamples:
    'Minimum pilot samples a sensor must have before the calibration gate evaluates it.',
};
