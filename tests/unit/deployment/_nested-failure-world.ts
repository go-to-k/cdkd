/**
 * A real deploy engine, nested stack provider, diff calculator and state backend over an in-memory
 * S3 and an in-memory SSM, for deploys that fail inside a nested stack. The importing test file
 * declares the mocks.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import { NestedStackProvider } from '../../../src/provisioning/providers/nested-stack-provider.js';
import { withNestedStackContext } from '../../../src/provisioning/nested-stack-context.js';
import { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { CloudFormationTemplate, ResourceProvider, UpdateContext } from '../../../src/types/resource.js';
import { JournalS3, type Proc } from '../state/_journal-s3.js';

export const PARENT = 'Parent';
export const REGION = 'us-east-1';
const NESTED = 'AWS::CloudFormation::Stack';

/**
 * A write of the value `bad` fails before it reaches AWS, or after, which the provider marks. A
 * create never does the latter. Or a delete fails.
 */
export type Fault = 'refused' | 'applied' | 'delete';
/** What a nested stack's value travels through. */
export type Through = 'parameter' | 'template';

export interface Shape {
  /** Nested levels between the parent and the parameters. */
  depth: 0 | 1 | 2;
  through: Through;
  /** The value of `/a`, updated before anything fails. */
  value: string;
  /** The value of `/x`, written after `/a`; undefined leaves `/x` out. */
  x?: string;
  /** The value of `/s`, a resource of the parent whose secret attribute the nested stack reads. */
  secret?: string;
}

let worlds = 0;

export class World {
  readonly aws = new Map<string, string>();
  /** What `/x` held before a test changed it by hand. */
  edited: string | undefined;
  /** Refuse the next write of this parameter. */
  refuse: string | undefined;
  /** Kill the process right after a write this accepts: an S3 key, or `aws:<parameter>`. */
  killAfter: ((write: string) => boolean) | undefined;
  private readonly proc: Proc = { id: 'p', dead: false, deletesFailed: 0 };
  private onKill: () => void = () => undefined;
  readonly s3 = new JournalS3((_proc, key) => this.maybeKill(key));
  readonly backend: S3StateBackend;
  readonly writes: string[] = [];
  readonly gets: string[] = [];
  fault: Fault | undefined;
  private runs = 0;
  private readonly dir = mkdtempSync(join(tmpdir(), 'cdkd-nested-failure-'));

  constructor() {
    const client = this.s3.clientFor(this.proc);
    const send = client.send.bind(client) as (command: unknown) => Promise<unknown>;
    client.send = ((command: { constructor: { name: string }; input: { Key?: string } }) => {
      if (command.constructor.name === 'GetObjectCommand') this.gets.push(String(command.input.Key));
      return send(command);
    }) as never;
    this.backend = new S3StateBackend(client, { bucket: `nested-failure-${++worlds}`, prefix: 'cdkd' });
  }

  /** Sees each write AWS or S3 accepted, before the command does. */
  onWrite: ((write: string) => void) | undefined;
  /** Refuse to delete these parameters. */
  readonly keep = new Set<string>();

  private maybeKill(write: string): void {
    this.onWrite?.(write);
    if (this.killAfter?.(write) !== true) return;
    this.killAfter = undefined;
    this.proc.dead = true;
    this.onKill();
  }

