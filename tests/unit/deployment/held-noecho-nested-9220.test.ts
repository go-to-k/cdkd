/**
 * A `{{resolve:...}}` reference a NoEcho parameter holds, handed to nested stacks through the real
 * provider, and what `cdkd diff` says about the same records.
 */
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const logged = vi.hoisted(() => ({ warn: [] as string[], all: [] as string[] }));
vi.mock('../../../src/utils/logger.js', () => {
  const line = (sink?: string[]) =>
    vi.fn((...a: unknown[]) => {
      logged.all.push(a.map(String).join(' '));
      sink?.push(a.map(String).join(' '));
    });
  const fns: Record<string, unknown> = {
    setLevel: vi.fn(),
    debug: line(),
    info: line(),
    warn: line(logged.warn),
    error: line(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});
const aws = vi.hoisted(() => ({
  calls: 0,
  secretReads: 0,
  secret: { long: 'plain-secret-value', short: 'q7' },
  missing: false,
  /** Every value the secret has had; the index makes its VersionId. */
  versions: [] as string[],
  sm: async (command?: { input?: { VersionId?: string } }): Promise<unknown> => {
    aws.calls++;
    aws.secretReads++;
    if (aws.missing) {
      throw Object.assign(new Error("can't find the specified secret"), {
        name: 'ResourceNotFoundException',
      });
    }
    const now = JSON.stringify(aws.secret);
    if (!aws.versions.includes(now)) aws.versions.push(now);
    const idOf = (index: number): string => `${index + 1}`.repeat(8) + '-2222-3333-4444-555555555555';
    const pin = command?.input?.VersionId;
    const at =
      pin === undefined
        ? aws.versions.indexOf(now)
        : aws.versions.findIndex((_, index) => idOf(index) === pin);
    return { SecretString: aws.versions[at], VersionId: idOf(at) };
  },
  ssm: async (command: { input?: { Name?: string } }): Promise<unknown> => {
    aws.calls++;
    const secure = command.input?.Name?.startsWith('/app/secure');
    return {
      Parameter: secure
        ? { Value: 'plain-secure-value', Type: 'SecureString', Version: 1 }
        : { Value: 'public-text', Type: 'String', Version: 1 },
    };
  },
}));
const config = { region: () => Promise.resolve('us-east-1') };
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
    secretsManager: { send: aws.sm, config },
    ssm: { send: aws.ssm, config },
  }),
}));
vi.mock('@aws-sdk/client-cloudformation', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  CloudFormationClient: vi.fn(() => ({
    send: () => Promise.reject(new Error('DescribeType unavailable in this test')),
  })),
}));
vi.mock('@aws-sdk/client-secrets-manager', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  SecretsManagerClient: class {
    config = config;
    send = aws.sm;
    destroy(): void {}
  },
}));
vi.mock('@aws-sdk/client-ssm', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  SSMClient: class {
    config = config;
    send = aws.ssm;
    destroy(): void {}
  },
}));
vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

const kms = vi.hoisted(() => ({ usable: true, calls: 0 }));
const KEY_ARN = 'arn:aws:kms:us-east-1:123456789012:key/11111111-2222-3333-4444-555555555555';
vi.mock('@aws-sdk/client-kms', async (importOriginal) => {
  const { createHmac: hmac } = await import('node:crypto');
  return {
    ...(await importOriginal<object>()),
    KMSClient: class {
      async send(command: { input: { Message: Uint8Array } }): Promise<unknown> {
        kms.calls++;
        if (!kms.usable) throw Object.assign(new Error('no'), { name: 'AccessDeniedException' });
        return {
          KeyId: KEY_ARN,
          Mac: new Uint8Array(hmac('sha256', 'key').update(command.input.Message).digest()),
        };
      }
      destroy(): void {}
    },
  };
});
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { buildDiffTree } from '../../../src/cli/commands/diff-recursive.js';
import { diffTreeToJson } from '../../../src/cli/commands/diff-recursive/json.js';
import { renderChangeLines } from '../../../src/cli/commands/diff-recursive/render.js';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import {
  formatNoEchoMac,
  noEchoMacBinding,
  noEchoMacMessage,
} from '../../../src/deployment/noecho-value-macs.js';
import { clearRecordedSecretExpressions } from '../../../src/deployment/secret-redaction.js';
import { withNestedStackContext } from '../../../src/provisioning/nested-stack-context.js';
import { NestedStackProvider } from '../../../src/provisioning/providers/nested-stack-provider.js';
import type { StackState } from '../../../src/types/state.js';
import { PUBLIC, SECRET, SECURE, SHORT, type Bag } from './_held-reference-harness.js';

