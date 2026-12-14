import { Suspense, useEffect, useMemo, useState } from 'react';
import { NavLink, Outlet, useLocation } from 'react-router-dom';
import {
  ChevronRight,
  Cpu,
  ExternalLink,
  Gauge,
  Lock,
  Menu,
  Pause,
  PanelRightClose,
  PanelRightOpen,
  Play,
  RotateCcw,
  SkipForward,
  X,
} from 'lucide-react';
import { useMineStore, SIM_SECONDS_PER_REAL_SECOND } from '../store/mineStore';
import { useActiveScenario, useCapabilities, useIncidents, useSimClock } from '../store/hooks';
import { Badge, Button, IconButton, Select, cx } from '../design-system';
import { AssetInspector } from '../components/AssetInspector';
import { AnalysisLoading, AnalysisStatus } from '../components/AnalysisFeedback';
import { EngineeringErrorBoundary } from '../components/EngineeringErrorBoundary';
import { analysisScope, cancelOtherAnalysisScopes } from '../store/analysisJobs';
import { SimulationBanner } from '../components/SimulationBanner';
import { Toasts } from '../components/Toasts';
import { MODULES, MODULE_GROUPS, moduleByPath } from './modules';
import { ROLES, ROLE_SIMULATOR_NOTICE } from '../domain/roles';
import { formatTimestamp } from '../domain/units';
import type { UserRole } from '../domain/types';

const SPEEDS = [1, 4, 16, 60];

type AuthSession = { name: string; role: UserRole; signedInAt: number };
const AUTH_KEY = 'mineos.auth';
function loadAuth(): AuthSession | null { try { return JSON.parse(localStorage.getItem(AUTH_KEY) || 'null'); } catch { return null; } }

