/** A real engine, nested stack provider and diff over a fake provider and fake secret stores. */
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vite-plus/test';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import { clearRecordedSecretExpressions } from '../../../src/deployment/secret-redaction/mask-only.js';
import { clearRecoverableMaskedOutputs } from '../../../src/deployment/secret-redaction.js';
import { resetCreateOnlyCredentialNeedles } from '../../../src/deployment/secret-redaction/create-only-credential-copies.js';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { runRollbackReplay, type RollbackReplayContext } from '../../../src/cli/commands/rollback/replay.js';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import { getLogger } from '../../../src/utils/logger.js';
import { buildDiffTree } from '../../../src/cli/commands/diff-recursive/build-tree.js';
import { withReadOnceStateReads } from '../../../src/cli/commands/diff-recursive/read-once-backend.js';
import { diffTreeToJson } from '../../../src/cli/commands/diff-recursive/json.js';
import type { DiffTreeNode } from '../../../src/cli/commands/diff-recursive/types.js';
import * as journals from '../../../src/state/s3-state-backend/rollback-journal.js';
import { NestedStackProvider } from '../../../src/provisioning/providers/nested-stack-provider.js';
import {
  withNestedStackContext,
  type NestedStackProviderContext,
} from '../../../src/provisioning/nested-stack-context.js';
import { exportEntry } from '../../../src/state/export-index-store.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, StackState } from '../../../src/types/state.js';

export const PARENT = 's';
export const CHILD = 's~Child';
const REGION = 'us-east-1';

export interface SplitDiff {
  changes: Map<string, ResourceChange>;
  outputs: string[];
  child?: { changes: Map<string, ResourceChange>; outputs: string[] };
  printed: string;
  /** What `cdkd diff --json` prints. */
  json: string;
}

export interface Harness {
  /** The stack the next call deploys, compares or rolls back. */
  stack: string;
  states: Map<string, StackState>;
  deploy(
    template: CloudFormationTemplate,
    options?: Record<string, unknown>,
    child?: CloudFormationTemplate,
    /** The template of the child's own nested stack, at `GRANDCHILD_PATH`. */
    grandchild?: CloudFormationTemplate
  ): Promise<void>;
  diff(template: CloudFormationTemplate, child?: CloudFormationTemplate): Promise<SplitDiff>;
  /** Every plan of the last deploy, by logical id. */
  plan: Map<string, ResourceChange>;
  sent: string[];
  live: Map<string, Record<string, unknown>>;
  /** What AWS holds, by physical id: a replacement has two copies until one is deleted. */
  copies: Map<string, Record<string, unknown>>;
  saves: number;
  /** Reads of a state record or a rollback journal. */
  reads: number;
  /** Whether the exports index names the exports; without it every import scans the records. */
  indexed: boolean;
  /** Stacks whose record a newer cdkd wrote: only a read that writes nothing back takes it. */
  newer: Set<string>;
  /** Logical ids whose create and update AWS refuses. */
  refused: Set<string>;
  /** Logical ids whose create AWS refuses once their old copy is deleted. */
  refusedOnceDeleted: Set<string>;
  /** Logical ids whose create or update AWS applies and then reports as failed. */
  appliedThenFailed: Set<string>;
  /** The run is killed once AWS applied the update of this one: nothing is sent or saved after. */
  killedAfter?: string;
  /** The run is killed at this write to the bucket, counted from 1: that write is lost too. */
  killedAtWrite?: number;
  /** Whether the last run was killed. */
  wasKilled: () => boolean;
  /** The writes the last run had made when AWS refused something. */
  writesBeforeRefusal: number;
  /** Lets a deploy read a resource back from AWS. */
  readsBack: boolean;
  /** Attributes repeat the properties sent, as an SSM parameter's `Value` does. */
  repeats: boolean;
  /** The attributes AWS returns for the properties sent, where they are not just those. */
  echo?: (properties: Record<string, unknown>) => Record<string, unknown>;
  /** The physical id AWS gives for the properties sent, where it is built from them. */
  physicalIdOf?: (properties: Record<string, unknown>) => string | undefined;
  /** The `NoEcho` `Data` a custom resource returns for the properties sent, if it returns any. */
  noEchoData?: (properties: Record<string, unknown>) => Record<string, unknown> | undefined;
  /** `cdkd rollback` in a later process. */
  rollback(options?: object): Promise<void>;
  /** The rollback journal segments the last deploy wrote. */
  journal: unknown[];
  /** The rollback journal of each stack, as the bucket holds it. */
  journals: Map<string, string>;
}

export const GRANDCHILD_PATH = 'grandchild.nested.template.json';

