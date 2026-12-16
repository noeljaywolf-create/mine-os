import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useMineStore, type ControlAccess } from '../store/mineStore';

const GATEWAY = 'http://gateway.test';

function store() {
  return useMineStore.getState();
}

function resetPosture() {
  store().setRole('dewatering-engineer');
  const st = store();
  useMineStore.setState({ pilot: { ...st.pilot, gatewayUrl: null }, controlIntents: [] });
  store().setControlAccess('read-only');
  store().setOperatingMode('test');
}

function enableReadControl() {
  const st = store();
  useMineStore.setState({ pilot: { ...st.pilot, gatewayUrl: GATEWAY } });
  store().setOperatingMode('operational');
  return store().setControlAccess('read-control' as ControlAccess);
}

function okResponse(body: object = { accepted: true }) {
  return { ok: true, status: 200, json: async () => body };
}

describe('read-only / read & control device gate', () => {
  beforeEach(() => {
    store().setDemoDataEnabled(true);
    resetPosture();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    const baseline = store().scenarios.find((s) => s.isBaseline);
    if (baseline) store().switchScenario(baseline.id);
    resetPosture();
  });

  it('defaults to read-only and applies simulated without any fetch', async () => {
    expect(store().controlAccess).toBe('read-only');
    const fetchMock = vi.fn(async () => okResponse());
    vi.stubGlobal('fetch', fetchMock);
    const apply = vi.fn(() => ({ ok: true, message: 'applied' }));
    const r = await store().controlDevice({ target: 'pump-x', action: 'pump.start', capability: 'pump.start', apply });
    expect(r.ok).toBe(true);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
    const intent = store().controlIntents[0]!;
    expect(intent.status).toBe('simulated-only');
    expect(intent.access).toBe('read-only');
  });

  it('refuses read & control in test mode (fail-closed, nothing enabled)', () => {
    const st = store();
    useMineStore.setState({ pilot: { ...st.pilot, gatewayUrl: GATEWAY } });
    const r = store().setControlAccess('read-control');
    expect(r.ok).toBe(false);
    expect(store().controlAccess).toBe('read-only');
  });

  it('refuses read & control without a configured gateway', () => {
    store().setOperatingMode('operational');
    const r = store().setControlAccess('read-control');
    expect(r.ok).toBe(false);
    expect(store().controlAccess).toBe('read-only');
  });

  it('refuses read & control without scenario.execute capability', () => {
    store().setRole('safety-officer');
    const st = store();
    useMineStore.setState({ pilot: { ...st.pilot, gatewayUrl: GATEWAY } });
    store().setOperatingMode('operational');
    const r = store().setControlAccess('read-control');
    expect(r.ok).toBe(false);
    expect(store().controlAccess).toBe('read-only');
  });

  it('downgrades to read-only when Test mode is re-entered', () => {
    expect(enableReadControl().ok).toBe(true);
    expect(store().controlAccess).toBe('read-control');
    store().setOperatingMode('test');
    expect(store().controlAccess).toBe('read-only');
  });

  it('read & control: applies only after gateway ack, sending commandId', async () => {
    expect(enableReadControl().ok).toBe(true);
    const fetchMock = vi.fn(async (..._args: unknown[]) => okResponse());
    vi.stubGlobal('fetch', fetchMock);
    const apply = vi.fn(() => ({ ok: true, message: 'applied' }));
    const r = await store().controlDevice({ target: 'pump-x', action: 'pump.start', capability: 'pump.start', payload: { pumpId: 'pump-x', mode: 'running' }, apply });
    expect(r.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]! as unknown as [string, RequestInit];
    expect(url).toBe(`${GATEWAY}/control`);
    const body = JSON.parse(init.body as string);
    const intent = store().controlIntents[0]!;
    expect(body.commandId).toBe(intent.id);
    expect(body.target).toBe('pump-x');
    expect(body.access).toBe('read-control');
    expect(apply).toHaveBeenCalledTimes(1);
    expect(intent.status).toBe('dispatched');
    expect(intent.access).toBe('read-control');
  });

  it('read & control: gateway rejection (HTTP 500) does not apply', async () => {
    expect(enableReadControl().ok).toBe(true);
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 500, json: async () => ({}) })));
    const apply = vi.fn(() => ({ ok: true, message: 'applied' }));
    const r = await store().controlDevice({ target: 'pump-x', action: 'pump.start', capability: 'pump.start', apply });
    expect(r.ok).toBe(false);
    expect(apply).not.toHaveBeenCalled();
    expect(store().controlIntents[0]!.status).toBe('failed');
  });

  it('read & control: network failure does not apply', async () => {
    expect(enableReadControl().ok).toBe(true);
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('unreachable'); }));
    const apply = vi.fn(() => ({ ok: true, message: 'applied' }));
    const r = await store().controlDevice({ target: 'pump-x', action: 'pump.start', capability: 'pump.start', apply });
    expect(r.ok).toBe(false);
    expect(apply).not.toHaveBeenCalled();
    expect(store().controlIntents[0]!.status).toBe('failed');
  });

  it('read & control: accepted:false body does not apply', async () => {
    expect(enableReadControl().ok).toBe(true);
    vi.stubGlobal('fetch', vi.fn(async () => okResponse({ accepted: false, message: 'interlock open' })));
    const apply = vi.fn(() => ({ ok: true, message: 'applied' }));
    const r = await store().controlDevice({ target: 'pump-x', action: 'pump.start', capability: 'pump.start', apply });
    expect(r.ok).toBe(false);
    expect(apply).not.toHaveBeenCalled();
    expect(store().controlIntents[0]!.status).toBe('failed');
  });

  it('defence in depth: read-control flag with test mode blocks without fetch', async () => {
    useMineStore.setState({ controlAccess: 'read-control', operatingMode: 'test' });
    const fetchMock = vi.fn(async () => okResponse());
    vi.stubGlobal('fetch', fetchMock);
    const apply = vi.fn(() => ({ ok: true, message: 'applied' }));
    const r = await store().controlDevice({ target: 'pump-x', action: 'pump.start', capability: 'pump.start', apply });
    expect(r.ok).toBe(false);
    expect(apply).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(store().controlIntents[0]!.status).toBe('blocked-not-operational');
  });

  it('defence in depth: read-control flag with no gateway blocks without fetch', async () => {
    useMineStore.setState({ controlAccess: 'read-control', operatingMode: 'operational' });
    const fetchMock = vi.fn(async () => okResponse());
    vi.stubGlobal('fetch', fetchMock);
    const apply = vi.fn(() => ({ ok: true, message: 'applied' }));
    const r = await store().controlDevice({ target: 'pump-x', action: 'pump.start', capability: 'pump.start', apply });
    expect(r.ok).toBe(false);
    expect(apply).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(store().controlIntents[0]!.status).toBe('blocked-no-gateway');
  });

  it('missing capability refuses before apply or fetch, even in read-only', async () => {
    store().setRole('executive-viewer');
    const fetchMock = vi.fn(async () => okResponse());
    vi.stubGlobal('fetch', fetchMock);
    const apply = vi.fn(() => ({ ok: true, message: 'applied' }));
    const r = await store().controlDevice({ target: 'pump-x', action: 'pump.start', capability: 'pump.start', apply });
    expect(r.ok).toBe(false);
    expect(apply).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(store().controlIntents[0]!.status).toBe('blocked-insufficient-role');
  });

  it('controlPumpMode in read-only changes simulated pump duty without fetch', async () => {
    const fetchMock = vi.fn(async () => okResponse());
    vi.stubGlobal('fetch', fetchMock);
    const branchId = store().createScenarioBranch({ name: 'control-mode-test', description: 'test', hypothesis: 'test' });
    store().switchScenario(branchId);
    const pump = store().mine.pumps[0]!;
    const target = pump.mode === 'running' ? 'stopped' : 'running';
    const r = await store().controlPumpMode(pump.id, target as never);
    expect(r.ok).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(store().getScenario().overrides.pumpOverrides[pump.id]?.mode).toBe(target);
    expect(store().controlIntents[0]!.status).toBe('simulated-only');
    expect(store().controlIntents[0]!.action).toBe(target === 'running' ? 'pump.start' : 'pump.stop');
  });
});