const REGION = 'us-east-1';
const dir = mkdtempSync(join(tmpdir(), 'cdkd-held-noecho-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** AWS and the state bucket, over several deploys of the stack `R`. */
class World {
  readonly states = new Map<string, StackState>();
  readonly live = new Map<string, Bag>();
  readonly written: unknown[] = [];
  sent: Array<{ op: string; id: string; props: Bag }> = [];
  /** Resources whose next create or update fails. */
  readonly failing = new Set<string>();
  private files = 0;
  constructor(readonly unreported: readonly string[] = []) {}

  nested(template: Bag, Parameters: Bag = {}): Bag {
    const file = `t${this.files++}-${Math.random().toString(36).slice(2)}.json`;
    writeFileSync(join(dir, file), JSON.stringify(template));
    return {
      Type: 'AWS::CloudFormation::Stack',
      Properties: { TemplateURL: 'https://example.com/t.json', Parameters },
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

  private readonly backend = {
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
    loadRollbackJournal: async () => null,
    loadCreateTokenLedger: async () => null,
    purgeRollbackJournalVersions: async () => undefined,
    rollbackJournalReadAbsent: () => false,
    warmConnections: async () => undefined,
    saveRollbackJournal: async () => undefined,
    appendRollbackJournalSegment: async (...args: unknown[]) => {
      this.written.push(structuredClone(args.filter((a) => typeof a !== 'function')));
    },
    deleteRollbackJournal: async () => undefined,
  };

  async deploy(template: Bag, options: Bag = {}): Promise<unknown> {
    this.sent = [];
    this.written.length = 0;
    logged.all.length = 0;
    logged.warn.length = 0;
    clearRecordedSecretExpressions();
    const note = (op: string, id: string, props: Bag): void => {
      if (this.failing.delete(id)) throw Object.assign(new Error('refused'), { name: 'ValidationException' });
      this.sent.push({ op, id, props: structuredClone(props) });
      this.live.set(id, structuredClone(props));
    };
    const leaf = {
      create: async (id: string, _t: string, props: Bag) => {
        note('create', id, props);
        return {
          physicalId: `${id}-1`,
          attributes: id === 'Role' ? { Arn: `arn:aws:iam::123456789012:role/${id}-1` } : {},
        };
      },
      update: async (id: string, physicalId: string, _t: string, props: Bag) => {
        note('update', id, props);
        return { physicalId, wasReplaced: false, attributes: {} };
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
    const pick = (type: string) => (type === 'AWS::CloudFormation::Stack' ? nested : leaf);
    const providerRegistry = {
      getProvider: pick,
      getProviderFor: ({ resourceType }: { resourceType: string }) => ({
        provider: pick(resourceType),
        provisionedBy: 'sdk',
      }),
      getRegisteredTypes: () => [],
      validateResourceTypes: () => undefined,
      validateResourceProperties: () => undefined,
      ccRouteUnavailableReason: () => undefined,
    };
    const lockManager = { acquireLockWithRetry: async () => true, releaseLock: async () => undefined };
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

  async diff(template: Bag) {
    logged.all.length = 0;
    const reads = aws.secretReads;
    const root = await buildDiffTree({
      stackName: 'R',
      displayName: 'R',
      region: REGION,
      template: structuredClone(template) as never,
      nestedTemplates: this.filesOf(template),
      recursive: true,
      stateBackend: this.backend as never,
      diffCalculator: new DiffCalculator(),
      isNestedChild: false,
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

const warnings = (): string[] => logged.warn.filter((l) => !/create-token ledger|DescribeType/.test(l));

const FUNCTION = 'AWS::Lambda::Function';
const reader = (name: string): Bag => ({
  Conditions: { IsValue: { 'Fn::Equals': [{ Ref: name }, 'plain-secret-value'] } },
  Resources: {
    F: {
      Type: FUNCTION,
      Properties: { Environment: { Variables: { X: { Ref: name } } } },
    },
    // `cdkd diff` reads no secret, so it can preview only the text side of this condition.
    G: {
      Type: FUNCTION,
      Properties: { Role: { 'Fn::If': ['IsValue', 'value', 'other'] } },
    },
  },
});

/** Where the resource that reads the value stands, and what hands the value to it. */
const LEVELS: Record<string, (world: World, token: string) => { template: Bag; stack: string }> = {
  'a child given Ref': (world, token) => ({
    stack: 'R~C',
    template: {
      Parameters: { P: { Type: 'String', NoEcho: true, Default: token } },
      Resources: {
        C: world.nested({ Parameters: { Q: { Type: 'String' } }, ...reader('Q') }, { Q: { Ref: 'P' } }),
      },
    },
  }),
  'a child whose own parameter is NoEcho': (world, token) => ({
    stack: 'R~C',
    template: {
      Parameters: { P: { Type: 'String', NoEcho: true, Default: token } },
      Resources: {
        C: world.nested(
          { Parameters: { Q: { Type: 'String', NoEcho: true } }, ...reader('Q') },
          { Q: { Ref: 'P' } }
        ),
      },
    },
  }),
  'a grandchild': (world, token) => ({
    stack: 'R~C~D',
    template: {
      Parameters: { P: { Type: 'String', NoEcho: true, Default: token } },
      Resources: {
        C: world.nested(
          {
            Parameters: { M: { Type: 'String' } },
            Resources: {
              D: world.nested(
                { Parameters: { Q: { Type: 'String' } }, ...reader('Q') },
                { Q: { Ref: 'M' } }
              ),
            },
          },
          { M: { Ref: 'P' } }
        ),
      },
    },
  }),
};

beforeEach(() => {
  aws.calls = 0;
  aws.secret = { long: 'plain-secret-value', short: 'q7' };
  aws.missing = false;
  kms.usable = true;
  kms.calls = 0;
});

const cells = Object.keys(LEVELS).flatMap((level) =>
  [true, false].map((reported) => ({ level, reported }))
);

describe.each(cells)('$level (reported $reported)', ({ level, reported }) => {
  const world = (): World => new World(reported ? [] : ['Environment']);
  const variable = (w: World): unknown =>
    ((w.live.get('F')?.['Environment'] as Bag | undefined)?.['Variables'] as Bag | undefined)?.['X'];

  it('is sent the value once, compares the value, and shows it nowhere', async () => {
    const w = world();
    const { template } = LEVELS[level]!(w, SECRET);
    expect(await w.deploy(template)).toBeUndefined();
    expect(variable(w)).toBe('plain-secret-value');
    expect(w.live.get('G')?.['Role']).toBe('value');
    w.expectHidden('plain-secret-value');
    expect(await w.deploy(template)).toBeUndefined();
    expect(w.sent).toEqual([]);
    expect(warnings()).toEqual([]);
    expect((await w.diff(template)).changed.filter((id) => !id.endsWith('/G'))).toEqual([]);
  });

  it('shows a short value nowhere', async () => {
    const w = world();
    expect(await w.deploy(LEVELS[level]!(w, SHORT).template)).toBeUndefined();
    expect(variable(w)).toBe('q7');
    w.expectHidden('q7');
  });

  it('is not sent a rotated secret, and is sent another reference', async () => {
    const w = world();
    const first = LEVELS[level]!(w, SHORT);
    await w.deploy(first.template);
    aws.secret = { long: 'plain-secret-value', short: 'z9' };
    expect(await w.deploy(first.template)).toBeUndefined();
    expect(w.sent).toEqual([]);
    expect(await w.deploy(LEVELS[level]!(w, SECURE).template)).toBeUndefined();
    expect(w.sent.filter(({ id }) => id === 'F')).toHaveLength(1);
    expect(variable(w)).toBe('plain-secure-value');
    w.expectHidden('plain-secure-value', 'z9', 'q7');
  });

  it('is sent the value where an earlier cdkd sent the text, once', async () => {
    const w = world();
    const { template, stack } = LEVELS[level]!(w, SECRET);
    await w.deploy(template);
    const text = { Environment: { Variables: { X: SECRET } } };
    w.sentTheText(stack, 'F', 'Environment', 'Q', SECRET, text);
    if (stack === 'R~C~D') w.sentTheText('R~C', 'D', 'Parameters', 'M', SECRET);
    w.sentTheText('R', 'C', 'Parameters', 'P', SECRET);
    const preview = await w.diff(template);
    expect(preview.changed).toContain('R/C');
    expect(preview.changed).toContain(`${stack}/F`);
    expect(preview.text).toMatch(/F\.Environment hold the text of a/);
    expect(preview.text).not.toContain('plain-secret-value');
    expect(preview.text).not.toContain(SECRET);
    expect(await w.deploy(template)).toBeUndefined();
    expect(variable(w)).toBe('plain-secret-value');
    w.expectHidden('plain-secret-value');
    expect(await w.deploy(template)).toBeUndefined();
    expect(w.sent).toEqual([]);
  });
});

describe.each([true, false])("a child's own default (reported %s)", (reported) => {
  const own = (w: World, token: string): Bag => ({
    Resources: {
      C: w.nested({
        Parameters: { Q: { Type: 'String', NoEcho: true, Default: token } },
        Resources: {
          F: { Type: FUNCTION, Properties: { Environment: { Variables: { X: { Ref: 'Q' } } } } },
        },
      }),
    },
  });

  it.each([true, false])('holding the text is corrected once (MAC %s)', async (mac) => {
    const w = new World(reported ? [] : ['Environment']);
    const template = own(w, SECRET);
    await w.deploy(template);
    expect((await w.diff(template)).changed).toEqual([]);
    await w.deploy(template);
    expect(w.sent).toEqual([]);

    w.sentTheText('R~C', 'F', 'Environment', 'Q', SECRET, {
      Environment: { Variables: { X: SECRET } },
    });
    if (!mac) delete w.states.get('R~C')!.resources['F']!.noEchoValueMacs;
    expect((await w.diff(template)).changed).toContain('R/C');
    expect(await w.deploy(template)).toBeUndefined();
    expect(w.live.get('F')).toEqual({ Environment: { Variables: { X: 'plain-secret-value' } } });
    w.expectHidden('plain-secret-value');
    const runs = w.states.get('R~C')!.lastModified;
    await w.deploy(template);
    expect(w.sent).toEqual([]);
    expect(w.states.get('R~C')!.lastModified).toBe(runs);
    expect((await w.diff(template)).changed).toEqual([]);
  });

  it('that AWS already holds the value of is looked at once', async () => {
    const w = new World(reported ? [] : ['Environment']);
    const template = own(w, SECRET);
    await w.deploy(template);
    delete w.states.get('R~C')!.resources['F']!.noEchoValueMacs;
    await w.deploy(template);
    expect((await w.diff(template)).changed).toEqual([]);
  });
});

describe('cdkd diff of the stack itself', () => {
  const template = (token: string): Bag => ({
    Parameters: { P: { Type: 'String', NoEcho: true, Default: token } },
    Resources: {
      F: { Type: FUNCTION, Properties: { Environment: { Variables: { X: { Ref: 'P' } } } } },
    },
  });

  it('says the text is replaced, reads no secret and prints no reference of the parameter', async () => {
    const w = new World();
    await w.deploy(template(SECRET));
    expect((await w.diff(template(SECRET))).changed).toEqual([]);
    w.sentTheText('R', 'F', 'Environment', 'P', SECRET);
    const text = await w.diff(template(SECRET));
    expect(text.changed).toEqual(['R/F']);
    expect(text.text).toContain('an earlier cdkd sent the text');
    expect(text.text).not.toContain(SECRET);
  });

  it('shows another reference as a change', async () => {
    const w = new World();
    await w.deploy(template(SECRET));
    const { changed, text } = await w.diff(template(SHORT));
    expect(changed).toEqual(['R/F']);
    expect(text).toContain('whose value changed since the last deploy');
  });
});

describe.each([true, false])('a failed deploy (reported %s)', (reported) => {
  const template = (value: string, other: string): Bag => ({
    Parameters: { P: { Type: 'String', NoEcho: true, Default: value } },
    Resources: {
      F: { Type: FUNCTION, Properties: { Environment: { Variables: { X: { Ref: 'P' } } } } },
      G: { Type: FUNCTION, Properties: { Role: other }, DependsOn: ['F'] },
    },
  });
  const variable = (w: World): unknown =>
    ((w.live.get('F')?.['Environment'] as Bag | undefined)?.['Variables'] as Bag | undefined)?.['X'];

  it.each([
    ['a reference', SECURE, 'plain-secure-value'],
    ['a literal', 'literal-secret-value', 'literal-secret-value'],
  ])('that changed the reference to %s leaves no wrong value unnoticed', async (_label, other, value) => {
    const w = new World(reported ? [] : ['Environment']);
    expect(await w.deploy(template(SECRET, 'a'))).toBeUndefined();
    w.failing.add('G');
    expect(await w.deploy(template(other, 'b'))).toBeDefined();
    w.expectHidden('plain-secret-value', value);
    expect(await w.deploy(template(SECRET, 'a'))).toBeUndefined();
    expect(variable(w)).toBe('plain-secret-value');
    expect(await w.deploy(template(SECRET, 'a'))).toBeUndefined();
    expect(w.sent).toEqual([]);
  });

  it.each([true, false])('is finished by the next one (no rollback %s)', async (noRollback) => {
    const w = new World(reported ? [] : ['Environment']);
    await w.deploy(template(SECRET, 'a'));
    w.failing.add('G');
    expect(await w.deploy(template(SECURE, 'b'), { noRollback })).toBeDefined();
    expect(await w.deploy(template(SECURE, 'b'))).toBeUndefined();
    expect(variable(w)).toBe('plain-secure-value');
    expect(await w.deploy(template(SECURE, 'b'))).toBeUndefined();
    expect(w.sent).toEqual([]);
  });
});

describe('a custom resource in a child', () => {
  const template = (w: World, token: string, noEcho: boolean): Bag => ({
    Parameters: { P: { Type: 'String', NoEcho: true, Default: token } },
    Resources: {
      C: w.nested(
        {
          Parameters: { Q: { Type: 'String', ...(noEcho && { NoEcho: true }) } },
          Resources: {
            F: {
              Type: 'Custom::Thing',
              Properties: {
                ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:f',
                Secret: { Ref: 'Q' },
              },
            },
          },
        },
        { Q: { Ref: 'P' } }
      ),
    },
  });
  const cell = [true, false].flatMap((noEcho) => [SECRET, SECURE].map((token) => ({ noEcho, token })));

  it.each(cell)('is given no secret its parent read ($token, NoEcho $noEcho)', async ({ noEcho, token }) => {
    const w = new World();
    expect(await w.deploy(template(w, token, noEcho))).toBeDefined();
    expect(w.sent).toEqual([]);
    w.expectHidden('plain-secret-value', 'plain-secure-value');
  });

  it.each([true, false])('is given the value of a plain parameter (NoEcho %s)', async (noEcho) => {
    const w = new World();
    expect(await w.deploy(template(w, PUBLIC, noEcho))).toBeUndefined();
    expect(w.live.get('F')?.['Secret']).toBe('public-text');
    expect(await w.deploy(template(w, PUBLIC, noEcho))).toBeUndefined();
    expect(w.sent).toEqual([]);
  });
});

describe('cdkd diff hides the text of a NoEcho parameter', () => {
  const NODES: Record<string, unknown> = {
    Ref: { Ref: 'P' },
    Sub: { 'Fn::Sub': 'a-${P}' },
    Join: { 'Fn::Join': ['-', ['a', { Ref: 'P' }]] },
    'Select of a Split': { 'Fn::Select': [0, { 'Fn::Split': ['|', { Ref: 'P' }] }] },
  };
  const template = (token: string, resources: Bag, Outputs?: Bag): Bag => ({
    Parameters: { P: { Type: 'String', NoEcho: true, Default: token } },
    Resources: {
      F: { Type: FUNCTION, Properties: { Description: 'd', ...resources } },
    },
    ...(Outputs && { Outputs }),
  });
  const cell = Object.keys(NODES).flatMap((shape) =>
    [SECRET, SHORT, SECURE, PUBLIC].map((token) => ({ shape, token }))
  );

  it.each(cell)('$shape of $token: added, in an output, and moved', async ({ shape, token }) => {
    const node = NODES[shape];
    const w = new World();
    await w.deploy(template(token, {}));
    const withValue = template(
      token,
      { Environment: { Variables: { X: node } } },
      { O: { Value: node, Export: { Name: 'exported' } } }
    );
    const added = await w.diff(withValue);
    expect(added.changed).toEqual(['R/F']);
    expect(added.text + added.json).not.toContain('{{resolve:');
    await w.deploy(withValue);
    const unchanged = await w.diff(withValue);
    expect(unchanged.changed).toEqual([]);
    expect(unchanged.json).not.toMatch(/"outputChanges":\[\{/);
    const moved = await w.diff(template(token, { Environment: { Variables: { Y: node } } }));
    expect(moved.text + moved.json).not.toContain('{{resolve:');
  });

  it('in a new nested stack', async () => {
    const w = new World();
    await w.deploy(template(SECRET, {}));
    const next = template(SECRET, {});
    (next['Resources'] as Bag)['C'] = w.nested(
      { Parameters: { Q: { Type: 'String' } }, ...reader('Q') },
      { Q: { Ref: 'P' } }
    );
    const { text, json } = await w.diff(next);
    expect(text + json).not.toContain('{{resolve:');
  });
});

describe('a condition of a nested stack', () => {
  const template = (w: World, token: string, noEcho: boolean): Bag => ({
    Parameters: { P: { Type: 'String', NoEcho: true, Default: token } },
    Resources: {
      C: w.nested(
        {
          Parameters: { Q: { Type: 'String', ...(noEcho && { NoEcho: true }) } },
          Conditions: {
            IsText: { 'Fn::Not': [{ 'Fn::Equals': [{ Ref: 'Q' }, 'plain-secret-value'] }] },
          },
          Resources: {
            Always: { Type: FUNCTION, Properties: { Description: { Ref: 'Q' } } },
            Gated: { Type: FUNCTION, Condition: 'IsText', Properties: { Description: 'd' } },
          },
        },
        { Q: { Ref: 'P' } }
      ),
    },
  });

  it.each([true, false])('is named with what it gates until a deploy compared the value (NoEcho %s)', async (noEcho) => {
    const w = new World();
    const t = template(w, SECRET, noEcho);
    await w.deploy(t);
    // As an earlier cdkd left it: it compared the text, and created the resource.
    const child = w.states.get('R~C')!;
    child.resources['Gated'] = {
      physicalId: 'Gated-1',
      resourceType: FUNCTION,
      properties: { Description: 'd' },
      attributes: {},
    } as never;
    const before = await w.diff(t);
    expect(before.text).toMatch(/Gated depend on a condition over a parameter that receives a secret or a hidden/);
    w.sentTheText('R', 'C', 'Parameters', 'P', SECRET);
    expect(await w.deploy(t)).toBeUndefined();
    expect(w.states.get('R~C')!.resources['Gated']).toBeUndefined();
  });
});

describe.each([true, false])('a child given one value twice (reported %s)', (reported) => {
  const both = (w: World, hidden: string, open: string, noEcho: boolean): Bag => ({
    Parameters: {
      P: { Type: 'String', NoEcho: true, Default: hidden },
      O: { Type: 'String', Default: open },
    },
    Resources: {
      Src: { Type: FUNCTION, Properties: { Description: 'd' } },
      C: w.nested(
        {
          Parameters: {
            Q: { Type: 'String', ...(noEcho && { NoEcho: true }) },
            N: { Type: 'String' },
            Src: { Type: 'String' },
          },
          Resources: {
            F: {
              Type: FUNCTION,
              Properties: { Role: { Ref: 'Src' }, Environment: { Variables: { X: { Ref: 'Q' } } } },
            },
            G: {
              Type: FUNCTION,
              Properties: { Role: { Ref: 'Src' }, Environment: { Variables: { X: { Ref: 'N' } } } },
            },
          },
        },
        { Q: { Ref: 'P' }, N: { Ref: 'O' }, Src: { Ref: 'Src' } }
      ),
    },
  });

  it.each([
    ['one secret, hidden and not', SECRET, SECRET, true, 0, []],
    ['one secret, hidden and not, a child parameter without NoEcho', SECRET, SECRET, false, 0, []],
    // The ordinary parameter of a child, whose public value the diff does not read.
    ['one plain parameter', PUBLIC, PUBLIC, false, 0, ['R/C', 'R~C/G']],
    // The record names the reference whose value it equals, so its MACs do not settle it.
    [
      'a literal that equals the secret',
      'plain-secret-value',
      SECRET,
      false,
      reported ? 0 : 1,
      ['R/C', 'R~C/F'],
    ],
    ['two secrets', SECURE, SECRET, false, 0, []],
  ])('is sent each once: %s', async (_label, hidden, open, noEcho, again, shown) => {
    const w = new World(reported ? [] : ['Environment']);
    const template = both(w, hidden, open, noEcho);
    expect(await w.deploy(template)).toBeUndefined();
    expect(await w.deploy(template)).toBeUndefined();
    expect(w.sent).toHaveLength(again);
    expect((await w.diff(template)).changed).toEqual(shown);
  });
});

describe.each([true, false])('two NoEcho parameters in one property (reported %s)', (reported) => {
  const template = (nested: boolean, w: World, node: Bag, q: string): Bag => {
    const F = { Type: FUNCTION, Properties: { Environment: { Variables: node } } };
    const Parameters = {
      P: { Type: 'String', NoEcho: true, Default: SECRET },
      Q: { Type: 'String', NoEcho: true, Default: q },
    };
    return nested
      ? {
          Parameters,
          Resources: {
            C: w.nested(
              { Parameters: { P: Parameters.P, Q: Parameters.Q }, Resources: { F } },
              { P: { Ref: 'P' }, Q: { Ref: 'Q' } }
            ),
          },
        }
      : { Parameters, Resources: { F } };
  };
  const nodes: Array<[string, Bag, Bag]> = [
    [
      'joined beside it',
      { A: { 'Fn::Join': ['', ['a-', { Ref: 'P' }]] }, B: { Ref: 'Q' } },
      { A: 'a-plain-secret-value', B: 'second-value' },
    ],
    [
      'joined to it',
      { A: { 'Fn::Join': ['-', [{ Ref: 'P' }, { Ref: 'Q' }]] } },
      { A: 'plain-secret-value-second-value' },
    ],
    [
      'read beside it',
      { A: { Ref: 'P' }, B: { Ref: 'Q' } },
      { A: 'plain-secret-value', B: 'second-value' },
    ],
  ];

  it.each(nodes.flatMap(([label, node, value]) => [false, true].map((nested) => [label, nested, node, value] as const)))(
    'the other one, %s, is sent when it changes in the upgrade (nested %s)',
    async (_label, nested, node, value) => {
      const w = new World(reported ? [] : ['Environment']);
      expect(await w.deploy(template(nested, w, node, 'first-value'))).toBeUndefined();
      // Only the MAC of P tells that its text was sent; the one of Q is of the value AWS holds.
      const stack = nested ? 'R~C' : 'R';
      const record = w.states.get(stack)!.resources['F'] as unknown as {
        noEchoValueMacs: { Environment: Bag };
      };
      const q = record.noEchoValueMacs.Environment['Q'];
      w.sentTheText(stack, 'F', 'Environment', 'P', SECRET);
      record.noEchoValueMacs.Environment['Q'] = q;

      const changed = template(nested, w, node, 'second-value');
      // The diff of a child names only what holds a text; the row above it names the change.
      expect((await w.diff(changed)).changed).toContain(nested ? 'R/C' : 'R/F');
      expect(await w.deploy(changed)).toBeUndefined();
      expect(w.live.get('F')).toEqual({ Environment: { Variables: value } });
      expect(await w.deploy(changed)).toBeUndefined();
      expect(w.sent).toEqual([]);
      expect((await w.diff(changed)).changed).toEqual([]);
    }
  );
});

describe.each([1, 2])("a child's own default without a usable KMS key (depth %s)", (depth) => {
  const own = (w: World): Bag => {
    let child: Bag = {
      Parameters: {
        Given: { Type: 'String' },
        Q: { Type: 'String', NoEcho: true, Default: SECRET },
        Open: { Type: 'String', Default: SECRET },
      },
      Resources: {
        F: {
          Type: FUNCTION,
          Properties: { Role: { Ref: 'Given' }, Environment: { Variables: { X: { Ref: 'Q' } } } },
        },
        // Reads its own text beside what only the parent knows.
        G: {
          Type: FUNCTION,
          Properties: { Environment: { Variables: { X: { Ref: 'Open' }, Y: { Ref: 'Given' } } } },
        },
      },
    };
    for (let i = 1; i < depth; i++) {
      child = {
        Parameters: { Given: { Type: 'String' } },
        Resources: { C: w.nested(child, { Given: { Ref: 'Given' } }) },
      };
    }
    return { Resources: { C: w.nested(child, { Given: 'r' }) } };
  };

  it.each([true, false])('is corrected as it is at the top level (reported %s)', async (reported) => {
    const w = new World(reported ? [] : ['Environment']);
    const template = own(w);
    expect(await w.deploy(template)).toBeUndefined();
    w.sentTheText(depth === 1 ? 'R~C' : 'R~C~C', 'F', 'Environment', 'Q', SECRET, {
      Role: 'r',
      Environment: { Variables: { X: SECRET } },
    });
    kms.usable = false;
    expect(await w.deploy(template)).toBeUndefined();
    expect(w.live.get('F')).toEqual({
      Role: 'r',
      Environment: { Variables: { X: 'plain-secret-value' } },
    });
    expect(logged.all.filter((l) => l.includes('not found (not a resource'))).toEqual([]);
    expect(await w.deploy(template)).toBeUndefined();
    expect(w.sent).toHaveLength(reported ? 0 : 1);
    expect(logged.warn.filter((l) => l.includes('kms:GenerateMac'))).toHaveLength(reported ? 0 : 1);
  });
});

describe.each([true, false])('a reference that cannot be read, in a nested stack (NoEcho %s)', (noEcho) => {
  const P = { Type: 'String', ...(noEcho && { NoEcho: true }), Default: SECRET };
  const readBy = (node: unknown) => ({
    F: { Type: FUNCTION, Properties: { Description: node } },
  });
  const forms: Array<[string, unknown]> = [
    ['Ref', { Ref: 'P' }],
    ['Sub', { 'Fn::Sub': 'x-${P}' }],
    ['Sub map', { 'Fn::Sub': ['x-${A}', { A: { Ref: 'P' } }] }],
    ['Join', { 'Fn::Join': ['-', ['x', { Ref: 'P' }]] }],
  ];

  it.each(forms)("stops the child that reads its own default with %s", async (_label, node) => {
    const w = new World();
    aws.missing = true;
    const template = {
      Resources: { C: w.nested({ Parameters: { P }, Resources: readBy(node) }) },
    };
    expect(await w.deploy(template)).toBeDefined();
    expect(w.live.has('F')).toBe(false);
    expect(JSON.stringify(w.written)).not.toContain('${P}');
  });

  it.each(forms)('stops the parent that passes it on with %s', async (_label, node) => {
    const w = new World();
    aws.missing = true;
    const child = { Parameters: { Q: { Type: 'String' } }, Resources: readBy({ Ref: 'Q' }) };
    const template = { Parameters: { P }, Resources: { C: w.nested(child, { Q: node }) } };
    expect(await w.deploy(template)).toBeDefined();
    expect(w.live.has('F')).toBe(false);
    expect(JSON.stringify(w.written)).not.toContain('${P}');
  });
});

describe('a rotation alone, beside a NoEcho value', () => {
  const OTHER = '{{resolve:secretsmanager:app:SecretString:short::}}';
  const env = (name: string) => ({
    Type: FUNCTION,
    Properties: { Role: { Ref: 'Src' }, Environment: { Variables: { X: { Ref: name } } } },
  });
  const child = {
    Parameters: { Q: { Type: 'String' }, N: { Type: 'String' }, Src: { Type: 'String' } },
    Resources: { F: env('N'), H: env('Q') },
  };
  const OTHERS: Record<string, (text: string) => unknown> = {
    inline: (text) => text,
    parameter: () => ({ Ref: 'O' }),
    mapping: () => ({ 'Fn::FindInMap': ['M', 'a', 'b'] }),
    condition: () => ({ 'Fn::If': ['Yes', { Ref: 'O' }, 'no'] }),
  };
  const SOURCES: Record<string, unknown> = {
    id: { Ref: 'Role' },
    attribute: { 'Fn::GetAtt': ['Role', 'Arn'] },
    literal: 'x',
  };
  const templateOf = (w: World, other: string, source: string, text = SECRET): Bag => ({
    Parameters: {
      P: { Type: 'String', NoEcho: true, Default: 'hidden-literal-x' },
      O: { Type: 'String', Default: text },
    },
    Mappings: { M: { a: { b: text } } },
    Conditions: { Yes: { 'Fn::Equals': ['a', 'a'] } },
    Resources: {
      Role: { Type: 'AWS::IAM::Role', Properties: { RoleName: 'r1' } },
      C: w.nested(child, { Q: { Ref: 'P' }, N: OTHERS[other]!(text), Src: SOURCES[source] }),
      Own: {
        Type: FUNCTION,
        Properties: {
          Role: SOURCES[source],
          Environment: { Variables: { A: { Ref: 'P' }, B: OTHERS[other]!(text) } },
        },
      },
    },
  });
  const sentIds = (w: World): string[] => w.sent.map((call) => call.id).sort();
  const rotate = (): void => {
    aws.secret = { ...aws.secret, long: 'rotated-secret-value' };
  };
  const rows = Object.keys(OTHERS).flatMap((other) =>
    Object.keys(SOURCES).flatMap((source) =>
      [true, false].map((reported) => [other, source, reported] as const)
    )
  );

  it.each(rows)('%s, source %s, reported %s: nothing is sent', async (other, source, reported) => {
    const w = new World(reported ? [] : ['Environment']);
    const template = templateOf(w, other, source);
    expect(await w.deploy(template)).toBeUndefined();
    await w.deploy(template);
    expect(sentIds(w)).toEqual([]);
    expect(logged.all.join('\n')).not.toMatch(/Updating nested stack/);
    rotate();
    expect(await w.deploy(template)).toBeUndefined();
    expect(sentIds(w)).toEqual([]);
  });

  it.each(rows)(
    '%s, source %s, reported %s: another text is sent',
    async (other, source, reported) => {
      const w = new World(reported ? [] : ['Environment']);
      await w.deploy(templateOf(w, other, source));
      expect(await w.deploy(templateOf(w, other, source, OTHER))).toBeUndefined();
      expect(sentIds(w)).toEqual(['F', 'Own']);
      expect(JSON.stringify(w.sent)).not.toContain('plain-secret-value');
    }
  );

  it.each(['Fn::Sub', 'Fn::Join'])('another text joined to it by %s is sent', async (join) => {
    const node =
      join === 'Fn::Sub' ? { [join]: '${P}-${O}' } : { [join]: ['-', [{ Ref: 'P' }, { Ref: 'O' }]] };
    const w = new World(['Environment']);
    const of = (text: string): Bag => ({
      Parameters: {
        P: { Type: 'String', NoEcho: true, Default: 'hidden-literal-x' },
        O: { Type: 'String', Default: text },
      },
      Resources: {
        Own: { Type: FUNCTION, Properties: { Environment: { Variables: { A: node } } } },
      },
    });
    await w.deploy(of(SECRET));
    expect(await w.deploy(of(OTHER))).toBeUndefined();
    expect(sentIds(w)).toEqual(['Own']);
  });

  it.each(rows)(
    'without the key, %s, source %s, reported %s: as an inline reference',
    async (other, source, reported) => {
      kms.usable = false;
      const sentWith = async (spelling: string): Promise<string[]> => {
        aws.secret = { long: 'plain-secret-value', short: 'q7' };
        const w = new World(reported ? [] : ['Environment']);
        const template = templateOf(w, spelling, source);
        await w.deploy(template);
        await w.deploy(template);
        rotate();
        expect(await w.deploy(template)).toBeUndefined();
        return sentIds(w);
      };
      expect(await sentWith(other)).toEqual(await sentWith('inline'));
    }
  );
});
