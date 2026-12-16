import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Database, KeyRound, LogIn, LogOut, RefreshCw, ShieldAlert } from 'lucide-react';
import { MODULE_BY_ID } from '../app/modules';
import { ModuleHeader, PanelTitle } from '../components/ModuleHeader';
import { Badge, Button, KeyValue, Notice, Panel, Select, TableShell, Td, Th } from '../design-system';
import {
  AGENT_IDS,
  INVESTIGATION_STATUSES,
  InvestigationsService,
  beginOidcLogin,
  completeOidcLogin,
  describeApiError,
  getEnvironmentApi,
  isApiConfigured,
  isApiError,
  isJwtExpired,
  jwtExpiryMs,
  logoutOidc,
  logoutOidcRemote,
  newIdempotencyKey,
  type ApiConfig,
  type AuditEntry,
  type Investigation,
  type InvestigationStatus,
  type SiteSummary,
  type TokenManager,
  type TokenStore,
} from '../api';

const PAGE_SIZE = 20;
const SITE_KEY = 'mineos.api.siteId';
const TRIGGER_KINDS = ['level-high', 'feeder-failed', 'pump-fault', 'production-risk', 'manual-review'] as const;

// Mirrors the API transition table for button enablement only — the server
// remains authoritative and rejects illegal transitions with 409.
const ALLOWED_TRANSITIONS: Record<InvestigationStatus, InvestigationStatus[]> = {
  created: ['planning', 'cancelled'],
  planning: ['awaiting_approval', 'rejected', 'cancelled'],
  awaiting_approval: ['completed', 'rejected', 'cancelled'],
  completed: [],
  rejected: [],
  cancelled: [],
};

const inputClass = 'w-full rounded-[2px] border border-[color:var(--hairline)] bg-ink-950 px-2 py-1.5 font-mono text-[11px] text-ink-200';

export interface InvestigationsProps {
  /** Test/embedding seam: inject a pre-wired stack. Defaults to the environment singleton. */
  api?: { config: ApiConfig; investigations: InvestigationsService; tokenStore: TokenStore; tokenManager?: TokenManager };
}