function templateFile(
  template: CloudFormationTemplate,
  grandchild?: CloudFormationTemplate
): { path: string; remove: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'cdkd-split-'));
  const path = join(dir, 'child.nested.template.json');
  writeFileSync(path, JSON.stringify(template));
  if (grandchild) writeFileSync(join(dir, GRANDCHILD_PATH), JSON.stringify(grandchild));
  return { path, remove: () => rmSync(dir, { recursive: true, force: true }) };
}

/** Each command is a process of its own. */
function startProcess(): void {
  clearRecordedSecretExpressions();
  clearRecoverableMaskedOutputs();
  resetCreateOnlyCredentialNeedles();
}

/** `rollback` registers the real classes, then the harness answers for them. */
class UnusedProvider {
  static isActive = (): boolean => false;
}

/** `created` counts the resources that an earlier harness made, where its records are loaded. */
export function secretSplitHarness(created = 0): Harness {
  const live = new Map<string, Record<string, unknown>>();
  const copies = new Map<string, Record<string, unknown>>();
  let killed = false;
  const refuse = (id: string): void => {
    if (killed) throw new Error('the run was killed');
    if (h.refused.has(id)) {
      h.writesBeforeRefusal = writes;
      throw Object.assign(new Error('refused by AWS'), {
        name: 'ValidationException',
        $metadata: { httpStatusCode: 400 },
      });
    }
  };
  const applied = (id: string): void => {
    if (h.killedAfter === id) {
      killed = true;
      throw new Error('the run was killed');
    }
    if (h.appliedThenFailed.has(id)) throw new Error('timed out waiting for the resource');
  };
  let writes = 0;
  const written = (): void => {
    writes += 1;
    if (h.killedAtWrite === writes) killed = true;
    if (killed) throw new Error('the run was killed');
  };
  const attributesOf = (properties: Record<string, unknown>): Record<string, unknown> =>
    structuredClone(h.echo?.(properties) ?? (h.repeats ? properties : {}));
  const returned = (
    type: string,
    properties: Record<string, unknown>
  ): {
    attributes: Record<string, unknown>;
    noEchoAttributeNames?: string[];
    noEchoAttributes?: boolean;
  } => {
    const data = type.startsWith('Custom::') ? h.noEchoData?.(properties) : undefined;
    return type === 'AWS::IAM::AccessKey'
      ? { attributes: attributesOf(properties), noEchoAttributeNames: ['SecretAccessKey'] }
      : data !== undefined
        ? { attributes: data, noEchoAttributes: true }
        : { attributes: attributesOf(properties) };
  };
  /** AWS returns the secret of an access key only when it creates the key. */
  const withKeySecret = (copy: Record<string, unknown> | undefined): object =>
    copy && 'SecretAccessKey' in copy ? { SecretAccessKey: copy['SecretAccessKey'] } : {};
  const readable = (copy: Record<string, unknown>): Record<string, unknown> => {
    const { SecretAccessKey: _secret, ...rest } = copy;
    return rest;
  };
  const withoutKeySecret = <T extends { attributes: Record<string, unknown> }>(
    type: string,
    result: T
  ): T =>
    type === 'AWS::IAM::AccessKey' ? { ...result, attributes: readable(result.attributes) } : result;
  const leaf = {
    create: async (id: string, type: string, properties: Record<string, unknown>) => {
      refuse(id);
      const named = h.physicalIdOf?.(properties);
      if (named !== undefined && copies.has(named)) {
        throw Object.assign(new Error(`${named} already exists`), {
          name: 'ResourceAlreadyExistsException',
          $metadata: { httpStatusCode: 400 },
        });
      }
      if (h.refusedOnceDeleted.has(id) && h.sent.includes(`delete ${id}`)) {
        throw Object.assign(new Error('refused by AWS'), {
          name: 'ValidationException',
          $metadata: { httpStatusCode: 400 },
        });
      }
      h.sent.push(`create ${id}`);
      live.set(id, structuredClone(properties));
      applied(id);
      created += 1;
      const result = returned(type, properties);
      const physicalId = h.physicalIdOf?.(properties) ?? `p-${created}`;
      copies.set(physicalId, {
        ...structuredClone(properties),
        ...(type === 'AWS::IAM::AccessKey' && result.attributes),
      });
      return { physicalId, ...result };
    },
    update: async (id: string, physicalId: string, type: string, properties: Record<string, unknown>) => {
      refuse(id);
      h.sent.push(`update ${id}`);
      const now = structuredClone(properties);
      const earlier = copies.get(physicalId);
      // AWS changes no create-only property in place.
      if (type === 'AWS::SNS::Subscription' && earlier && 'Endpoint' in now) {
        now['Endpoint'] = earlier['Endpoint'];
      }
      // `UpdateSecret` keeps a value that is not sent.
      if (type === 'AWS::SecretsManager::Secret' && earlier && now['SecretString'] === '***') {
        now['SecretString'] = earlier['SecretString'];
      }
      live.set(id, now);
      copies.set(physicalId, { ...withKeySecret(earlier), ...structuredClone(now) });
      applied(id);
      return {
        physicalId,
        wasReplaced: false,
        ...withoutKeySecret(type, returned(type, properties)),
      };
    },
    delete: async (id: string, physicalId: string) => {
      h.sent.push(`delete ${id}`);
      copies.delete(physicalId);
    },
    getAttribute: async () => undefined,
    get import() {
      return h.readsBack
        ? async (input: { logicalId: string; knownPhysicalId?: string }) =>
            live.has(input.logicalId)
              ? {
                  physicalId: input.knownPhysicalId!,
                  attributes: readable(
                    attributesOf(
                      readable(copies.get(input.knownPhysicalId!) ?? live.get(input.logicalId)!)
                    )
                  ),
                }
              : null
        : undefined;
    },
    get readCurrentState() {
      return h.readsBack
        ? async (physicalId: string, id: string) =>
            structuredClone(readable(copies.get(physicalId) ?? live.get(id) ?? {}))
        : undefined;
    },
  };
  class RecordingDiff extends DiffCalculator {
    override async calculateDiff(
      ...args: Parameters<DiffCalculator['calculateDiff']>
    ): ReturnType<DiffCalculator['calculateDiff']> {
      const changes = await super.calculateDiff(...args);
      for (const [id, change] of changes) h.plan.set(id, structuredClone(change));
      return changes;
    }
  }
  const backend = {
    getState: async (name: string, _region: string, options?: { readOnly?: boolean }) => {
      h.reads += 1;
      if (h.newer.has(name) && options?.readOnly !== true) throw new Error('Unsupported state schema');
      const state = h.states.get(name);
      return state === undefined ? null : { state: structuredClone(state), etag: 'e' };
    },
    listStacks: async () => [...h.states.keys()].map((stackName) => ({ stackName, region: REGION })),
    saveState: async (name: string, _r: string, next: StackState) => {
      written();
      h.states.set(name, JSON.parse(JSON.stringify(next)) as StackState);
      h.saves += 1;
      return 'etag';
    },
    loadCreateTokenLedger: vi.fn().mockResolvedValue(null),
    saveCreateTokenLedger: vi.fn().mockResolvedValue(undefined),
    readOwnStateWrite: async () => ({ kind: 'own', etag: 'e' }),
    stackRef: (name: string) => name,
    purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
    rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
    stackInstanceIdForFirstWrite: async () => '11111111-2222-4333-8444-555555555555',
    warmConnections: vi.fn().mockResolvedValue(undefined),
    saveRollbackJournal: vi.fn().mockResolvedValue(undefined),
    ...Object.fromEntries(
      Object.entries(journals).filter(([, member]) => typeof member === 'function')
    ),
    appendRollbackJournalSegment: async (name: string, region: string, ...rest: unknown[]) => {
      h.journal.push(structuredClone(rest[0]));
      written();
      await (
        journals.appendRollbackJournalSegment as unknown as (...args: unknown[]) => Promise<void>
      ).call(backend, name, region, ...rest);
    },
    journalTouches: new Map<string, number>(),
    journalsReadAbsent: new Set<string>(),
    rollbackJournalKey: (name: string) => name,
    getRollbackJournalKey: (name: string) => name,
    readStackFile: async (key: string) => {
      h.reads += 1;
      return h.journals.get(key) ?? null;
    },
    putRawObject: async (key: string, body: string) => {
      written();
      h.journals.set(key, body);
    },
    deleteRollbackJournal: async (name: string) => {
      written();
      h.journals.delete(name);
    },
  };
  const exportIndexStore = {
    updateForStack: vi.fn().mockResolvedValue(undefined),
    prefetch: vi.fn().mockResolvedValue(undefined),
    lookup: async (name: string) => {
      if (!h.indexed) return null;
      for (const [producerStack, state] of h.states) {
        const names = state.exportNames as string[] | undefined;
        if (names?.includes(name)) {
          return exportEntry(name, state.outputs[name], producerStack, REGION, () => false, state);
        }
      }
      return null;
    },
    patchEntry: vi.fn().mockResolvedValue(undefined),
  };
  const h: Harness = {
    stack: PARENT,
    states: new Map(),
    plan: new Map(),
    sent: [],
    live,
    copies,
    saves: 0,
    reads: 0,
    indexed: false,
    newer: new Set(),
    refused: new Set(),
    refusedOnceDeleted: new Set(),
    appliedThenFailed: new Set(),
    readsBack: false,
    repeats: false,
    wasKilled: () => killed,
    writesBeforeRefusal: 0,
    journal: [],
    journals: new Map(),
    deploy: async (template, extra = {}, child, grandchild) => {
      startProcess();
      h.sent.length = 0;
      killed = false;
      writes = 0;
      h.journal.length = 0;
      h.plan.clear();
      const nested = new NestedStackProvider();
      const pick = (type: string): unknown =>
        type === 'AWS::CloudFormation::Stack' ? nested : leaf;
      const providerRegistry = {
        getProvider: (type: string) => pick(type),
        getProviderFor: (input: { resourceType: string }) => ({
          provider: pick(input.resourceType),
          provisionedBy: 'sdk',
        }),
        getRegisteredTypes: () => [],
        validateResourceTypes: vi.fn(),
        validateResourceProperties: vi.fn(),
        ccRouteUnavailableReason: () => undefined,
      };
      const lockManager = {
        acquireLockWithRetry: vi.fn().mockResolvedValue(true),
        listRetiringExports: vi.fn().mockResolvedValue(undefined),
        getLockInfo: async () => null,
        releaseLock: vi.fn().mockResolvedValue(undefined),
      };
      const dagBuilder = new DagBuilder();
      const diffCalculator = new RecordingDiff();
      const options = {
        captureObservedState: false,
        concurrency: 1,
        // A nested stack reverts by the journal segments of the run.
        eventRecorder: { runId: `run-${randomUUID()}`, record: vi.fn() },
        ...extra,
      };
      const engine = new DeployEngine(
        backend as never,
        lockManager as never,
        dagBuilder,
        diffCalculator,
        providerRegistry as never,
        options as never,
        REGION,
        exportIndexStore as never
      );
      const file = child && templateFile(child, grandchild);
      const context = {
        stateBackend: backend,
        lockManager,
        providerRegistry,
        parentStackName: h.stack,
        parentRegion: REGION,
        accountId: '123456789012',
        awsClients: {},
        stateBucket: 'state',
        exportIndexStore,
        nestedTemplates: file ? { Child: file.path } : {},
        dagBuilder,
        diffCalculator,
        options,
      } as unknown as NestedStackProviderContext;
      try {
        await withNestedStackContext(context, () =>
          engine.deploy(h.stack, structuredClone(template))
        );
      } finally {
        file?.remove();
      }
    },
    rollback: async (options = {}) => {
      startProcess();
      h.sent.length = 0;
      killed = false;
      writes = 0;
      const nested = new NestedStackProvider();
      const pick = (type: string): never =>
        (type === 'AWS::CloudFormation::Stack' ? nested : leaf) as never;
      const spies = [
        vi.spyOn(ProviderRegistry.prototype, 'getProvider').mockImplementation(pick),
        vi
          .spyOn(ProviderRegistry.prototype, 'getProviderFor')
          .mockImplementation(
            ({ resourceType }) => ({ provider: pick(resourceType), provisionedBy: 'sdk' }) as never
          ),
      ];
      const setup = {
        bucket: 'state',
        prefix: 'cdkd',
        region: REGION,
        stateBackend: backend,
        lockManager: {
          acquireLockWithRetry: vi.fn().mockResolvedValue(true),
          listRetiringExports: vi.fn().mockResolvedValue(undefined),
          getLockInfo: async () => null,
          releaseLock: vi.fn().mockResolvedValue(undefined),
        },
        exportIndexStore,
        awsClients: {},
      };
      try {
        await runRollbackReplay({
          providerClasses: new Proxy({}, { get: () => UnusedProvider }),
          setup,
          options,
          logger: getLogger(),
          stackName: h.stack,
          region: REGION,
          crossPrefixScan: Promise.resolve({ kind: 'clear' }),
          finalSnapshotClients: {},
          skipConfirmation: true,
        } as unknown as RollbackReplayContext);
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    },
    diff: async (template, child) => {
      startProcess();
      const file = child && templateFile(child);
      try {
        const node = await buildDiffTree({
          stackName: h.stack,
          displayName: h.stack,
          region: REGION,
          template: structuredClone(template),
          nestedTemplates: file ? { Child: file.path } : {},
          recursive: true,
          isNestedChild: false,
          stateBackend: withReadOnceStateReads(backend as never),
          diffCalculator: new DiffCalculator(),
        });
        const shown = (at: DiffTreeNode): NonNullable<SplitDiff['child']> => ({
          changes: at.changes,
          outputs: at.outputChanges.map((change) => `${change.changeType} ${change.name}`),
        });
        const [first] = node.children;
        return {
          ...shown(node),
          ...(first && { child: shown(first) }),
          json: JSON.stringify(diffTreeToJson(node)),
          printed: JSON.stringify(
            [node, ...node.children].map((at) => [[...at.changes], at.outputChanges])
          ),
        };
      } finally {
        file?.remove();
      }
    },
  };
  return h;
}
