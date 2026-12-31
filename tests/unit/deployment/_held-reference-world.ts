/**
 * Deploys and diffs over the real engine and nested stack provider. A test file mocks the modules
 * `_held-reference-doubles.ts` stands in for.
 */
import { clearRecoverableMaskedOutputs } from '../../../src/deployment/secret-redaction.js';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect } from 'vite-plus/test';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { buildDiffTree } from '../../../src/cli/commands/diff-recursive.js';
import { diffTreeToJson } from '../../../src/cli/commands/diff-recursive/json.js';
import { renderChangeLines } from '../../../src/cli/commands/diff-recursive/render.js';
import { runDriftForStack } from '../../../src/cli/commands/drift/detect.js';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import {
  formatNoEchoMac,
  noEchoMacBinding,
  noEchoMacMessage,
} from '../../../src/deployment/noecho-value-macs.js';
import { clearRecordedSecretExpressions } from '../../../src/deployment/secret-redaction.js';
import { withNestedStackContext } from '../../../src/provisioning/nested-stack-context.js';
import { findActionableSdkUnwired } from '../../../src/provisioning/property-coverage.js';
import { ProviderRegistry, wouldReturnToSdkProvider } from '../../../src/provisioning/provider-registry.js';
import { NestedStackProvider } from '../../../src/provisioning/providers/nested-stack-provider.js';
import {
  parseRollbackJournal,
  ROLLBACK_JOURNAL_VERSION,
  type RollbackJournal,
  type RollbackJournalSegment,
} from '../../../src/types/rollback-journal.js';
import type { StackState } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import { noteAcceptedCall } from '../../../src/utils/accepted-writes.js';
import { aws, KEY_ARN, logged } from './_held-reference-doubles.js';
import type { Bag } from './_held-reference-harness.js';
import { rollbackJournalFake } from '../_rollback-journal-fake.js';

