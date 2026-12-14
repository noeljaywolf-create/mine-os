import type {
  Asset,
  AssetDependency,
  ElectricalFeeder,
  MineLevel,
  ProductionZone,
  Pump,
  Sensor,
  Sump,
} from './types';
import type { MaterialHandlingModel } from './engineering';

/**
 * A processing facility modelled as an asset with its own production model.
 */
export interface PlantDefinition {
  id: string;
  name: string;
  /** Tonnes per hour at design throughput. */
  designRateTph: number;
  /** Share of production that must reach the plant to sustain site rate. */
  criticalSharePct: number;
  /** Feeder whose services allocation gates processing power. Site configuration. */
  feederId?: string;
  levelId: string;
  twinPosition: { x: number; y: number };
  description: string;
}

/** Site electrical supply configuration. All values are site data, never code defaults. */
export interface ElectricalSupply {
  utilityName: string;
  /** Display name of the configured backup generator. Site configuration. */
  generatorName?: string;
  /** Total upstream utility source budget (kW). */
  utilityCapacityKw: number;
  /** Configured backup generator rating (kW) used when no scenario override is set. */
  generatorCapacityKw: number;
  /** Default power factor for kVA→kW conversion. */
  powerFactor: number;
  /** Supply fraction applied to a degraded feeder. */
  degradedSupplyRatio: number;
  /** Minimum supply ratio floor in feeder overload rationing. */
  minSupplyRatio: number;
  /** Usable generator fuel capacity (litres). Site configuration; endurance is only estimated when configured. */
  fuelCapacityLitres?: number;
  /** Generator fuel consumption (litres per kWh generated). Site configuration. */
  fuelConsumptionLitresPerKwh?: number;
  /** Standalone battery/inverter source. Site configuration; SOC is modelled in the engine when present. */
  battery?: {
    name?: string;
    /** Inverter discharge rating (kW). */
    capacityKw: number;
    /** Usable energy capacity (kWh). */
    energyCapacityKwh: number;
    /** Charge at scenario start (kWh). Defaults to full when omitted. */
    initialChargeKwh?: number;
  };
}

/**
 * The canonical, synthetic mine model.
 *
 * Every identifier here is stable and referenced by the simulation engine, the
 * digital twin, the dependency graph and the reports. Geometry is explicitly
 * synthetic — a schematic arrangement for demonstration, not a surveyed mine.
 */
export interface MineDefinition {
  materialHandling?: MaterialHandlingModel;
  /** Site electrical supply configuration. */
  electricalSupply?: ElectricalSupply;
  id: string;
  name: string;
  location: string;
  description: string;
  /** Explicit statement surfaced everywhere the twin is shown. */
  geometryDisclaimer: string;
  levels: MineLevel[];
  zones: ProductionZone[];
  sumps: Sump[];
  pumps: Pump[];
  feeders: ElectricalFeeder[];
  sensors: Sensor[];
  assets: Asset[];
  dependencies: AssetDependency[];
  plant: PlantDefinition;
  /** Orebody outline used by the twin (synthetic). */
  orebodyOutline: Array<[number, number]>;
  /** Surface facility outlines (synthetic). */
  surfaceFacilities: Array<{ id: string; name: string; polygon: Array<[number, number]> }>;
}
