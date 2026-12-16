import { Client, Connection } from '@temporalio/client';

/**
 * Optional Temporal wiring from the API (env: TEMPORAL_ADDRESS, default
 * "localhost:7233"; TEMPORAL_TASK_QUEUE, default "mine-os-investigations").
 * When unconfigured this module is never constructed and investigations
 * simply remain in the 'created' state (audited as not started). Starting a
 * workflow is best-effort at create time: a Temporal outage must not fail
 * the investigation record — the failure is audited and the record stays
 * 'created' for retry/reconciliation.
 */

export interface InvestigationWorkflowStarter {
  readonly kind: 'temporal';
  startInvestigation(input: {
    investigationId: string;
    siteId: string;
    title: string;
    trigger: Record<string, unknown>;
    snapshotId: string | null;
    agentIds: string[];
    actor: string;
  }): Promise<{ workflowId: string }>;
  signalApproval(investigationId: string, decision: { approved: boolean; by?: string; reason?: string }): Promise<void>;
}

export class TemporalInvestigationStarter implements InvestigationWorkflowStarter {
  readonly kind = 'temporal' as const;
  private client: Client | null = null;
  private clientPromise: Promise<Client> | null = null;

  constructor(
    private readonly address: string,
    private readonly taskQueue: string,
  ) {}

  static fromEnv(env: NodeJS.ProcessEnv = process.env): TemporalInvestigationStarter | null {
    const address = env['TEMPORAL_ADDRESS'];
    if (!address) return null;
    return new TemporalInvestigationStarter(address, env['TEMPORAL_TASK_QUEUE'] || 'mine-os-investigations');
  }

  private async getClient(): Promise<Client> {
    if (!this.clientPromise) {
      this.clientPromise = (async () => {
        const connection = await Connection.connect({ address: this.address });
        this.client = new Client({ connection });
        return this.client;
      })();
    }
    return this.clientPromise;
  }

  async startInvestigation(input: {
    investigationId: string; siteId: string; title: string;
    trigger: Record<string, unknown>; snapshotId: string | null;
    agentIds: string[]; actor: string;
  }): Promise<{ workflowId: string }> {
    const client = await this.getClient();
    const handle = await client.workflow.start('investigationWorkflow', {
      taskQueue: this.taskQueue,
      workflowId: `inv-${input.investigationId}`,
      args: [{
        investigationId: input.investigationId,
        siteId: input.siteId,
        trigger: { kind: input.title, ...input.trigger },
        snapshot: input.snapshotId ? { snapshotId: input.snapshotId } : {},
        agentIds: input.agentIds,
      }],
    });
    return { workflowId: handle.workflowId };
  }

  async signalApproval(investigationId: string, decision: { approved: boolean; by?: string; reason?: string }): Promise<void> {
    const client = await this.getClient();
    const handle = client.workflow.getHandle(`inv-${investigationId}`);
    await handle.signal('approval', decision);
  }

  async close(): Promise<void> {
    this.clientPromise = null;
    this.client = null;
  }
}