  /** Run a command that `killAfter` ends: nothing it awaits from S3 answers any more. */
  async killed(command: () => Promise<unknown>): Promise<void> {
    const dead = new Promise<'killed'>((resolve) => (this.onKill = () => resolve('killed')));
    const ended = command().then(
      () => 'ended',
      (error: unknown) => `failed: ${String(error)}`
    );
    const outcome = await Promise.race([dead, ended]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    this.proc.dead = false;
    if (outcome !== 'killed') throw new Error(`the command was not killed: ${outcome}`);
  }

  dispose(): void {
    rmSync(this.dir, { recursive: true, force: true });
  }

  journals(): string[] {
    return [...this.s3.objects.keys()]
      .filter((key) => key.endsWith('/rollback-journal.json'))
      .map((key) => key.split('/')[1]!)
      .sort();
  }

  readonly leaf = {
    create: vi.fn((_id: string, _type: string, props: Record<string, unknown>) => {
      if (this.proc.dead) return new Promise<never>(() => undefined);
      const name = String(props['Name']);
      this.write(name, String(props['Value']), 'refused');
      return Promise.resolve({ physicalId: name, ...secretOf(name, props) });
    }),
    update: vi.fn(
      (
        _id: string,
        physicalId: string,
        _type: string,
        props: Record<string, unknown>,
        _previous: Record<string, unknown>,
        context?: UpdateContext
      ) => {
        if (this.fault === 'applied') context?.markUnsettled?.('Value');
        this.write(physicalId, String(props['Value']), this.fault);
        return Promise.resolve({ physicalId, wasReplaced: false, ...secretOf(physicalId, props) });
      }
    ),
    delete: vi.fn((_id: string, physicalId: string) => {
      this.writes.push(`-${physicalId}`);
      if (this.fault === 'delete' || this.keep.has(physicalId)) return Promise.reject(new Error(`refused to delete ${physicalId}`));
      this.aws.delete(physicalId);
      return Promise.resolve(undefined);
    }),
    getAttribute: vi.fn(),
    readCurrentState: vi.fn((physicalId: string) => {
      const value = this.aws.get(physicalId);
      return Promise.resolve(
        value === undefined ? undefined : { Name: physicalId, Type: 'String', Value: value }
      );
    }),
  } as unknown as ResourceProvider;

  private write(name: string, value: string, fault: Fault | undefined): void {
    this.writes.push(`${name}=${value}`);
    if (this.refuse === name) {
      this.refuse = undefined;
      throw new Error(`refused ${name} once`);
    }
    const fails = value === 'bad' && this.fault !== undefined && this.fault !== 'delete';
    if (!fails || fault === 'applied') this.aws.set(name, value);
    if (fails) throw new Error(`refused ${name}`);
    this.maybeKill(`aws:${name}`);
  }

  private readonly nested = new NestedStackProvider() as unknown as ResourceProvider;
  private pick = (type: string): ResourceProvider => (type === NESTED ? this.nested : this.leaf);

  readonly registry = {
    getProvider: (type: string) => this.pick(type),
    getProviderFor: (input: { resourceType: string }) => ({
      provider: this.pick(input.resourceType),
      provisionedBy: 'sdk',
    }),
    getRegisteredTypes: () => [],
    validateResourceTypes: () => undefined,
    validateResourceProperties: () => undefined,
    ccRouteUnavailableReason: () => undefined,
    setCustomResourceResponseBucket: () => undefined,
  };

  readonly lockManager = {
    acquireLock: () => Promise.resolve(true),
    acquireLockWithRetry: () => Promise.resolve(true),
    releaseLock: () => Promise.resolve(undefined),
    getLockInfo: () => Promise.resolve(null),
  };

  readonly exportIndexStore = {
    updateForStack: () => Promise.resolve(undefined),
    prefetch: () => Promise.resolve(undefined),
    lookup: () => Promise.resolve(null),
    patchEntry: () => Promise.resolve(undefined),
    removeStack: async () => ({ ok: true, heldIn: [] }),
    loadCount: 1,
  };

  templates(shape: Shape): { parent: CloudFormationTemplate; nested: Record<string, string> } {
    const named = shape.through === 'parameter';
    const inner = {
      ...(named && { Parameters: { V: { Type: 'String' }, XV: { Type: 'String' } } }),
      ...(shape.secret !== undefined && { Parameters: { Secret: { Type: 'String', NoEcho: true } } }),
      Resources: {
        A: parameter('/a', named ? { Ref: 'V' } : shape.value),
        ...(shape.x !== undefined && {
          X: { ...parameter('/x', named ? { Ref: 'XV' } : shape.x), DependsOn: 'A' },
        }),
      },
    };
    const hashed = named ? { ...shape, value: '', x: String(shape.x !== undefined) } : shape;
    const values = { V: shape.value, XV: shape.x ?? 'none' };
    if (shape.depth === 0) {
      return { parent: { ...inner } as CloudFormationTemplate, nested: {} };
    }
    if (shape.depth === 1) {
      return {
        parent: { Resources: { Child: this.row('child', named ? values : undefined, hashed) } },
        nested: { Child: this.file('child', inner) },
      };
    }
    const middle = {
      ...(named && { Parameters: { V: { Type: 'String' }, XV: { Type: 'String' } } }),
      Resources: {
        Grand: {
          ...this.row('grand', named ? { V: { Ref: 'V' }, XV: { Ref: 'XV' } } : undefined, hashed),
          Metadata: { 'aws:asset:path': 'grand.json' },
        },
      },
    };
    this.file('grand', inner);
    return {
      parent: { Resources: { Child: this.row('child', named ? values : undefined, hashed) } },
      nested: { Child: this.file('child', middle) },
    };
  }

  /** The URL carries the template's hash, as CDK's does: it moves only with the template. */
  private row(name: string, parameters?: Record<string, unknown>, shape?: Shape) {
    const hash = shape ? JSON.stringify([shape.value, shape.x]).replace(/\W/g, '-') : 'same';
    return {
      Type: NESTED,
      Properties: {
        TemplateURL: `https://s3.amazonaws.com/a/${name}-${hash}.json`,
        ...(parameters && { Parameters: parameters }),
      },
    };
  }

  file(name: string, template: unknown): string {
    const path = join(this.dir, `${name}.json`);
    writeFileSync(path, JSON.stringify(template));
    return path;
  }

  /** What a deploy of the shape hands the engine. */
  app(shape: Shape): { parent: CloudFormationTemplate; nested: Record<string, string> } {
    const { parent, nested } = this.templates(shape);
    if (shape.secret !== undefined) {
      const child = parent.Resources['Child']!;
      parent.Resources = { S: parameter('/s', shape.secret), Child: child };
      child.Properties!['Parameters'] = { Secret: { 'Fn::GetAtt': ['S', 'Secret'] } };
    }
    return { parent, nested };
  }

  async deploy(shape: Shape, options: Record<string, unknown> = {}) {
    return this.deployApp(this.app(shape), options);
  }

  async deployApp(
    { parent, nested }: { parent: CloudFormationTemplate; nested: Record<string, string> },
    options: Record<string, unknown> = {}
  ) {
    const dagBuilder = new DagBuilder();
    const diffCalculator = new DiffCalculator();
    const all = {
      dryRun: false,
      concurrency: 1,
      eventRecorder: { runId: `run-${++this.runs}`, record: () => undefined },
      ...options,
    };
    const engine = new DeployEngine(
      this.backend,
      this.lockManager as never,
      dagBuilder,
      diffCalculator,
      this.registry as never,
      all as never,
      REGION,
      this.exportIndexStore as never
    );
    return withNestedStackContext(
      {
        stateBackend: this.backend,
        lockManager: this.lockManager as never,
        providerRegistry: this.registry as never,
        parentStackName: PARENT,
        parentRegion: REGION,
        accountId: '123456789012',
        awsClients: {} as never,
        stateBucket: 'b',
        exportIndexStore: this.exportIndexStore as never,
        nestedTemplates: nested,
        dagBuilder,
        diffCalculator,
        options: all as never,
      },
      () => engine.deploy(PARENT, parent)
    );
  }

  rollbackSetup() {
    return {
      stateBackend: this.backend,
      lockManager: this.lockManager,
      awsClients: {},
      region: REGION,
      bucket: 'b',
      prefix: 'cdkd',
      exportIndexStore: this.exportIndexStore,
      dispose: () => undefined,
    };
  }
}

function parameter(name: string, value: unknown) {
  return { Type: 'AWS::SSM::Parameter', Properties: { Name: name, Type: 'String', Value: value } };
}

function secretOf(name: string, props: Record<string, unknown>) {
  if (name === '/db') return { attributes: { 'Endpoint.Port': String(props['Port']) } };
  if (name === '/m') return { attributes: { 'Endpoint.Port': '5432' } };
  if (name !== '/s') return { attributes: {} };
  return { attributes: { Secret: `hidden-${String(props['Value'])}` }, noEchoAttributeNames: ['Secret'] };
}
