import type { InvestigationRepository } from './store.js';
import type { InvestigationWorkflowStarter } from './temporal.js';

/**
 * Durable relay for Temporal workflow starts.
 *
 * Recovery model: a create commits the investigation row and a
 * workflow_outbox row (same database). This relay claims due rows with a
 * lease (FOR UPDATE SKIP LOCKED in Postgres), starts the workflow (workflow id
 * is deterministic: `inv-<investigationId>`, so an at-least-once retry cannot
 * create a duplicate run), then marks the row started. Crashes are safe: an
 * unacknowledged claim's lease expires and another instance (or this one
 * after restart) retries. Failures back off exponentially up to maxAttempts,
 * then the row is dead-lettered (kept, audited, never silently dropped).
 */
export interface WorkflowRelayOptions {
  intervalMs?: number;
  leaseMs?: number;
  maxAttempts?: number;
  baseRetryMs?: number;
  maxRetryMs?: number;
  batchSize?: number;
}

export class WorkflowRelay {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  constructor(
    private readonly repo: InvestigationRepository,
    private readonly temporal: InvestigationWorkflowStarter,
    private readonly options: WorkflowRelayOptions = {},
  ) {}

  start(): void {
    if (this.timer) return;
    const interval = this.options.intervalMs ?? 15_000;
    this.timer = setInterval(() => { void this.runOnce(); }, interval);
    // Never keep the process alive just for the relay (graceful shutdown handles it).
    (this.timer as { unref?: () => void }).unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Fire-and-forget immediate pass (used right after enqueuing). */
  kick(): void {
    void this.runOnce();
  }

  /** One processing pass; returns the number of claimed rows. Safe to run concurrently (guarded + lease-based). */
  async runOnce(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    const now = Date.now();
    try {
      const claims = await this.repo.claimWorkflowStarts(this.options.batchSize ?? 10, this.options.leaseMs ?? 60_000, now);
      for (const claim of claims) {
        try {
          const { workflowId } = await this.temporal.startInvestigation(claim.payload);
          await this.repo.markWorkflowStarted(claim.investigationId, workflowId);
          await this.repo.audit({ actorId: 'workflow-relay', role: 'system', siteId: claim.siteId, action: 'workflow.start', outcome: 'started', requestId: `relay-${claim.investigationId}` });
        } catch (err) {
          const maxAttempts = this.options.maxAttempts ?? 8;
          const delay = Math.min(
            this.options.maxRetryMs ?? 30 * 60_000,
            (this.options.baseRetryMs ?? 30_000) * 2 ** Math.max(0, claim.attempts - 1),
          );
          const state = await this.repo.markWorkflowAttemptFailed(claim.investigationId, err instanceof Error ? err.message : String(err), delay, maxAttempts, now);
          await this.repo.audit({
            actorId: 'workflow-relay', role: 'system', siteId: claim.siteId,
            action: 'workflow.start', outcome: state === 'dead' ? 'dead-lettered' : `retry-in-${delay}ms`,
            requestId: `relay-${claim.investigationId}`,
          });
        }
      }
      return claims.length;
    } finally {
      this.running = false;
    }
  }
}
