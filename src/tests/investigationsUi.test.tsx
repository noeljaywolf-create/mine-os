import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { ApiClient } from '../api/client';
import type { ApiConfig } from '../api/config';
import { InvestigationsService, type Investigation } from '../api/investigations';
import { createSessionTokenStore } from '../api/tokenStore';
import { Investigations } from '../modules/Investigations';

const existing: Investigation = {
  id: 'inv-1', siteId: 'site-a', title: 'North sump rising', status: 'created',
  trigger: { kind: 'level-high' }, snapshotId: null, agentIds: ['power'],
  createdBy: 'op-1', version: 1, createdAtMs: 1000, updatedAtMs: 1000, deletedAtMs: null,
};
const createdRecord: Investigation = { ...existing, id: 'inv-2', title: 'New investigation X', version: 1 };
const movedRecord: Investigation = { ...createdRecord, status: 'planning', version: 2 };

function fakeResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    headers: { get: () => null },
    text: async () => JSON.stringify(body),
    json: async () => body,
  } as unknown as Response;
}

function fakeStorage(): Storage {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, v); },
    removeItem: (k: string) => { map.delete(k); },
  } as Storage;
}

describe('Investigations module (backend-backed)', () => {
  it('lists, creates idempotently, and surfaces version conflicts without overwriting', async () => {
    const calls: { method?: string; url: string; idem?: string }[] = [];
    let patchCount = 0;
    let serverMoved = false;
    const fetchFn = async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ method, url: String(url), idem: headers['idempotency-key'] });
      if (method === 'GET' && String(url).includes('/sites')) return fakeResponse({ data: [{ id: 'site-a', name: 'Site A' }], total: 1 });
      if (method === 'GET' && String(url).includes('/investigations/inv-2')) return fakeResponse({ data: serverMoved ? movedRecord : createdRecord });
      if (method === 'GET' && String(url).includes('/investigations?')) {
        return fakeResponse({ data: [existing, createdRecord], total: 2, limit: 20, offset: 0 });
      }
      if (method === 'POST') return fakeResponse({ data: createdRecord }, 201);
      if (method === 'PATCH') {
        patchCount += 1;
        serverMoved = true;
        return fakeResponse({ error: { code: 'VERSION_CONFLICT', message: 'Expected version does not match current version 2', requestId: 'r-1' } }, 409);
      }
      return fakeResponse({ error: { code: 'NOT_FOUND', message: 'nope' } }, 404);
    };

    const config: ApiConfig = { baseUrl: 'http://api.test', timeoutMs: 1000, oidc: null };
    const client = new ApiClient(config, { getAccessToken: () => 'tok' }, fetchFn as never);
    const tokenStore = createSessionTokenStore(fakeStorage());
    tokenStore.save({ accessToken: 'tok' });

    render(
      <MemoryRouter>
        <Investigations api={{ config, investigations: new InvestigationsService(client), tokenStore }} />
      </MemoryRouter>,
    );

    // Site discovery populates the selector; choosing a site drives the load.
    const siteSelect = await screen.findByLabelText(/Site \(from backend discovery\)/);
    fireEvent.change(siteSelect, { target: { value: 'site-a' } });
    expect(await screen.findByText('North sump rising')).toBeInTheDocument();

    // Create flow (idempotency key attached).
    fireEvent.change(screen.getByPlaceholderText('e.g. North sump approaching critical level'), { target: { value: 'New investigation X' } });
    fireEvent.click(screen.getByRole('button', { name: /Create investigation/ }));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.idem)).toBe(true));
    expect((await screen.findAllByText('New investigation X')).length).toBeGreaterThan(0);

    // Transition conflict: server moved first (other user) — UI must not overwrite.
    const transitionButton = await screen.findByRole('button', { name: /→ planning/ });
    fireEvent.click(transitionButton);
    expect(await screen.findByText(/Changed on the server/)).toBeInTheDocument();
    expect(patchCount).toBe(1);

    // Refresh pulls the newer server version into view.
    fireEvent.click(screen.getByRole('button', { name: /Refresh record/ }));
    await waitFor(() => {
      expect(screen.queryByText(/Changed on the server/)).not.toBeInTheDocument();
    });
    expect(screen.getByText('Version')).toBeInTheDocument();
  });

  it('shows an explicit not-configured state (no mock fallback) when the API URL is absent', async () => {
    const config: ApiConfig = { baseUrl: '', timeoutMs: 1000, oidc: null };
    const client = new ApiClient(config, { getAccessToken: () => null }, async () => { throw new Error('must not be called'); });
    render(
      <MemoryRouter>
        <Investigations api={{ config, investigations: new InvestigationsService(client), tokenStore: createSessionTokenStore(fakeStorage()) }} />
      </MemoryRouter>,
    );
    expect(screen.getByText('Backend API not configured')).toBeInTheDocument();
    expect(screen.queryByPlaceholderText('e.g. site-a')).not.toBeInTheDocument();
  });
});
