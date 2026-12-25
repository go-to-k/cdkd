/** A real engine, nested stack provider and diff over a fake provider and fake secret stores. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vite-plus/test';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import { clearRecordedSecretExpressions } from '../../../src/deployment/secret-redaction/mask-only.js';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { buildDiffTree } from '../../../src/cli/commands/diff-recursive/build-tree.js';
import { diffTreeToJson } from '../../../src/cli/commands/diff-recursive/json.js';
import type { DiffTreeNode } from '../../../src/cli/commands/diff-recursive/types.js';
import { NestedStackProvider } from '../../../src/provisioning/providers/nested-stack-provider.js';
import {
  withNestedStackContext,
  type NestedStackProviderContext,
} from '../../../src/provisioning/nested-stack-context.js';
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
  /** Logical ids whose create and update AWS refuses. */
  refused: Set<string>;
  /** Logical ids whose create or update AWS applies and then reports as failed. */
  appliedThenFailed: Set<string>;
  /** The run is killed once AWS applied the update of this one: nothing is sent or saved after. */
  killedAfter?: string;
  /** Lets a deploy read a resource back from AWS. */
  readsBack: boolean;
  /** Attributes repeat the properties sent, as an SSM parameter's `Value` does. */
  repeats: boolean;
  /** The attributes AWS returns for the properties sent, where they are not just those. */
  echo?: (properties: Record<string, unknown>) => Record<string, unknown>;
  /** The `NoEcho` `Data` a custom resource returns for the properties sent. */
  noEchoData?: (properties: Record<string, unknown>) => Record<string, unknown>;
  /** The rollback journal segments the last deploy wrote. */
  journal: unknown[];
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

export function secretSplitHarness(): Harness {
  let created = 0;
  const live = new Map<string, Record<string, unknown>>();
  const copies = new Map<string, Record<string, unknown>>();
  let killed = false;
  const refuse = (id: string): void => {
    if (killed) throw new Error('the run was killed');
    if (h.refused.has(id)) {
      throw Object.assign(new Error('refused by AWS'), { name: 'ValidationException' });
    }
  };
  const applied = (id: string): void => {
    if (h.killedAfter === id) {
      killed = true;
      throw new Error('the run was killed');
    }
    if (h.appliedThenFailed.has(id)) throw new Error('timed out waiting for the resource');
  };
  const attributesOf = (properties: Record<string, unknown>): Record<string, unknown> =>
    structuredClone(h.echo?.(properties) ?? (h.repeats ? properties : {}));
  const returned = (type: string, properties: Record<string, unknown>): object =>
    type === 'AWS::IAM::AccessKey'
      ? { attributes: attributesOf(properties), noEchoAttributeNames: ['SecretAccessKey'] }
      : type.startsWith('Custom::') && h.noEchoData !== undefined
        ? { attributes: h.noEchoData(properties), noEchoAttributes: true }
        : { attributes: attributesOf(properties) };
  const leaf = {
    create: async (id: string, type: string, properties: Record<string, unknown>) => {
      refuse(id);
      h.sent.push(`create ${id}`);
      live.set(id, structuredClone(properties));
      applied(id);
      created += 1;
      copies.set(`p-${created}`, structuredClone(properties));
      return { physicalId: `p-${created}`, ...returned(type, properties) };
    },
    update: async (id: string, physicalId: string, type: string, properties: Record<string, unknown>) => {
      refuse(id);
      h.sent.push(`update ${id}`);
      live.set(id, structuredClone(properties));
      copies.set(physicalId, structuredClone(properties));
      applied(id);
      return {
        physicalId,
        wasReplaced: false,
        ...returned(type, properties),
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
                  attributes: attributesOf(live.get(input.logicalId)!),
                }
              : null
        : undefined;
    },
    get readCurrentState() {
      return h.readsBack
        ? async (_physicalId: string, id: string) => structuredClone(live.get(id))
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
    getState: async (name: string) => {
      const state = h.states.get(name);
      return state === undefined ? null : { state: structuredClone(state), etag: 'e' };
    },
    listStacks: async () => [...h.states.keys()].map((stackName) => ({ stackName, region: REGION })),
    saveState: async (name: string, _r: string, next: StackState) => {
      if (killed) throw new Error('the run was killed');
      h.states.set(name, JSON.parse(JSON.stringify(next)) as StackState);
      h.saves += 1;
      return 'etag';
    },
    loadRollbackJournal: vi.fn().mockResolvedValue(null),
    loadCreateTokenLedger: vi.fn().mockResolvedValue(null),
    purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
    rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
    // A custom resource is given the stack's id.
    stackInstanceIdForFirstWrite: async () =>
      h.noEchoData && '11111111-2222-4333-8444-555555555555',
    warmConnections: vi.fn().mockResolvedValue(undefined),
    saveRollbackJournal: vi.fn().mockResolvedValue(undefined),
    appendRollbackJournalSegment: async (_s: string, _r: string, segment: unknown) => {
      h.journal.push(structuredClone(segment));
    },
    popRollbackJournalSegment: vi.fn(),
    deleteRollbackJournal: vi.fn().mockResolvedValue(undefined),
  };
  const exportIndexStore = {
    updateForStack: vi.fn().mockResolvedValue(undefined),
    prefetch: vi.fn().mockResolvedValue(undefined),
    lookup: vi.fn().mockResolvedValue(null),
    patchEntry: vi.fn().mockResolvedValue(undefined),
  };
  const h: Harness = {
    states: new Map(),
    plan: new Map(),
    sent: [],
    live,
    copies,
    saves: 0,
    refused: new Set(),
    appliedThenFailed: new Set(),
    readsBack: false,
    repeats: false,
    journal: [],
    deploy: async (template, extra = {}, child, grandchild) => {
      clearRecordedSecretExpressions();
      h.sent.length = 0;
      killed = false;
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
        releaseLock: vi.fn().mockResolvedValue(undefined),
      };
      const dagBuilder = new DagBuilder();
      const diffCalculator = new RecordingDiff();
      const options = { captureObservedState: false, concurrency: 1, ...extra };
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
        parentStackName: PARENT,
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
          engine.deploy(PARENT, structuredClone(template))
        );
      } finally {
        file?.remove();
      }
    },
    diff: async (template, child) => {
      clearRecordedSecretExpressions();
      const file = child && templateFile(child);
      try {
        const node = await buildDiffTree({
          stackName: PARENT,
          displayName: PARENT,
          region: REGION,
          template: structuredClone(template),
          nestedTemplates: file ? { Child: file.path } : {},
          recursive: true,
          isNestedChild: false,
          stateBackend: backend as never,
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
