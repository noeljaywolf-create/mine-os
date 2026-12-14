# Mining Problems Research — and Where MINE OS Stands

_Research synthesis (web sources, Dec 2026 search) mapped honestly against the
current MINE OS build. Rule from the product owner: **no misleading information.**
Every claim below about MINE OS describes what the code actually does today;
gaps are stated as gaps._

## Executive summary

Six problem clusters dominate mining operations risk today. MINE OS already
addresses the first four partially (simulated, synthetic-data basis); the
largest gaps are field calibration, automated control proving, tailings/water
governance beyond the underground boundary, and enterprise backend services.

| # | Problem cluster | Severity evidence (one line) | MINE OS today | Biggest gap |
|---|---|---|---|---|
| 1 | Dewatering failure → flooding | One SA mine lost 8 production days (~R30m) to a dewatering column failure; static flood-time methods can overestimate safe time by ~3× | Dynamic simulation, forecasts, pump curves, backup analysis | Field-calibrated inflow/curves; wet-season design events per site |
| 2 | Power instability & backup economics | Diesel generation 6–8× grid cost in SA; dewatering is life-safety-critical load that must be shed last | Feeder allocation, generator/battery endurance, shed planner | Auto-transfer logic, genset telemetry (real fuel/SOC), tariff/demand-charge modelling |
| 3 | Unplanned downtime economics | 44% of industrial leaders report monthly interruptions; up to $500k/h; maintenance is 30–40% of site running costs | Incident traceability, degradation model, proof coverage | Predictive maintenance from real condition data (vibration/temp models are synthetic references) |
| 4 | Pump wear, erosion, cavitation, off-BEP operation | Pumps use 18–28% of plant energy; off-best-efficiency operation is a primary wear driver | Per-pump curves, suction-K, duty points, health degradation | BEP operating-band configuration + off-BEP wear acceleration in the model |
| 5 | Tailings & site water governance | 257 TSF failures since 1915, ~2,650 deaths; failures are interacting technical+governance weaknesses; 79% of GISTM water-data gaps are simply missing data | Underground water balance only | TSF/water-balance module is out of current scope — needs partner/site system, not extrapolation |
| 6 | Skills shortage + digital fragmentation | Mining skills shortages grew 68.5% (2021–25, Australia); <26% of digital pilots scale, mines run 40–120 isolated platforms | Engineer challenges, configured integrations, single-state UI | Enterprise backend/IAM, historian-grade integration, change management |

---

## 1. Dewatering failure and flooding

