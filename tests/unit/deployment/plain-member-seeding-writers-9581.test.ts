/**
 * go-to-k/cdkd#9581, over the writers that store a fresh read as the drift baseline
 * (`cdkd state refresh-observed`, `cdkd import`): for every generated property holding a secret
 * beside plain members, with and without an earlier baseline, the saved record holds no plaintext,
 * every changed plain member keeps the recorded value, and every masked-leaf coordinate still
 * names a mask or a reference.
 */
import { describe, it, expect, vi } from 'vite-plus/test';

vi.mock('../../../src/deployment/intrinsic-resolver/dynamic-refs.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/deployment/intrinsic-resolver/dynamic-refs.js')>();
  return {
    ...actual,
    resolveDynamicReferences: vi.fn(
      async (_resolver: unknown, leaf: string, ctx: { recordedSecretValues?: Map<string, string> }) => {
        let out = leaf;
        for (const [token, plaintext] of plaintextOf) {
          if (!out.includes(token)) continue;
          ctx.recordedSecretValues?.set(plaintext, token);
          out = out.split(token).join(plaintext);
        }
        return out;
      }
    ),
  };
});

import { refreshObservedForStack } from '../../../src/cli/commands/state/refresh-observed-stack.js';
import {
  captureObservedForImportedResources,
  ObservedBaselineRefusals,
} from '../../../src/cli/commands/import.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

const plaintextOf = new Map<string, string>();
const ref = (key: string): string =>
  `{{resolve:secretsmanager:arn:aws:secretsmanager:us-east-1:123456789012:secret:Db-AbCdEf:SecretString:${key}::}}`;

interface Case {
  title: string;
  properties: Record<string, unknown>;
  prior?: Record<string, unknown>;
  read: Record<string, unknown>;
  plaintexts: string[];
  kept: Record<string, unknown>;
}

function* cases(): Generator<Case> {
  const secrets = ['p4ss-9581-long-secret', 'Zq9!'];
  for (const secret of secrets) {
    for (const placement of ['whole', 'embedded'] as const) {
      const token = ref('password');
      const recorded = placement === 'whole' ? token : `pg://u:${token}@h`;
      const live = placement === 'whole' ? secret : `pg://u:${secret}@h`;
      for (const withPrior of [false, true]) {
        const variables = { DB: recorded, LOG_LEVEL: 'info', MODE: 'a' };
        plaintextOf.set(token, secret);
        yield {
          title: `${placement} ${secret.length}-char secret, ${withPrior ? 'earlier baseline' : 'no baseline'}`,
          properties: { FunctionName: 'f', Environment: { Variables: variables } },
          ...(withPrior && { prior: { FunctionName: 'f', Environment: { Variables: variables } } }),
          read: { FunctionName: 'f', Environment: { Variables: { DB: live, LOG_LEVEL: 'debug', MODE: 'b' } } },
          plaintexts: [secret],
          kept: { LOG_LEVEL: 'info', MODE: 'a' },
        };
      }
    }
  }
}
const ALL = [...cases()];

const silentLogger = (): never =>
  ({ debug() {}, info() {}, warn() {}, error() {}, child: () => silentLogger() }) as never;

function recordOf(c: Case): ResourceState {
  return {
    physicalId: 'f',
    resourceType: 'AWS::Lambda::Function',
    properties: structuredClone(c.properties),
    ...(c.prior && { observedProperties: structuredClone(c.prior) }),
    attributes: {},
    dependencies: [],
  };
}

const stackOf = (resources: Record<string, ResourceState>): StackState => ({
  version: STATE_SCHEMA_VERSION_CURRENT,
  stackName: 'App',
  region: 'us-east-1',
  resources,
  outputs: {},
  lastModified: 0,
});

async function refreshObserved(c: Case): Promise<ResourceState> {
  let saved: StackState | undefined;
  const stateBackend = {
    getState: async () => ({ state: stackOf({ Fn: recordOf(c) }), etag: 'e1' }),
    saveState: async (_s: string, _r: string, state: StackState) => {
      saved = JSON.parse(JSON.stringify(state)) as StackState;
      return 'e2';
    },
    listStacks: async () => [],
  };
  const provider = { readCurrentState: async () => structuredClone(c.read) };
  await refreshObservedForStack(
    'App',
    'us-east-1',
    stateBackend as never,
    { acquireLock: async () => true, releaseLock: async () => undefined } as never,
    { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }), shouldSkipResource: () => false } as never,
    { dryRun: false, logger: silentLogger() }
  );
  return saved!.resources['Fn']!;
}

async function importCapture(c: Case): Promise<ResourceState> {
  const state = stackOf({ Fn: recordOf(c) });
  const provider = { readCurrentState: async () => structuredClone(c.read) };
  await captureObservedForImportedResources(
    state,
    { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) } as never,
    silentLogger(),
    new ObservedBaselineRefusals(new Set<string>()),
    new Set(['Fn']),
    'reconcile-with-aws'
  );
  return JSON.parse(JSON.stringify(state.resources['Fn'])) as ResourceState;
}

function valueAt(bag: unknown, path: readonly unknown[]): unknown {
  return path.reduce<unknown>(
    (node, segment) => (node !== null && typeof node === 'object' ? (node as Record<string, unknown>)[String(segment)] : undefined),
    bag
  );
}

describe('plain members beside a secret, through every writer (#9581)', () => {
  for (const [writer, run] of [
    ['state refresh-observed', refreshObserved],
    ['import capture', importCapture],
  ] as const) {
    for (const c of ALL) {
      it(`${writer}: ${c.title}`, async () => {
        const saved = await run(c);
        const text = JSON.stringify(saved);
        for (const plaintext of c.plaintexts) expect(text).not.toContain(plaintext);
        const variables = valueAt(saved.observedProperties, ['Environment', 'Variables']) as Record<string, unknown>;
        expect(variables).toMatchObject(c.kept);
        for (const leaf of saved.observedMaskedLeaves ?? []) {
          expect(String(valueAt(saved.observedProperties, leaf))).toMatch(/\*\*\*|\{\{resolve:/);
        }
      });
    }
  }
});