export function Investigations({ api }: InvestigationsProps) {
  const env = useMemo(() => api ?? getEnvironmentApi(), [api]);
  const { config, investigations, tokenStore, tokenManager } = env;
  const configured = isApiConfigured(config);

  const [tokenLabel, setTokenLabel] = useState<string | null>(null);
  const [tokenExpired, setTokenExpired] = useState(false);
  const [manualToken, setManualToken] = useState('');
  const [authNotice, setAuthNotice] = useState<string | null>(null);
  const [hasToken, setHasToken] = useState(false);
  const [sites, setSites] = useState<SiteSummary[] | null>(null);
  const [sitesNotice, setSitesNotice] = useState<string | null>(null);
  const [siteId, setSiteId] = useState(() => { try { return sessionStorage.getItem(SITE_KEY) ?? ''; } catch { return ''; } });

  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [offset, setOffset] = useState(0);
  const [items, setItems] = useState<Investigation[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [authExpired, setAuthExpired] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selected, setSelected] = useState<Investigation | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [audit, setAudit] = useState<AuditEntry[] | null>(null);
  const [auditError, setAuditError] = useState<string | null>(null);

  const [title, setTitle] = useState('');
  const [triggerKind, setTriggerKind] = useState<(typeof TRIGGER_KINDS)[number]>('level-high');
  const [triggerDetail, setTriggerDetail] = useState('');
  const [agents, setAgents] = useState<string[]>([...AGENT_IDS]);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [uncertainCreate, setUncertainCreate] = useState(false);
  const idempotencyKeyRef = useRef<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const refreshTokenState = useCallback(() => {
    const tokens = tokenStore.load();
    if (!tokens) {
      setTokenLabel(null);
      setTokenExpired(false);
      setHasToken(false);
      setSites(null);
      return;
    }
    const exp = jwtExpiryMs(tokens.accessToken);
    setTokenLabel(exp ? `token expires ${new Date(exp).toLocaleTimeString()}` : 'token stored (opaque credential)');
    setTokenExpired(isJwtExpired(tokens.accessToken));
    setHasToken(true);
  }, [tokenStore]);

  const load = useCallback(async (signal?: AbortSignal) => {
    if (!configured || !siteId.trim()) return;
    setLoading(true);
    setError(null);
    try {
      const page = await investigations.list(siteId.trim(), {
        status: statusFilter === 'all' ? undefined : (statusFilter as InvestigationStatus),
        limit: PAGE_SIZE,
        offset,
        signal,
      });
      setItems(page.items);
      setTotal(page.total);
      setAuthExpired(false);
    } catch (err) {
      if (signal?.aborted || (isApiError(err) && err.code === 'ABORTED')) return;
      if (isApiError(err) && err.status === 401) {
        setAuthExpired(true);
        setItems([]);
        setTotal(0);
      }
      setError(describeApiError(err));
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [configured, investigations, offset, siteId, statusFilter]);

  // OIDC redirect callback handling (once).
  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (config.oidc && window.location.search.includes('code=')) {
        try {
          const done = await completeOidcLogin(config.oidc, window.location.href, typeof sessionStorage !== 'undefined' ? sessionStorage : null, tokenStore);
          if (!cancelled && done) {
            window.history.replaceState({}, '', window.location.pathname);
            tokenManager?.attach();
            setAuthNotice('Signed in via OIDC. Backend authorization still applies per request.');
          }
        } catch (err) {
          if (!cancelled) setAuthNotice(`OIDC sign-in failed: ${describeApiError(err)}`);
        }
      }
      if (!cancelled) refreshTokenState();
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    abortRef.current = controller;
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  useEffect(() => {
    if (!siteId.trim()) return;
    setSelected(null);
    setSelectedId(null);
  }, [siteId]);

  // Site discovery: server-scoped list for the current credential. Failure
  // (e.g. no credential yet) falls back to manual entry — never guessed data.
  useEffect(() => {
    if (!configured || !hasToken) return;
    let cancelled = false;
    (async () => {
      try {
        const discovered = await investigations.listSites();
        if (cancelled) return;
        setSites(discovered);
        setSitesNotice(discovered.length === 0 ? 'No sites are assigned to this credential. Ask an administrator to assign a site.' : null);
        if (discovered.length > 0 && !sessionStorage.getItem(SITE_KEY)) {
          persistSite(discovered[0]!.id);
        }
      } catch {
        if (!cancelled) {
          setSites(null);
          setSitesNotice('Site discovery unavailable — enter a Site ID manually (the backend still enforces access).');
        }
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [configured, hasToken, investigations]);

  const persistSite = (value: string) => {
    setSiteId(value);
    setOffset(0);
    try { sessionStorage.setItem(SITE_KEY, value); } catch { /* ignore */ }
  };

  const handleSaveManualToken = () => {
    const token = manualToken.trim();
    if (!token) return;
    tokenStore.save({ accessToken: token, expiresAtMs: jwtExpiryMs(token) ?? undefined });
    tokenManager?.attach();
    setManualToken('');
    setAuthNotice('Credential stored for this session only. The backend verifies it on every request.');
    setAuthExpired(false);
    refreshTokenState();
    void load();
  };

  const handleSignOut = () => {
    tokenManager?.stop();
    const storage = typeof sessionStorage !== 'undefined' ? sessionStorage : null;
    if (config.oidc) {
      // Local credentials are cleared first inside logoutOidcRemote, then
      // the browser redirects to the IdP end-session endpoint.
      void logoutOidcRemote(config.oidc, tokenStore, storage).then((redirected) => {
        if (!redirected) setAuthNotice('Signed out locally (IdP end-session unavailable).');
      });
    } else {
      logoutOidc(tokenStore, storage);
    }
    setHasToken(false);
    setSites(null);
    setTokenLabel(null);
    setTokenExpired(false);
    setItems([]);
    setTotal(0);
    setSelected(null);
    setAuthNotice('Signed out. Backend credentials cleared from this session.');
  };

  const handleOidcLogin = async () => {
    if (!config.oidc) return;
    try {
      await beginOidcLogin(config.oidc, typeof sessionStorage !== 'undefined' ? sessionStorage : null, tokenStore ? {} : {});
    } catch (err) {
      setAuthNotice(`OIDC sign-in could not start: ${describeApiError(err)}`);
    }
  };

  const openRecord = async (record: Investigation) => {
    setSelected(record);
    setSelectedId(record.id);
    setConflict(null);
    setDetailError(null);
    setConfirmDelete(false);
    try {
      const fresh = await investigations.get(siteId.trim(), record.id);
      setSelected(fresh);
    } catch (err) {
      setDetailError(describeApiError(err));
    }
  };

  const handleTransition = async (to: InvestigationStatus) => {
    if (!selected) return;
    setDetailError(null);
    setConflict(null);
    try {
      const updated = await investigations.transition(siteId.trim(), selected.id, to, selected.version);
      setSelected(updated);
      setItems((prev) => prev.map((r) => (r.id === updated.id ? updated : r)));
    } catch (err) {
      if (isApiError(err) && err.code === 'VERSION_CONFLICT') {
        setConflict(`This record changed on the server (now version ${selected.version + 1} or later). Nothing was overwritten — refresh the record to see the current state before retrying.`);
      } else {
        setDetailError(describeApiError(err));
      }
    }
  };

  const refreshSelected = async () => {
    if (!selected) return;
    try {
      const fresh = await investigations.get(siteId.trim(), selected.id);
      setSelected(fresh);
      setItems((prev) => prev.map((r) => (r.id === fresh.id ? fresh : r)));
      setConflict(null);
      setDetailError(null);
    } catch (err) {
      setDetailError(describeApiError(err));
    }
  };

  const handleApproval = async (approved: boolean) => {
    if (!selected) return;
    setDetailError(null);
    try {
      await investigations.signalApproval(siteId.trim(), selected.id, { approved, by: selected.createdBy });
      setDetailError(approved ? 'Approval signal sent to the workflow.' : 'Rejection signal sent to the workflow.');
    } catch (err) {
      setDetailError(describeApiError(err));
    }
  };

  const handleDelete = async () => {
    if (!selected) return;
    try {
      await investigations.remove(siteId.trim(), selected.id);
      setSelected(null);
      setSelectedId(null);
      setConfirmDelete(false);
      await load();
    } catch (err) {
      setDetailError(describeApiError(err));
    }
  };

  const handleCreate = async () => {
    if (!title.trim() || creating) return;
    if (!idempotencyKeyRef.current) idempotencyKeyRef.current = newIdempotencyKey();
    setCreating(true);
    setCreateError(null);
    try {
      const created = await investigations.create(siteId.trim(), {
        title: title.trim(),
        trigger: { source: 'investigations-ui', kind: triggerKind, ...(triggerDetail.trim() ? { detail: triggerDetail.trim() } : {}) },
        agentIds: agents as never,
      }, idempotencyKeyRef.current);
      idempotencyKeyRef.current = null;
      setUncertainCreate(false);
      setTitle('');
      setTriggerDetail('');
      setOffset(0);
      await load();
      await openRecord(created);
    } catch (err) {
      if (isApiError(err) && (err.code === 'TIMEOUT' || err.code === 'NETWORK_ERROR')) {
        setUncertainCreate(true);
        setCreateError('The request outcome is uncertain (timeout/network). The investigation may already exist — retrying with the same idempotency key returns the original record instead of duplicating it.');
      } else {
        idempotencyKeyRef.current = null;
        setCreateError(describeApiError(err));
      }
    } finally {
      setCreating(false);
    }
  };

  const handleAudit = async () => {
    setAuditError(null);
    try {
      const page = await investigations.auditLog({ limit: 50 });
      setAudit(page.items);
    } catch (err) {
      setAudit(null);
      setAuditError(isApiError(err) && err.status === 403
        ? 'Forbidden: the audit log requires the admin role on the backend.'
        : describeApiError(err));
    }
  };

  const statusTone = (status: InvestigationStatus): 'green' | 'cyan' | 'amber' | 'red' | 'neutral' =>
    status === 'completed' ? 'green' : status === 'planning' || status === 'awaiting_approval' ? 'cyan' : status === 'rejected' || status === 'cancelled' ? 'neutral' : 'amber';

  return (
    <div>
      <ModuleHeader
        module={MODULE_BY_ID.investigations}
        actions={
          <Badge tone={configured ? 'green' : 'amber'} dot>
            {configured ? `API ${config.baseUrl}` : 'API not configured'}
          </Badge>
        }
      >
        <span className="text-2xs text-ink-500">
          Persistent investigations served by the MINE OS backend (PostgreSQL is authoritative). The simulation kernel’s
          local Incidents remain a separate modelling surface — nothing here is stored in the browser.
        </span>
      </ModuleHeader>

      {!configured && (
        <Notice tone="amber" title="Backend API not configured" icon={<Database size={13} />}>
          This deployment was built without <span className="font-mono">VITE_MINEOS_API_URL</span>, so no investigation
          data can be loaded or saved. Set the API URL (and optionally <span className="font-mono">VITE_OIDC_ISSUER</span> /
          <span className="font-mono"> VITE_OIDC_CLIENT_ID</span>) and rebuild — see <span className="font-mono">.env.example</span>.
          No local or mock substitute is used.
        </Notice>
      )}

      {configured && (
        <>
          <Panel className="mb-2">
            <PanelTitle right={<KeyRound size={12} className="text-ink-400" />}>Backend sign-in &amp; site scope</PanelTitle>
            <div className="grid gap-2 p-3 md:grid-cols-[1fr_1fr] xl:grid-cols-[1.4fr_1fr_auto]">
              <div>
                {sites && sites.length > 0 ? (
                  <>
                    <label htmlFor="inv-site-select" className="label-micro mb-1 block">Site (from backend discovery)</label>
                    <Select id="inv-site-select" value={siteId} onChange={(e) => persistSite(e.target.value)}>
                      {sites.map((s) => <option key={s.id} value={s.id}>{s.name === s.id ? s.id : `${s.name} (${s.id})`}</option>)}
                    </Select>
                    <p className="mt-1 text-2xs text-ink-500">Only sites your credential may access are listed (enforced server-side).</p>
                  </>
                ) : (
                  <>
                    <label htmlFor="inv-site" className="label-micro mb-1 block">Site ID (sent as X-Site-Id)</label>
                    <input id="inv-site" value={siteId} onChange={(e) => { persistSite(e.target.value); }} placeholder="e.g. site-a" className={inputClass} />
                    <p className="mt-1 text-2xs text-ink-500">{sitesNotice ?? 'Sign in to load your sites. The backend enforces isolation — an inaccessible site returns 403.'}</p>
                  </>
                )}
              </div>
              <div>
                <label htmlFor="inv-token" className="label-micro mb-1 block">Bearer credential (OIDC token or API key)</label>
                <input id="inv-token" type="password" value={manualToken} onChange={(e) => setManualToken(e.target.value)} placeholder="Paste credential — session only" className={inputClass} autoComplete="off" />
                <p className="mt-1 text-2xs text-ink-500">{tokenLabel ?? 'No credential stored in this session.'}{tokenExpired ? ' Token appears expired — sign in again.' : ''}</p>
              </div>
              <div className="flex flex-wrap items-end gap-1.5">
                {config.oidc && <Button size="sm" variant="primary" onClick={() => { void handleOidcLogin(); }}><LogIn size={12} /> OIDC sign-in</Button>}
                <Button size="sm" variant="outline" disabled={!manualToken.trim()} onClick={handleSaveManualToken}>Use credential</Button>
                {tokenLabel && <Button size="sm" variant="ghost" onClick={handleSignOut}><LogOut size={12} /> Sign out</Button>}
              </div>
            </div>
            {authNotice && <p role="status" className="border-t border-[color:var(--hairline)] px-3 py-1.5 text-[11px] text-ink-300">{authNotice}</p>}
            {tokenExpired && <p role="alert" className="border-t border-[color:var(--hairline)] px-3 py-1.5 text-[11px] text-signal-amber">Your stored token has expired. Sign in again — the backend will reject further requests with 401.</p>}
          </Panel>

          {authExpired && (
            <Notice tone="amber" title="Session expired or unauthorized" icon={<ShieldAlert size={13} />}>
              The backend returned 401 and the stored credential was cleared. Sign in again above; no data was changed.
              <Button size="xs" variant="outline" className="ml-2" onClick={() => setAuthExpired(false)}>Dismiss</Button>
            </Notice>
          )}

          <div className="grid gap-2 xl:grid-cols-[1.5fr_1fr]">
            <div className="space-y-2">
              <Panel>
                <PanelTitle right={
                  <span className="flex items-center gap-1.5">
                    <Select value={statusFilter} onChange={(e) => { setStatusFilter(e.target.value); setOffset(0); }} className="w-auto" aria-label="Filter by status">
                      <option value="all">all statuses</option>
                      {INVESTIGATION_STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
                    </Select>
                    <Button size="xs" variant="outline" disabled={loading || !siteId.trim()} onClick={() => void load()}><RefreshCw size={11} /> Refresh</Button>
                  </span>
                }>Investigations — <span className="font-mono text-[10px] text-ink-500">{siteId.trim() || 'no site selected'} · {total} total</span></PanelTitle>
                {!siteId.trim() && <p className="px-3 py-3 text-[11px] text-ink-400">Enter a Site ID above to load investigations from the backend.</p>}
                {siteId.trim() && loading && <p className="px-3 py-3 text-[11px] text-ink-400" role="status">Loading from API…</p>}
                {siteId.trim() && !loading && error && (
                  <div className="px-3 py-3">
                    <p role="alert" className="text-[11px] text-signal-red">{error}</p>
                    <Button size="xs" variant="outline" className="mt-2" onClick={() => void load()}>Retry</Button>
                  </div>
                )}
                {siteId.trim() && !loading && !error && items.length === 0 && (
                  <p className="px-3 py-3 text-[11px] text-ink-400">No investigations for this site{statusFilter !== 'all' ? ` with status “${statusFilter}”` : ''}. Create the first one below.</p>
                )}
                {items.length > 0 && (
                  <TableShell>
                    <thead><tr><Th>Title</Th><Th>Status</Th><Th align="right">Ver</Th><Th>Created by</Th><Th>Updated</Th></tr></thead>
                    <tbody>
                      {items.map((r) => (
                        <tr key={r.id} className={r.id === selectedId ? 'bg-ink-800' : 'hover:bg-ink-800'}>
                          <Td><button onClick={() => { void openRecord(r); }} className="text-left text-ink-100 hover:text-signal-cyanBright">{r.title}</button></Td>
                          <Td><Badge tone={statusTone(r.status)}>{r.status}</Badge></Td>
                          <Td align="right"><span className="font-mono text-[10px]">{r.version}</span></Td>
                          <Td><span className="font-mono text-[10px]">{r.createdBy}</span></Td>
                          <Td><span className="font-mono text-[10px]">{new Date(r.updatedAtMs).toLocaleString()}</span></Td>
                        </tr>
                      ))}
                    </tbody>
                  </TableShell>
                )}
                {total > PAGE_SIZE && (
                  <div className="flex items-center gap-2 border-t border-[color:var(--hairline)] px-3 py-2">
                    <Button size="xs" variant="outline" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}>Previous</Button>
                    <span className="font-mono text-[10px] text-ink-400">{offset + 1}–{Math.min(total, offset + PAGE_SIZE)} of {total}</span>
                    <Button size="xs" variant="outline" disabled={offset + PAGE_SIZE >= total} onClick={() => setOffset(offset + PAGE_SIZE)}>Next</Button>
                  </div>
                )}
              </Panel>

              <Panel>
                <PanelTitle>New investigation</PanelTitle>
                <div className="space-y-2 p-3">
                  <div>
                    <label htmlFor="inv-title" className="label-micro mb-1 block">Title</label>
                    <input id="inv-title" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. North sump approaching critical level" className={inputClass} />
                  </div>
                  <div className="grid gap-2 sm:grid-cols-2">
                    <div>
                      <label htmlFor="inv-kind" className="label-micro mb-1 block">Trigger kind</label>
                      <Select id="inv-kind" value={triggerKind} onChange={(e) => setTriggerKind(e.target.value as (typeof TRIGGER_KINDS)[number])}>
                        {TRIGGER_KINDS.map((k) => <option key={k} value={k}>{k}</option>)}
                      </Select>
                    </div>
                    <div>
                      <label htmlFor="inv-detail" className="label-micro mb-1 block">Trigger detail (optional)</label>
                      <input id="inv-detail" value={triggerDetail} onChange={(e) => setTriggerDetail(e.target.value)} placeholder="Free-text context" className={inputClass} />
                    </div>
                  </div>
                  <div>
                    <span className="label-micro mb-1 block">Specialist agents</span>
                    <div className="flex flex-wrap gap-1.5">
                      {AGENT_IDS.map((a) => (
                        <button
                          key={a}
                          type="button"
                          onClick={() => setAgents((prev) => prev.includes(a) ? prev.filter((x) => x !== a) : [...prev, a])}
                          className="rounded-[2px] border px-2 py-1 font-mono text-[10px]"
                          style={{ borderColor: agents.includes(a) ? 'var(--signal-cyan)' : 'var(--hairline)', color: agents.includes(a) ? 'var(--ink-100)' : 'var(--ink-400)' }}
                          aria-pressed={agents.includes(a)}
                        >{a}</button>
                      ))}
                    </div>
                  </div>
                  {createError && <p role="alert" className="text-[11px] leading-relaxed text-signal-amber">{createError}</p>}
                  <div className="flex flex-wrap gap-1.5">
                    <Button size="sm" variant="primary" disabled={!title.trim() || !siteId.trim() || creating} onClick={() => { void handleCreate(); }}>
                      {creating ? 'Creating…' : uncertainCreate ? 'Retry safely (same idempotency key)' : 'Create investigation'}
                    </Button>
                    {uncertainCreate && <Button size="sm" variant="ghost" onClick={() => { setUncertainCreate(false); idempotencyKeyRef.current = null; void load(); }}>Discard &amp; reload list</Button>}
                  </div>
                  <p className="text-2xs text-ink-500">Creates are idempotent: double-clicks and uncertain retries cannot duplicate the record.</p>
                </div>
              </Panel>
            </div>

            <div className="space-y-2">
              <Panel>
                <PanelTitle right={selected ? <Badge tone={statusTone(selected.status)}>{selected.status}</Badge> : undefined}>Detail</PanelTitle>
                {!selected && <p className="px-3 py-3 text-[11px] text-ink-400">Select an investigation to view it, transition its status, or signal approval.</p>}
                {selected && (
                  <div className="space-y-2 px-3 py-2">
                    <div className="text-[13px] font-medium text-ink-50">{selected.title}</div>
                    <KeyValue label="ID" value={selected.id} />
                    <KeyValue label="Site" value={selected.siteId} />
                    <KeyValue label="Version" value={String(selected.version)} />
                    <KeyValue label="Created by" value={selected.createdBy} />
                    <KeyValue label="Agents" value={selected.agentIds.join(', ') || '—'} mono={false} />
                    <KeyValue label="Trigger" value={JSON.stringify(selected.trigger)} mono={false} />
                    <KeyValue label="Updated" value={new Date(selected.updatedAtMs).toLocaleString()} mono={false} />
                    {conflict && (
                      <Notice tone="amber" title="Changed on the server">
                        <p className="mb-2">{conflict}</p>
                        <Button size="xs" variant="outline" onClick={() => { void refreshSelected(); }}>Refresh record</Button>
                      </Notice>
                    )}
                    {detailError && <p role="alert" className="text-[11px] leading-relaxed text-ink-300">{detailError}</p>}
                    <div>
                      <div className="label-micro mb-1">Status transition (optimistic locking)</div>
                      <div className="flex flex-wrap gap-1.5">
                        {ALLOWED_TRANSITIONS[selected.status].map((s) => (
                          <Button key={s} size="xs" variant="outline" onClick={() => { void handleTransition(s); }}>→ {s}</Button>
                        ))}
                        {ALLOWED_TRANSITIONS[selected.status].length === 0 && <span className="text-2xs text-ink-500">Terminal state — no further transitions.</span>}
                      </div>
                    </div>
                    <div>
                      <div className="label-micro mb-1">Workflow approval signal</div>
                      <div className="flex flex-wrap gap-1.5">
                        <Button size="xs" variant="primary" onClick={() => { void handleApproval(true); }}>Signal approval</Button>
                        <Button size="xs" variant="danger" onClick={() => { void handleApproval(false); }}>Signal rejection</Button>
                      </div>
                      <p className="mt-1 text-2xs text-ink-500">Fails closed with 409 when Temporal is not configured on the API.</p>
                    </div>
                    <div className="border-t border-[color:var(--hairline)] pt-2">
                      {!confirmDelete ? (
                        <Button size="xs" variant="ghost" onClick={() => setConfirmDelete(true)}>Delete (soft)</Button>
                      ) : (
                        <span className="flex flex-wrap items-center gap-1.5">
                          <span className="text-[11px] text-signal-amber">Soft-delete this record?</span>
                          <Button size="xs" variant="danger" onClick={() => { void handleDelete(); }}>Confirm delete</Button>
                          <Button size="xs" variant="ghost" onClick={() => setConfirmDelete(false)}>Cancel</Button>
                        </span>
                      )}
                    </div>
                  </div>
                )}
              </Panel>

              <Panel>
                <PanelTitle right={<Button size="xs" variant="outline" onClick={() => { void handleAudit(); }}>Load audit log</Button>}>Backend audit trail</PanelTitle>
                {auditError && <p role="alert" className="px-3 py-2 text-[11px] text-ink-300">{auditError}</p>}
                {!audit && !auditError && <p className="px-3 py-2 text-[11px] text-ink-400">Admin-role only on the backend. Loads the server’s append-only audit entries.</p>}
                {audit && audit.length === 0 && <p className="px-3 py-2 text-[11px] text-ink-400">Audit log is empty.</p>}
                {audit && audit.length > 0 && (
                  <div className="max-h-64 overflow-auto">
                    <TableShell>
                      <thead><tr><Th>Time</Th><Th>Action</Th><Th>Outcome</Th><Th>Actor</Th></tr></thead>
                      <tbody>
                        {audit.map((e) => (
                          <tr key={e.id}>
                            <Td><span className="font-mono text-[9px]">{new Date(e.atMs).toLocaleTimeString()}</span></Td>
                            <Td><span className="font-mono text-[9px]">{e.action}</span></Td>
                            <Td><span className="font-mono text-[9px]">{e.outcome}</span></Td>
                            <Td><span className="font-mono text-[9px]">{e.actorId}</span></Td>
                          </tr>
                        ))}
                      </tbody>
                    </TableShell>
                  </div>
                )}
              </Panel>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