**Evidence**
- A South African case-study mine stopped production for **8 days** after a dewatering column failure (≈R30m loss, FY2019). A calibrated digital twin (mean simulation error 4.2%) plus redundancy and centralised control produced **zero flood-related production loss the following year** [NWU repository](https://repository.nwu.ac.za/items/7b233e9b-ca4d-489e-a6df-1a9c0061c05e).
- In a power-failure modelling study, the conventional static method predicted **67 hours** before the lowest level flooded; integrated dynamic simulation showed **22 hours** — a 67% method error that would have endangered lives and equipment if relied upon [NWU repository](https://repository.nwu.ac.za/bitstreams/6553d885-b90e-4712-917c-c9b80e2486de/download).
- Automated dewatering best-practice revision (extra instrumentation/protection, pumps kept within design specs) prevented overheating/cavitation failures, saved ~R6m electricity cost, and enabled real-time pump efficiency within 5% [NWU repository](https://repository.nwu.ac.za/items/637ac8be-bc03-4442-9c32-c3a71b366fc9/full).
- Groundwater control cost is dominated by energy: pumping 300,000 m³/day from 1 km depth needs ≈34 MW before losses [Gray, ACG](https://papers.acg.uwa.edu.au/d/2465_94_Gray/94_Gray.pdf).

**MINE OS today** — deterministic water balance per sump, per-sump forecasts with critical ETAs, pump/system curves solving the actual duty point against feeder power budgets, backup endurance + load-shed planner, wet-weather inflow pulses, and scenario stress templates. The dynamic-vs-static lesson is exactly why forecasts here step the coupled system instead of extrapolating a single sump level.

**Gaps / next (P0–P1)**
- Site calibration workflow: pilot backtest already compares predicted vs observed (MAE) — promote it to a **calibration gate** (no operational reliance until backtest error is within a configured bound).
- Wet-season design event per site (inflow pulse templates exist; add named storm-event presets from site config).
- Redundancy proof panel: N+1 pump/feeder/single-failure checks as a one-click resilience verdict (partially in Engineering Lab comparisons today).

## 2. Power instability, backup economics, load shedding as a safety scheme

**Evidence**
- South African mining spent ~R3bn on diesel generation in 2024; diesel at R18–25/kWh vs grid R2.50–3.50/kWh is a 6–8× penalty; hybrid solar-BESS-diesel cuts cost 40–70% [SOCO Energy](https://www.soco.energy/blogs/article-mining-solar).
- Dewatering deserves critical-load status: pumps ranked just below life-safety, ahead of the concentrator; priority **must be written into the load-shedding scheme**, sized for wet-season peak (inflow can be several× dry-season), and standby sets at the pumps whose loss floods fastest [USP&E](https://africagenerators.com/2026/12/02/mine-dewatering-power-supply-africa).
- Load shedding’s damage goes beyond lost hours: equipment damage from surges, work stoppages, revenue loss, and poor underground connectivity are the recurring themes in SA operations studies [UJ/JEDEP](https://ujcontent.uj.ac.za/esploro/outputs/journalArticle/The-impact-of-load-shedding-on/9950205807691).

**MINE OS today** — feeder kVA→kW firm capacity, deterministic priority allocation (configured `loadPriority`), utility/generator/battery pools with SOC, endurance from configured fuel, ranked shed planner with sole-duty flags, and scenario backup flags. This matches the “priority written into the scheme” requirement conceptually.

**Gaps / next (P0–P1)**
- **Auto-transfer/auto-start logic is not modelled** — generator/battery connection is manual scenario flags. Add an explicit auto-start rule (utility loss → generator start → battery bridge) as a *simulated, labelled* mode before claiming it.
- Demand-charge / time-of-use tariff modelling (tariff is a single $/kWh today).
- Genset telemetry inputs (real fuel burn, runtime hours) via the Integrations gateway — endurance must switch from configured estimates to measured burn when available.

## 3. Unplanned downtime economics — reactive maintenance is the silent killer

**Evidence**
- ABB surveyed 3,600 senior decision-makers: **44% experience equipment interruptions at least monthly, 14% weekly**; most estimate $10k–$500k/hour cost; only 1 in 5 of those with weekly interruptions actually runs a proactive modernisation plan [ABB](https://new.abb.com/news/detail/129763/industrial-downtime-costs-up-to-500-000-per-hour-and-can-happen-every-week).
- Australian research puts average unplanned-downtime cost at **$281,879/hour**, maintenance at **30–40% of site running costs**, and shows planned repair of the same failure at a fraction of reactive cost (7 days reactive vs 1–2 days planned in a documented excavator case) [Amplis Research](https://amplis.io/research/real-cost-reactive-maintenance-mining).
- Predictive analytics case: early injector-wear detection on mining gensets → 98% unplanned-downtime reduction, $18m saved [Cummins](https://www.cummins.com/en-na/case-studies/preventech-predictive-analytics-boost-availability).

**MINE OS today** — incident detection/traceability, pump condition degradation model (now integrated), investigation workbench with counterfactuals, and proof coverage distinguishing measured-looking numbers from model outputs.

**Gaps / next (P1)**
- Condition-monitoring references (vibration/temperature) are **synthetic illustrative models**, clearly labelled — replace with per-pump calibrated baselines from pilot data before any predictive claim.
- Maintenance work-order linkage (CMMS connector is listed “not connected” in Integrations — honest today).

## 4. Pump wear, erosion, cavitation and off-BEP operation

**Evidence**
- Systematic review (2025): pumps consume **18–28% of plant energy** and ~7% of site water, yet are routinely overlooked; an availability/efficiency/water-utilisation triangle is proposed as a sustainability snapshot [Minerals Engineering systematic review](https://doi.org/10.1016/j.mineng.2025.109731).
- Erosion + cavitation are the two dominant centrifugal-pump deterioration mechanisms; both reshape impeller geometry, degrade head/efficiency and induce vibration that damages bearings/seals [PMC review](https://pmc.ncbi.nlm.nih.gov/articles/PMC7865773/).
- Operation far from best-efficiency point (BEP) concentrates wear: heavy-duty slurry guidance narrows the acceptable band to roughly **0.7–1.2 × QBEP**; optimised hydraulics report up to 6× wet-part life and ~10% efficiency gain [Myznikov/BMBP](http://tsold.upwr.edu.pl/ts17/files/proceedings/213%20Myznikov%20-%20Optimization%20of%20the%20Hydraulic%20Part%20of%20Slurry%20Pumps%20To%20increase%20Efficiency%20and%20Reduce%20Abrasive%20Wear.pdf).
- Solids above ~0.5% concentration can halve component life (≈5,000 h → ≈2,500 h) and cut head 8–10% [TAJET 2026](https://doi.org/10.37547/tajet/volume08issue06-07).

**MINE OS today** — per-pump solved duty points vs rated duty, suction-K restriction modelling, condition degradation, efficiency falloff — but **no BEP band**: `ratedFlowM3h` is the synthetic duty point, not a configured BEP.

**Next (P1, high value, honest):** add optional per-pump `bestEfficiencyFlowM3h` + acceptable band to site configuration; shade the band on pump curves; flag sustained off-band operation in Analytics/recommendations; accelerate degradation when off-band (configured multiplier). Until configured, show nothing — never infer BEP from rated flow silently.

## 5. Tailings and site-water governance (GISTM)

**Evidence**
- 257 TSF failures since 1915 released ~250 Mm³, killed ~2,650 people; failures arise from **interacting** geotechnical, hydrological, operational and governance weaknesses — monitoring only reduces risk when tied to explicit trigger-action-response decisions [Nature Reviews Earth & Environment](https://www.nature.com/articles/s43017-024-00576-4).
- GISTM conformance (ICMM, Aug 2025): 558 facilities full / 278 partial of 836; highest-consequence facilities lead, smaller ones lag at 53–65% [ICMM Tailings Progress Report](https://pimcore.icmm.com/website/publications/pdfs/innovation/2025/tailings-progress-report.pdf).
- Water-data gap analysis: **79% of GISTM water-topic deficiencies are simply missing data** [IMWA 2025](https://www.imwa.info/docs/imwa_2025/IMWA2025_Leahy_1082.pdf).
- ICMM guidance: keep clean water off tailings, know every inflow/outflow, sitewide emergency preparedness including power loss [ICMM Tailings Management](https://hub.icmm.com/website/publications/pdfs/environmental-stewardship/2021/guidance_tailings-management.pdf).

**MINE OS today** — underground sump water balance only. **TSF is out of scope and must not be implied.** If pursued: separate surface water-balance/TSF module with pond level, beach/freeboard proxies, TARPs linked to incidents, and GISTM-aligned evidence registers — a partner/site engineering engagement, not a UI claim.

## 6. Skills shortage, digital fragmentation, adoption barriers

**Evidence**
- Mining skills shortages grew **68.5% between 2021–2025** (Australia); mining/electrical/geoscience occupations are in sustained shortage [AUSMASA 2026](https://ausmasa.org.au/media/z1id5ff4/mining-workforce-insights-report-2026.pdf).
- GMG Santiago Forum 2026: **<26% of digital pilots scale**; mines run **40–120 isolated platforms**; interoperability SCADA→MES→ERP→Cloud and workforce capability — not technology — are the decisive barriers [GMG](https://gmggroup.org/wp-content/uploads/2026/06/GMG-Santiago-2026-Forum-report.pdf).
- PwC SA (2026): skills, not technology, are the main AI constraint; focused use cases delivered 10–15% productivity gains [PwC](https://www.pwc.co.za/en/publications/ten-insights-into-4ir.html).

**MINE OS today** — single-state UI (one canonical model), configuration-driven integrations instead of code-per-site, engineer challenges for skills. **Gaps:** enterprise backend/IAM/audit (skeleton only), historian/CMMS connectors (listed, not connected), and change-management in deployment — these are programme items, not features to fake.

---

## Prioritised roadmap (value × readiness)

**P0 — trust & safety (do next)**
1. Calibration gate: pilot backtest must pass a configured error bound before forecasts are presented as decision-grade (today: “uncalibrated” badge only).
2. Control readiness: gateway commissioning checklist mapped 1:1 from the Energy control inventory to gateway tags (exists in Governance; extend per-device).
3. Wet-season design event per site config + N+1 resilience verdict panel.

**P1 — operational value**
4. BEP band configuration + off-BEP flagging/degradation acceleration (section 4).
5. Auto-transfer simulated mode (utility loss → battery bridge → generator start) with explicit labelling.
6. Demand-charge/time-of-use tariff + energy-per-tonne/water KPIs in Analytics.
7. Load-priority editor (the config field exists; no UI yet) feeding the shed planner order.

**P2 — strategic**
8. TSF/site-water module scoping with a tailings engineer (GISTM evidence register) — do not bolt onto underground model by analogy.
9. Backend build-out: API + Postgres + SSO/RBAC + audit, Temporal wiring of the existing scaffolds, CMMS/historian connectors.
10. Predictive-maintenance calibration from real vibration/temperature baselines per pump.

## What MINE OS must never claim
- Measured fuel, SOC, vibration or efficiency where only configured/synthetic references exist.
- Flood-safety times from static arithmetic (use the coupled dynamic forecast; label horizon + assumptions).
- Real-time control of generators/inverters/feeders until a commissioned gateway, interlock proving and Operational-mode dispatch are demonstrated per site.
- Tailings safety from an underground dewatering model.