export function AppShell() {
  const location = useLocation();
  const mine = useMineStore((s) => s.mine);
  const scenario = useActiveScenario();
  const scenarios = useMineStore((s) => s.scenarios);
  const switchScenario = useMineStore((s) => s.switchScenario);
  const running = useMineStore((s) => s.running);
  const speed = useMineStore((s) => s.speed);
  const setRunning = useMineStore((s) => s.setRunning);
  const setSpeed = useMineStore((s) => s.setSpeed);
  const stepOnce = useMineStore((s) => s.stepOnce);
  const resetActiveScenario = useMineStore((s) => s.resetActiveScenario);
  const selection = useMineStore((s) => s.selection);
  const role = useMineStore((s) => s.role);
  const setRole = useMineStore((s) => s.setRole);
  const setReplayIndex = useMineStore((s) => s.setReplayIndex);
  const incidents = useIncidents();
  const clock = useSimClock();
  const capabilities = useCapabilities();
  const operatingMode = useMineStore((s) => s.operatingMode);
  const pilot = useMineStore((s) => s.pilot);

  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [navOpen, setNavOpen] = useState(false);
  const [scenarioOpen, setScenarioOpen] = useState(false);
  const [auth, setAuth] = useState<AuthSession | null>(() => loadAuth());
  const [loginName, setLoginName] = useState('');
  const [loginRole, setLoginRole] = useState<UserRole | null>(null);

  useEffect(() => {
    if (auth) {
      setRole(auth.role);
      useMineStore.setState({ actorName: auth.name || useMineStore.getState().actorName });
    }
  }, [auth, setRole]);

  const signIn = () => {
    if (!loginRole || !loginName.trim()) return;
    const session: AuthSession = { name: loginName.trim(), role: loginRole, signedInAt: Date.now() };
    try { localStorage.setItem(AUTH_KEY, JSON.stringify(session)); } catch {}
    setAuth(session);
  };
  const signOut = () => { try { localStorage.removeItem(AUTH_KEY); } catch {} setAuth(null); };

  const activeModule = moduleByPath(location.pathname);
  const openIncidents = useMemo(
    () => incidents.filter((i) => i.state !== 'closed' && i.state !== 'resolved').length,
    [incidents],
  );

  useEffect(() => {
    setNavOpen(false);
    setScenarioOpen(false);
    cancelOtherAnalysisScopes(analysisScope());
  }, [location.pathname, location.search]);

  useEffect(() => {
    if (selection.assetId) setInspectorOpen(true);
  }, [selection.assetId]);

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest('button, input, select, textarea, [role="button"], [contenteditable="true"]')) return;
      if (event.code === 'Space') {
        event.preventDefault();
        setRunning(!useMineStore.getState().running);
      }
      if (event.key === 'Escape') {
        setScenarioOpen(false);
        setNavOpen(false);
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [setRunning]);

  if (!auth) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-ink-950 p-4 text-ink-100">
        <div className="w-full max-w-md rounded-[2px] border border-[color:var(--hairline)] bg-ink-900 p-4 shadow-lift">
          <div className="mb-2 flex items-center gap-2"><span className="grid h-8 w-8 place-items-center rounded-[2px] border border-brand-copper bg-brand-copper font-display text-[11px] font-bold text-ink-950">MO</span><div><div className="font-mono text-[11px] uppercase tracking-[0.2em]">Mine OS Pilot Access</div><div className="text-[10px] text-ink-500">Local role-based sign-in (pilot ops). Not enterprise IAM.</div></div></div>
          <div className="space-y-2">
            <label className="block"><div className="mb-1 font-mono text-[9px] uppercase tracking-[0.1em] text-ink-500">Operator name</div><input value={loginName} onChange={e => setLoginName(e.target.value)} className="w-full rounded-[2px] border border-[color:var(--hairline)] bg-ink-950 px-2 py-1.5 text-[12px] text-ink-100" placeholder="Your name" /></label>
            <label className="block"><div className="mb-1 font-mono text-[9px] uppercase tracking-[0.1em] text-ink-500">Role</div><select value={loginRole ?? ''} onChange={e => setLoginRole(e.target.value as UserRole)} className="w-full rounded-[2px] border border-[color:var(--hairline)] bg-ink-950 px-2 py-1.5 text-[12px] text-ink-100"><option value="" disabled>Select a role</option>{ROLES.map(r => <option key={r.id} value={r.id}>{r.title}</option>)}</select></label>
            <div className="flex gap-1.5 pt-1"><Button variant="primary" disabled={!loginRole || !loginName.trim()} onClick={signIn}>Sign in</Button><NavLink to="/" className="inline-flex items-center rounded-[2px] border border-[color:var(--hairline)] px-2 py-1.5 font-mono text-[10px] text-ink-300 hover:text-ink-100">Back</NavLink></div>
            <p className="text-[10px] text-ink-500">Session is stored locally for this browser. Core engine/calculations unchanged.</p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-ink-950 text-ink-100">
      <SimulationBanner />

      <header className="flex h-[50px] shrink-0 items-center gap-2 border-b border-[color:var(--hairline)] bg-ink-900 px-2.5">
        <IconButton label="Toggle navigation" onClick={() => setNavOpen((open) => !open)} className="lg:hidden">
          <Menu size={15} />
        </IconButton>

        <NavLink to="/app" className="flex shrink-0 items-center gap-2 pr-1">
          <span className="grid h-7 w-7 place-items-center rounded-[2px] border border-brand-copper bg-brand-copper font-display text-[11px] font-bold tracking-tight text-ink-950">
            MO
          </span>
          <span className="hidden leading-none sm:block">
            <span className="block font-mono text-[10.5px] uppercase tracking-[0.28em] text-ink-100">Mine OS</span>
            <span className="mt-1 block font-mono text-[8.5px] uppercase tracking-[0.16em] text-ink-500">
              {mine.name} · {mine.location}
            </span>
          </span>
        </NavLink>

        <div className="mx-2 hidden h-6 w-px bg-[color:var(--hairline)] md:block" />

        <div className="hidden min-w-0 md:block">
          <div className="font-mono text-[9px] uppercase tracking-[0.16em] text-ink-500">
            {activeModule.group} / {activeModule.label}
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-1.5 font-mono text-[9.5px] text-ink-400">
            <span>{formatTimestamp(clock.atMs)}</span>
            <span className="text-ink-600">·</span>
            <span>T+{clock.elapsedSec < 3600 ? `${Math.floor(clock.elapsedSec / 60)}m` : `${(clock.elapsedSec / 3600).toFixed(2)}h`}</span>
            <span className="text-ink-600">·</span>
            <span className={running ? 'text-signal-green' : 'text-ink-500'}>{running ? `${speed}× simulation` : 'simulation paused'}</span>
            <span className="text-ink-600">·</span>
            <span className={operatingMode === 'operational' ? 'text-signal-amber' : 'text-signal-green'}>{operatingMode === 'operational' ? 'operational' : 'test/read-only'}</span>
            <span className="text-ink-600">·</span>
            <span className="max-w-[220px] truncate" title={pilot.mode === 'live-gateway' ? (pilot.gatewayUrl || 'live gateway') : pilot.mode}>{pilot.mode === 'live-gateway' ? 'live gateway' : pilot.mode === 'pilot-replay' ? 'pilot replay' : 'synthetic'}</span>
          </div>
        </div>

        <div className="ml-auto flex items-center gap-1.5">
          <div className="hidden items-center rounded-[2px] border border-[color:var(--hairline)] bg-ink-950 p-0.5 md:flex">
            <button
              onClick={() => setRunning(!running)}
              className="flex items-center gap-1 rounded-[1px] px-2 py-1 font-mono text-[9.5px] uppercase tracking-[0.12em] text-ink-300 hover:bg-ink-800 hover:text-ink-50"
              title="Run or pause the deterministic simulation (Space)"
            >
              {running ? <Pause size={11} /> : <Play size={11} />}
              {running ? 'pause' : 'run'}
            </button>
            <button
              onClick={() => stepOnce()}
              className="flex items-center gap-1 rounded-[1px] px-1.5 py-1 font-mono text-[9.5px] uppercase tracking-[0.12em] text-ink-400 hover:bg-ink-800 hover:text-ink-50"
              title="Advance one simulation step"
            >
              <SkipForward size={11} />
            </button>
            <div className="mx-0.5 h-4 w-px bg-[color:var(--hairline)]" />
            {SPEEDS.map((option) => (
              <button
                key={option}
                onClick={() => setSpeed(option)}
                className={cx(
                  'rounded-[1px] px-1.5 py-1 font-mono text-[9.5px] tabular-nums',
                  speed === option ? 'bg-ink-700 text-ink-50' : 'text-ink-500 hover:text-ink-200',
                )}
              >
                {option}×
              </button>
            ))}
          </div>

          <div className="relative">
            <Button
              variant="outline"
              size="sm"
              onClick={() => setScenarioOpen((open) => !open)}
              className="max-w-[200px]"
            >
              <span className="truncate">{scenario.name}</span>
              <ChevronRight size={11} className={cx('transition-transform', scenarioOpen && 'rotate-90')} />
            </Button>
            {scenarioOpen && (
              <>
                <div className="fixed inset-0 z-30" onClick={() => setScenarioOpen(false)} />
                <div className="absolute right-0 z-40 mt-1 w-[320px] rounded-[2px] border border-ink-600 bg-ink-900 p-1.5 shadow-lift">
                  <div className="label-micro px-1.5 py-1">Scenario branches</div>
                  {scenarios.map((item) => (
                    <button
                      key={item.id}
                      onClick={() => {
                        switchScenario(item.id);
                        setReplayIndex(null);
                        setScenarioOpen(false);
                      }}
                      className={cx(
                        'flex w-full items-start gap-2 rounded-[2px] px-1.5 py-1.5 text-left hover:bg-ink-800',
                        item.id === scenario.id && 'bg-ink-800',
                      )}
                    >
                      <span
                        className={cx(
                          'mt-1 h-1.5 w-1.5 shrink-0 rounded-full',
                          item.isBaseline ? 'bg-ink-400' : 'bg-signal-cyan',
                        )}
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[12px] text-ink-100">{item.name}</span>
                        <span className="mt-0.5 block font-mono text-[9px] uppercase tracking-[0.1em] text-ink-500">
                          {item.isBaseline ? 'baseline · immutable' : `branch of ${item.parentId ?? 'baseline'}`}
                        </span>
                      </span>
                    </button>
                  ))}
                  <div className="mt-1 border-t border-[color:var(--hairline)] pt-1">
                    <NavLink
                      to="/app/scenarios"
                      className="flex items-center justify-between rounded-[2px] px-1.5 py-1.5 text-[11px] text-ink-300 hover:bg-ink-800 hover:text-ink-50"
                    >
                      Open Scenario Lab
                      <ChevronRight size={11} />
                    </NavLink>
                  </div>
                </div>
              </>
            )}
          </div>

          <Button size="sm" variant="ghost" onClick={() => resetActiveScenario()} title="Reset this scenario to its starting state">
            <RotateCcw size={11} />
          </Button>

          <div className="hidden items-center gap-1.5 rounded-[2px] border border-[color:var(--hairline)] px-1.5 py-1 xl:flex">
            <Gauge size={11} className="text-ink-500" />
            <Select
              value={role}
              onChange={(event) => setRole(event.target.value as UserRole)}
              className="!h-5 !border-0 !bg-transparent !px-0 !text-[10px]"
              aria-label="Role simulator"
            >
              {ROLES.map((definition) => (
                <option key={definition.id} value={definition.id}>
                  {definition.title}
                </option>
              ))}
            </Select>
          </div>

          <IconButton label="Toggle inspector" onClick={() => setInspectorOpen((open) => !open)}>
            {inspectorOpen ? <PanelRightClose size={14} /> : <PanelRightOpen size={14} />}
          </IconButton>

          <Button size="sm" variant="ghost" onClick={signOut} title="Sign out (pilot auth)">Sign out</Button>
          <NavLink
            to="/"
            className="hidden items-center gap-1 rounded-[2px] px-1.5 py-1 font-mono text-[9px] uppercase tracking-[0.14em] text-ink-500 hover:text-ink-200 sm:flex"
          >
            Public site <ExternalLink size={9} />
          </NavLink>
        </div>
      </header>

      <div className="flex min-h-0 flex-1">
        {navOpen && <div className="fixed inset-0 z-30 bg-ink-950 lg:hidden" onClick={() => setNavOpen(false)} />}

        <aside
          className={cx(
            'flex w-[212px] shrink-0 flex-col border-r border-[color:var(--hairline)] bg-ink-950',
            'fixed inset-y-0 left-0 z-40 pt-[24px] transition-transform lg:static lg:z-auto lg:translate-x-0 lg:pt-0',
            navOpen ? 'translate-x-0' : '-translate-x-full',
          )}
        >
          <div className="flex items-center justify-between px-3 py-2 lg:hidden">
            <span className="font-mono text-[10px] uppercase tracking-[0.2em] text-ink-400">Navigation</span>
            <IconButton label="Close navigation" onClick={() => setNavOpen(false)}>
              <X size={14} />
            </IconButton>
          </div>
          <nav className="min-h-0 flex-1 overflow-y-auto px-1.5 py-2">
            {MODULE_GROUPS.map((group) => (
              <div key={group} className="mb-3">
                <div className="label-micro px-2 pb-1">{group}</div>
                <div className="space-y-[1px]">
                  {MODULES.filter((module) => module.group === group).map((module) => {
                    const Icon = module.icon;
                    const allowed = capabilities.can(module.capability);
                    return (
                      <NavLink
                        key={module.id}
                        to={module.path}
                        end={module.path === '/app'}
                        className={({ isActive }) =>
                          cx(
                            'group relative flex items-center gap-2 rounded-[2px] px-2 py-[7px] text-[13px] font-medium transition-colors',
                            isActive
                              ? 'bg-ink-800 text-ink-50'
                              : 'text-ink-400 hover:bg-ink-900 hover:text-ink-100',
                          )
                        }
                      >
                        {({ isActive }) => (
                          <>
                            {isActive && (
                              <span className="absolute left-0 top-1/2 h-3.5 w-[2px] -translate-y-1/2 bg-signal-cyan" />
                            )}
                            <Icon size={13} className={isActive ? 'text-signal-cyanBright' : 'text-ink-500 group-hover:text-ink-300'} />
                            <span className="truncate">{module.short}</span>
                            {module.id === 'incidents' && openIncidents > 0 && (
                              <span className="ml-auto rounded-[2px] border border-signal-red bg-ink-800 px-1 font-mono text-[9px] text-signal-red">
                                {openIncidents}
                              </span>
                            )}
                            {!allowed && <Lock size={9} className="ml-auto text-ink-600" />}
                          </>
                        )}
                      </NavLink>
                    );
                  })}
                </div>
              </div>
            ))}
          </nav>

          <div className="shrink-0 border-t border-[color:var(--hairline)] px-2.5 py-2">
            <div className="flex items-center gap-1.5">
              <Cpu size={11} className="text-ink-500" />
              <span className="font-mono text-[9px] uppercase tracking-[0.14em] text-ink-500">Engine</span>
              <span className="ml-auto font-mono text-[9px] text-ink-400">v2.0 · deterministic</span>
            </div>
            <p className="mt-1 text-[9px] leading-snug text-ink-600">
              {SIM_SECONDS_PER_REAL_SECOND} sim-s per real-s at 1×. {ROLE_SIMULATOR_NOTICE}
            </p>
          </div>
        </aside>

        <main className="min-w-0 flex-1 overflow-y-auto">
          <div className="mx-auto w-full max-w-[1560px] px-3 py-3 md:px-4 md:py-4">
            <AnalysisStatus />
            <EngineeringErrorBoundary key={location.pathname + location.search}>
              <Suspense fallback={<AnalysisLoading />}><Outlet /></Suspense>
            </EngineeringErrorBoundary>
          </div>
        </main>

        {inspectorOpen && (
          <>
            <div className="fixed inset-0 z-40 bg-ink-950 xl:hidden" onClick={() => setInspectorOpen(false)} />
            <aside className="fixed inset-y-0 right-0 z-50 w-[336px] max-w-[90vw] border-l border-[color:var(--hairline)] bg-ink-900 shadow-lift xl:static xl:z-auto xl:w-[320px] xl:shadow-none">
              <div className="flex items-center justify-between border-b border-[color:var(--hairline)] px-3 py-1.5 xl:hidden">
                <span className="font-mono text-[9px] uppercase tracking-[0.16em] text-ink-400">Inspector</span>
                <IconButton label="Close inspector" onClick={() => setInspectorOpen(false)}>
                  <X size={13} />
                </IconButton>
              </div>
              <AssetInspector />
            </aside>
          </>
        )}
      </div>

      <Toasts />
      <div className="pointer-events-none fixed bottom-1 left-1 z-20 hidden items-center gap-1.5 font-mono text-[8.5px] uppercase tracking-[0.14em] text-ink-600 lg:flex">
        <Badge tone={scenario.isBaseline ? 'neutral' : 'cyan'} dot>
          {scenario.isBaseline ? 'baseline scenario' : 'branch scenario'}
        </Badge>
        <span>role: {capabilities.title}</span>
      </div>
    </div>
  );
}
