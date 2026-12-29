import type { StackState } from '../../../src/types/state.js';
import type { RollbackJournal } from '../../../src/types/rollback-journal.js';
import type { RetainedResource, S3StateBackend } from '../../../src/state/s3-state-backend.js';

/** An in-memory state bucket for the nested-child detach (go-to-k/cdkd#9241). */
export class FakeDetachBackend implements Pick<S3StateBackend, 'loadRollbackJournal'> {
  states = new Map<string, { state: StackState; etag: string }>();
  journals = new Map<string, RollbackJournal>();
  retained = new Map<string, RetainedResource[]>();
  ledgers = new Map<string, { sent: Record<string, Record<string, unknown>> }>();
  calls: string[] = [];
  failOn: ((op: string, stackName: string) => boolean) | undefined;
  private n = 0;

  private key(stackName: string, region: string): string {
    return JSON.stringify([stackName, region]);
  }

  private maybeFail(op: string, stackName: string): void {
    this.calls.push(`${op} ${stackName}`);
    if (this.failOn?.(op, stackName)) throw new Error(`injected ${op} failure on ${stackName}`);
  }

  put(state: StackState): void {
    this.states.set(this.key(state.stackName, state.region!), {
      state: structuredClone(state),
      etag: `e${++this.n}`,
    });
  }

  read(stackName: string, region: string): StackState | undefined {
    return this.states.get(this.key(stackName, region))?.state;
  }

  async getState(stackName: string, region: string): Promise<{ state: StackState; etag: string } | null> {
    this.maybeFail('getState', stackName);
    const hit = this.states.get(this.key(stackName, region));
    return hit ? { state: structuredClone(hit.state), etag: hit.etag } : null;
  }

  async saveState(
    stackName: string,
    region: string,
    state: StackState,
    options: { expectedEtag?: string; mustNotExist?: boolean } = {}
  ): Promise<string> {
    this.maybeFail('saveState', stackName);
    const hit = this.states.get(this.key(stackName, region));
    if (options.expectedEtag !== undefined && hit?.etag !== options.expectedEtag) {
      throw new Error('PreconditionFailed');
    }
    if (options.mustNotExist === true && hit !== undefined) throw new Error('PreconditionFailed');
    const etag = `e${++this.n}`;
    this.states.set(this.key(stackName, region), {
      state: structuredClone({ ...state, stackName, region }),
      etag,
    });
    return etag;
  }

  async deleteState(stackName: string, region: string): Promise<void> {
    this.maybeFail('deleteState', stackName);
    // As the real one: an access key the record names is kept in retained.json first.
    const state = this.states.get(this.key(stackName, region))?.state;
    const keys = Object.entries(state?.resources ?? {})
      .filter(([, r]) => r.resourceType === 'AWS::IAM::AccessKey')
      .map(([logicalId, r]) => ({ logicalId, resourceType: r.resourceType, physicalId: r.physicalId }));
    if (keys.length > 0) {
      const before = this.retained.get(this.key(stackName, region)) ?? [];
      this.retained.set(this.key(stackName, region), [
        ...before,
        ...keys.filter((k) => !before.some((b) => b.physicalId === k.physicalId)),
      ]);
    }
    this.journals.delete(this.key(stackName, region));
    this.ledgers.delete(this.key(stackName, region));
    this.states.delete(this.key(stackName, region));
  }

  async loadCreateTokenLedger(stackName: string, region: string): Promise<{ sent: Record<string, Record<string, unknown>> } | null> {
    return this.ledgers.get(this.key(stackName, region)) ?? null;
  }

  setLedger(stackName: string, region: string, sent: Record<string, Record<string, unknown>>): void {
    this.ledgers.set(this.key(stackName, region), { sent });
  }

  async listStacks(prefix = ''): Promise<Array<{ stackName: string; region: string }>> {
    this.maybeFail('listStacks', prefix);
    return [...this.states.values()]
      .map((s) => ({ stackName: s.state.stackName, region: s.state.region! }))
      .filter((r) => r.stackName.startsWith(prefix));
  }

  async loadRollbackJournal(stackName: string, region: string): Promise<RollbackJournal | null> {
    this.maybeFail('loadRollbackJournal', stackName);
    return this.journals.get(this.key(stackName, region)) ?? null;
  }

  setJournal(stackName: string, region: string, journal: RollbackJournal): void {
    this.journals.set(this.key(stackName, region), journal);
  }

  async loadRetainedRecord(stackName: string, region: string): Promise<RetainedResource[] | null> {
    return this.retained.get(this.key(stackName, region)) ?? null;
  }

  async loadRetainedResources(stackName: string, region: string): Promise<RetainedResource[]> {
    return this.retained.get(this.key(stackName, region)) ?? [];
  }

  async saveRetainedResources(
    stackName: string,
    region: string,
    entries: readonly RetainedResource[]
  ): Promise<void> {
    this.maybeFail('saveRetainedResources', stackName);
    const keys = (this.retained.get(this.key(stackName, region)) ?? []).filter(
      (e) =>
        e.resourceType === 'AWS::IAM::AccessKey' &&
        !entries.some((n) => n.resourceType === e.resourceType && n.physicalId === e.physicalId)
    );
    this.retained.set(this.key(stackName, region), [...entries, ...keys]);
  }

  async ensureRetainedTombstone(): Promise<void> {}
}

export const REGION = 'us-east-1';

export function childRecord(
  stackName: string,
  resources: StackState['resources'],
  extra: Partial<StackState> = {}
): StackState {
  const cut = stackName.lastIndexOf('~');
  return {
    version: 19,
    stackName,
    region: REGION,
    resources,
    outputs: {},
    exportNames: [],
    ...(cut > 0 && {
      parentStack: stackName.slice(0, cut),
      parentLogicalId: stackName.slice(cut + 1),
      parentRegion: REGION,
    }),
    lastModified: 1,
    ...extra,
  };
}

export const TABLE = {
  T: { physicalId: 'kept-table', resourceType: 'AWS::DynamoDB::Table', properties: {} },
};

export const NESTED_ROW = {
  physicalId: 'arn:cdkd-local:us-east-1:123456789012:nested-stack/P~A/G',
  resourceType: 'AWS::CloudFormation::Stack',
  properties: {},
};

/** An exports index with nothing to drop: a kept child exports nothing. */
export const NO_EXPORTS = {
  removeStack: async () => ({ ok: true, heldIn: [] as string[] }),
};
