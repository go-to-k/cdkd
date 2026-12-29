/**
 * Drives the real `DeployEngine`, `DiffCalculator` and resolver over a provider that sends only
 * `changedProperties`. Each test file mocks the logger and the AWS clients itself.
 */
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import type { StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';
import { rollbackJournalFake } from '../_rollback-journal-fake.js';
import { readAtKeyRegion } from '../_state-read-double.js';

export type Bag = Record<string, unknown>;

const REGION = 'us-east-1';
const STACK = 'unsent-secret';

export class UnsentSecretWorld {
  state: StackState = {
    version: STATE_SCHEMA_VERSION_CURRENT,
    region: REGION,
    stackName: STACK,
    resources: {},
    outputs: {},
    lastModified: 0,
  };
  /** What AWS holds. */
  live: Bag = {};
  private created = 0;
  /** The keys each update sent. */
  readonly sent: string[][] = [];
  readonly saved: StackState[] = [];
  readonly journaled: unknown[] = [];
  /** Whether a deploy finds what the ones before it journaled. */
  readsJournal = false;
  /** Whether AWS refuses the update of any other type. */
  failsLater = false;
  /** Whether AWS keeps a property the template drops. */
  keepsRemoved = false;
  /** Whether the provider compares the record with the values, as most do: a secret is sent again. */
  comparesValues = false;
  /** Whether the provider says what an update left out: most types say nothing. */
  reportsLeftOut = true;
  /** How AWS returns what it holds. */
  render: (live: Bag) => Bag = (live) => live;

  constructor(
    readonly type: string,
    readonly provisionedBy: 'sdk' | 'cc-api' = 'sdk'
  ) {}

  readonly provider = {
    create: async (_id: string, type: string, props: Bag) => {
      if (type !== this.type) return { physicalId: `${type}-id`, attributes: {} };
      this.live = structuredClone(props);
      return { physicalId: `${type}-id-${++this.created}`, attributes: {} };
    },
    update: async (
      _id: string,
      physicalId: string,
      type: string,
      props: Bag,
      previous: Bag,
      context?: { changedProperties?: ReadonlySet<string> }
    ) => {
      if (type !== this.type) {
        if (this.failsLater) {
          throw Object.assign(new Error('refused'), { name: 'ValidationException' });
        }
        return { physicalId, wasReplaced: false };
      }
      const keys = [...new Set([...Object.keys(props), ...Object.keys(previous)])].filter(
        (key) =>
          (this.comparesValues ? undefined : context?.changedProperties?.has(key)) ??
          JSON.stringify(props[key]) !== JSON.stringify(previous[key])
      );
      this.sent.push(keys.sort());
      for (const key of keys) {
        if (key in props) this.live[key] = structuredClone(props[key]);
        else if (!this.keepsRemoved) delete this.live[key];
      }
      return {
        physicalId,
        wasReplaced: false,
        ...(!this.comparesValues && this.reportsLeftOut && {
          leftOutProperties: Object.keys(props).filter((key) => !keys.includes(key)),
        }),
      };
    },
    delete: async () => undefined,
    getAttribute: async () => undefined,
    readCurrentState: async (_p: string, _l: string, type: string) =>
      type === this.type ? this.render(structuredClone(this.live)) : undefined,
  };

  async deploy(template: unknown, options: Bag = {}): Promise<unknown> {
    const registry = {
      getProvider: () => this.provider,
      getProviderFor: () => ({ provider: this.provider, provisionedBy: this.provisionedBy }),
      getCloudControlProvider: () => this.provider,
      getRegisteredTypes: () => [],
      validateResourceTypes: () => undefined,
      validateResourceProperties: () => undefined,
      ccRouteUnavailableReason: () => undefined,
      setCustomResourceResponseBucket: () => undefined,
    };
    const backend = {
      prefix: 'cdkd',
      loadCreateTokenLedger: async () => null,
      saveCreateTokenLedger: async () => undefined,
      readOwnStateWrite: async () => ({ kind: 'foreign' }),
      ...rollbackJournalFake({
        appendRollbackJournalSegment: async (_s, _r, segment) => {
          this.journaled.push(structuredClone(segment));
        },
        setRollbackJournalFailedOperations: async () => undefined,
        deleteRollbackJournal: async () => true,
        loadRollbackJournal: async () =>
          this.readsJournal
            ? ({
                journalVersion: 1,
                stackName: STACK,
                region: REGION,
                segments: structuredClone(this.journaled),
              } as never)
            : null,
        markRollbackJournalSuperseded: async () => undefined,
        popRollbackJournalSegment: async () => 0,
      }),
      getState: async () => readAtKeyRegion(structuredClone(this.state), REGION),
      saveState: async (_s: string, _r: string, next: StackState) => {
        this.state = JSON.parse(JSON.stringify(next)) as StackState;
        this.saved.push(this.state);
        return 'e';
      },
      purgeRollbackJournalVersions: async () => undefined,
      rollbackJournalReadAbsent: () => false,
      warmConnections: async () => undefined,
      listStacks: async () => [{ stackName: STACK, region: REGION }],
    };
    const engine = new DeployEngine(
      backend as never,
      { acquireLockWithRetry: async () => true, releaseLock: async () => undefined } as never,
      new DagBuilder(),
      new DiffCalculator(),
      registry as never,
      { dryRun: false, captureObservedState: true, ...options } as never,
      REGION
    );
    return await engine.deploy(STACK, template as never).then(
      () => undefined,
      (error: unknown) => error
    );
  }
}