export const REGION = 'us-east-1';
const dir = mkdtempSync(join(tmpdir(), 'cdkd-held-noecho-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** AWS and the state bucket, over several deploys of the stack `R`. */
export class World {
  readonly states = new Map<string, StackState>();
  readonly live = new Map<string, Bag>();
  readonly written: unknown[] = [];
  sent: Array<{ op: string; id: string; props: Bag }> = [];
  /** Resources whose next create or update fails. */
  readonly failing = new Set<string>();
  /** What the next runs pass as `--prefer-sdk-route`; the types named here route by the real rule. */
  preferSdkRoute: { types: readonly string[]; keys: ReadonlySet<string> } | undefined;
  /** Resources whose next update AWS accepts and then fails. */
  readonly acceptedThenFailing = new Set<string>();
  readonly journals = new Map<string, RollbackJournal>();
  /** The properties the last deploy told a provider of `id` that changed. */
  readonly toldChanged = new Map<string, string[]>();
  constructor(
    readonly unreported: readonly string[] = [],
    /** Resource types that Cloud Control writes. */
    readonly viaCloudControl: readonly string[] = []
  ) {}

  nested(template: Bag, Parameters: Bag = {}): Bag {
    const text = JSON.stringify(template);
    const file = `${createHash('sha256').update(text).digest('hex')}.json`;
    writeFileSync(join(dir, file), text);
    return {
      Type: 'AWS::CloudFormation::Stack',
      Properties: { TemplateURL: `https://example.com/${file}`, Parameters },
      Metadata: { 'aws:asset:path': file },
    };
  }

  filesOf(template: Bag): Record<string, string> {
    return Object.fromEntries(
      Object.entries(template['Resources'] as Record<string, Bag>).flatMap(([id, r]) =>
        r['Metadata'] === undefined
          ? []
          : [[id, join(dir, (r['Metadata'] as Bag)['aws:asset:path'] as string)]]
      )
    );
  }

  readonly backend = {
    ...rollbackJournalFake({
    loadRollbackJournal: async (name: string) => {
      const journal = this.journals.get(name);
      return journal === undefined ? null : parseRollbackJournal(JSON.stringify(journal), name);
    },
    appendRollbackJournalSegment: async (...args: Parameters<S3StateBackend['appendRollbackJournalSegment']>) => {
      this.written.push(structuredClone(args.filter((a) => typeof a !== 'function')));
      const [stackName, region, segment] = args;
      const segments = this.journals.get(stackName)?.segments ?? [];
      this.journals.set(stackName, {
        journalVersion: ROLLBACK_JOURNAL_VERSION,
        stackName,
        region,
        segments: [...segments, structuredClone(segment)],
      });
    },
    deleteRollbackJournal: async (name: string) => {
      this.journals.delete(name);
      return true;
    },
    addRollbackJournalEvidence: async (name, _region, evidence, at) => {
      const segments = this.journals.get(name)?.segments ?? [];
      const segment =
        at === undefined
          ? segments.at(-1)
          : segments.findLast((s) => s.timestamp === at.timestamp && s.runId === at.runId);
      if (segment === undefined) throw new Error(`no rollback journal segment of ${name}`);
      Object.assign(segment, structuredClone(evidence));
    },
    popRollbackJournalSegment: async (name: string) => {
      const journal = this.journals.get(name);
      journal?.segments.pop();
      if (journal?.segments.length === 0) this.journals.delete(name);
      return journal?.segments.length ?? 0;
    },
    }),
    getState: async (name: string) => {
      const state = this.states.get(name);
      return state === undefined ? null : { state: structuredClone(state), etag: `e-${name}` };
    },
    saveState: async (name: string, _region: string, state: StackState) => {
      this.states.set(name, structuredClone(state));
      this.written.push(structuredClone(state));
      return `e-${name}`;
    },
    listStacks: async () => [...this.states.keys()].map((stackName) => ({ stackName, region: REGION })),
    stackInstanceIdForFirstWrite: async () => '00000000-0000-4000-8000-000000000000',
    loadCreateTokenLedger: async () => null,
    purgeRollbackJournalVersions: async () => undefined,
    rollbackJournalReadAbsent: () => false,
    warmConnections: async () => undefined,
  };

  async deploy(template: Bag, options: Bag = {}): Promise<unknown> {
    // Each deploy is a process of its own.
    clearRecoverableMaskedOutputs();
    this.sent = [];
    this.toldChanged.clear();
    this.written.length = 0;
    logged.all.length = 0;
    logged.printed.length = 0;
    logged.warn.length = 0;
    clearRecordedSecretExpressions();
    const providerRegistry = this.providerRegistry();
    const lockManager = {
      listRetiringExports: async () => undefined,
      acquireLockWithRetry: async () => true,
      releaseLock: async () => undefined,
      getLockInfo: async () => null,
    };
    const exportIndexStore = {
      updateForStack: async () => undefined,
      prefetch: async () => undefined,
      lookup: async () => null,
      patchEntry: async () => undefined,
    };
    const dagBuilder = new DagBuilder();
    const diffCalculator = new DiffCalculator();
    const all = { dryRun: false, concurrency: 1, captureObservedState: false, ...options };
    const engine = new DeployEngine(
      this.backend as never,
      lockManager as never,
      dagBuilder,
      diffCalculator,
      providerRegistry as never,
      all as never,
      REGION,
      exportIndexStore as never
    );
    return withNestedStackContext(
      {
        stateBackend: this.backend,
        lockManager,
        providerRegistry,
        parentStackName: 'R',
        parentRegion: REGION,
        accountId: '123456789012',
        awsClients: {},
        stateBucket: 'b',
        exportIndexStore,
        nestedTemplates: this.filesOf(template),
        dagBuilder,
        diffCalculator,
        options: all,
      } as never,
      () => engine.deploy('R', structuredClone(template) as never)
    ).then(
      () => undefined,
      (error: unknown) => error
    );
  }

  /** The real nested stack provider beside a leaf provider over `live`. */
  providerRegistry() {
    const note = (op: string, id: string, props: Bag): void => {
      if (this.failing.delete(id)) throw Object.assign(new Error('refused'), { name: 'ValidationException' });
      this.sent.push({ op, id, props: structuredClone(props) });
      this.live.set(id, structuredClone(props));
      if (op === 'update' && this.acceptedThenFailing.delete(id)) {
        noteAcceptedCall({ clientName: 'LambdaClient', commandName: 'InvokeCommand' });
        throw Object.assign(new Error('the wait timed out'), { name: 'TimeoutError' });
      }
    };
    /** A custom resource whose handler answers its own input, with `NoEcho`. */
    const answered = (id: string, props: Bag): Bag =>
      id.startsWith('Source')
        ? { attributes: { Secret: props['Secret'] }, noEchoAttributes: true }
        : {};
    const leaf = {
      create: async (id: string, _t: string, props: Bag) => {
        note('create', id, props);
        return {
          physicalId: String(props['QueueName'] ?? `${id}-${randomUUID()}`),
          attributes:
            id === 'Role'
              ? { Arn: `arn:aws:iam::123456789012:role/${id}` }
              : id === 'Topic'
                ? { TopicArn: `arn:aws:sns:${REGION}:123456789012:${String(props['TopicName'])}` }
                : {},
          ...answered(id, props),
        };
      },
      update: async (
        id: string,
        physicalId: string,
        _t: string,
        props: Bag,
        _previous?: Bag,
        context?: { changedProperties?: ReadonlySet<string> }
      ) => {
        this.toldChanged.set(id, [...(context?.changedProperties ?? [])].sort());
        note('update', id, props);
        return { physicalId, wasReplaced: false, attributes: {}, ...answered(id, props) };
      },
      delete: async () => undefined,
      getAttribute: async () => undefined,
      readCurrentState: async (_p: string, id: string) => {
        const held = this.live.get(id);
        return held === undefined
          ? undefined
          : structuredClone(
              Object.fromEntries(Object.entries(held).filter(([k]) => !this.unreported.includes(k)))
            );
      },
    };
    const nested = new NestedStackProvider();
    const routed = ({
      resourceType,
      properties,
      previousProperties,
      provisionedBy,
    }: Parameters<ProviderRegistry['getProviderFor']>[0]): 'sdk' | 'cc-api' => {
      const allowed = this.preferSdkRoute!.keys;
      const stays =
        provisionedBy === 'cc-api' &&
        !wouldReturnToSdkProvider({
          resourceType,
          desiredProperties: properties,
          previousProperties,
          allowedUnsupportedProperties: allowed,
        });
      const drops = findActionableSdkUnwired(resourceType, properties, allowed, previousProperties);
      return stays || drops.length > 0 ? 'cc-api' : 'sdk';
    };
    const pick = (type: string) => (type === 'AWS::CloudFormation::Stack' ? nested : leaf);
    return {
      getProvider: pick,
      getProviderFor: (input: Parameters<ProviderRegistry['getProviderFor']>[0]) => ({
        provider: pick(input.resourceType),
        provisionedBy: this.preferSdkRoute?.types.includes(input.resourceType)
          ? routed(input)
          : this.viaCloudControl.includes(input.resourceType)
            ? 'cc-api'
            : 'sdk',
      }),
      getAllowedUnsupportedProperties: () => this.preferSdkRoute?.keys ?? new Set<string>(),
      getRegisteredTypes: () => [],
      validateResourceTypes: () => undefined,
      validateResourceProperties: () => undefined,
      ccRouteUnavailableReason: () => undefined,
      setCustomResourceResponseBucket: () => undefined,
    };
  }

  /** As an earlier cdkd left the record of `key`, which read `parameter`. */
  sentTheText(
    stack: string,
    id: string,
    key: string,
    parameter: string,
    text: unknown,
    props?: Bag
  ): void {
    if (props !== undefined) this.live.set(id, props);
    const state = this.states.get(stack)!;
    const binding = noEchoMacBinding(state.stackInstanceId, stack, REGION);
    const mac = createHmac('sha256', 'key')
      .update(noEchoMacMessage(binding, parameter, text)!)
      .digest();
    (state.resources[id] as unknown as Bag)['noEchoValueMacs'] = {
      [key]: { [parameter]: formatNoEchoMac({ keyArn: KEY_ARN, mac }) },
    };
  }

  /** What `cdkd drift` says of each resource that is no nested stack. */
  async drift(): Promise<Array<{ id: string; kind: string; cause?: string | undefined }>> {
    const provider = {
      readCurrentState: async (_p: string, id: string) =>
        structuredClone(
          Object.fromEntries(
            Object.entries(this.live.get(id) ?? {}).filter(([k]) => !this.unreported.includes(k))
          )
        ),
    };
    const out: Array<{ id: string; kind: string; cause?: string | undefined }> = [];
    for (const [name, state] of this.states) {
      const own = structuredClone(state);
      for (const [id, { resourceType }] of Object.entries(own.resources)) {
        if (resourceType === 'AWS::CloudFormation::Stack') delete own.resources[id];
      }
      const report = await runDriftForStack(
        name,
        REGION,
        { getState: async () => ({ state: own, etag: 'e' }) } as never,
        {
          getProvider: () => provider,
          getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
          shouldSkipResource: () => false,
          ccRouteUnavailableReason: () => undefined,
        } as never,
        provider as never,
        async () => undefined,
        'repair',
        (() => ({ kind: 'none' })) as never,
        {} as never,
        (async () => ({ siblings: {}, unreadableWriterStacks: [] })) as never
      );
      for (const outcome of report.outcomes) {
        const cause = 'notComparedCause' in outcome ? outcome.notComparedCause : undefined;
        out.push({ id: outcome.logicalId, kind: outcome.kind, ...(cause && { cause }) });
      }
    }
    return out;
  }

  /** `refusals`: with what the deploy refuses before it changes anything, as `cdkd diff` shows it. */
  async diff(
    template: Bag,
    {
      refusals = false,
      parameters,
      stackTags,
      recursive = true,
    }: {
      refusals?: boolean;
      parameters?: Record<string, string>;
      stackTags?: Record<string, string>;
      recursive?: boolean;
    } = {}
  ) {
    logged.all.length = 0;
    logged.printed.length = 0;
    const reads = aws.secretReads;
    const root = await buildDiffTree({
      stackName: 'R',
      displayName: 'R',
      region: REGION,
      template: structuredClone(template) as never,
      nestedTemplates: this.filesOf(template),
      recursive,
      stateBackend: this.backend as never,
      diffCalculator: new DiffCalculator(),
      isNestedChild: false,
      ...(parameters && { parameters }),
      ...(stackTags && { stackTags }),
      ...(refusals && { preflight: { registry: new ProviderRegistry() } }),
    });
    const changed: string[] = [];
    const lines: string[] = [];
    const walk = (node: typeof root): void => {
      for (const [id, { changeType }] of node.changes) {
        if (changeType !== 'NO_CHANGE') changed.push(`${node.stackName}/${id}`);
      }
      renderChangeLines(node.changes, (line) => lines.push(line));
      node.children.forEach(walk);
    };
    walk(root);
    expect(aws.secretReads).toBe(reads);
    const json = JSON.stringify(diffTreeToJson(root));
    return {
      json, changed: changed.sort(), text: [...lines, ...logged.all].join('\n') };
  }

  expectHidden(...values: string[]): void {
    for (const shown of [JSON.stringify(this.written), JSON.stringify(logged.all)]) {
      for (const value of values) {
        expect(shown).not.toMatch(new RegExp(`(?<![A-Za-z0-9])${value}(?![A-Za-z0-9])`));
      }
    }
    expect(JSON.stringify(this.written)).not.toContain('{{resolve:');
  }
}

export const warnings = (): string[] => logged.warn.filter((l) => !/create-token ledger|DescribeType/.test(l));
