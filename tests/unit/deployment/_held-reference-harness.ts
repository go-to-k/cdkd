/**
 * A deploy of one resource through the real engine, diff and resolver, over a fake Secrets
 * Manager and Parameter Store. The importing test file mocks the AWS clients with `answer`.
 */
import { vi } from 'vite-plus/test';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { withNestedStackContext } from '../../../src/provisioning/nested-stack-context.js';
import type { StackState } from '../../../src/types/state.js';

export type Bag = Record<string, unknown>;

export const SECRET = '{{resolve:secretsmanager:app:SecretString:long::}}';
export const SHORT = '{{resolve:secretsmanager:app:SecretString:short::}}';
export const SECURE = '{{resolve:ssm:/app/secure:1}}';
export const SSM_SECURE = '{{resolve:ssm-secure:/app/secure:1}}';
export const PUBLIC = '{{resolve:ssm:/app/public:1}}';
export const VALUE_OF: Record<string, string> = {
  [SECRET]: 'plain-secret-value',
  [SHORT]: 'q7',
  [SECURE]: 'plain-secure-value',
  [SSM_SECURE]: 'plain-secure-value',
  [PUBLIC]: 'public-text',
};
export const SECRETS = [SECRET, SHORT, SECURE, SSM_SECURE];

export async function deployOnce(input: {
  stackName?: string;
  template: Bag;
  resources?: StackState['resources'];
  supersededResources?: StackState['supersededResources'];
  journalSegments?: Bag[];
  outputs?: Bag;
  options?: Bag;
  stateVersion?: number;
  /** The records of the nested stacks, by name, and their template files. */
  children?: Record<string, StackState>;
  nestedTemplates?: Record<string, string>;
  /** What AWS reports for a resource, given the last properties it was sent. */
  readBack?: (id: string, sent: Bag | undefined) => Bag | undefined;
  /** A real provider, in place of the one that records what it is sent. */
  provider?: unknown;
  /** The layer the resources are routed through. */
  provisionedBy?: 'sdk' | 'cc-api';
}) {
  const stackName = input.stackName ?? 's';
  const state = {
    version: input.stateVersion ?? 19,
    stackName,
    region: 'us-east-1',
    resources: structuredClone(input.resources ?? {}),
    outputs: structuredClone(input.outputs ?? {}),
    ...(input.supersededResources !== undefined && {
      supersededResources: structuredClone(input.supersededResources),
    }),
    lastModified: 0,
  } as unknown as StackState;
  const sent: Array<{ op: string; id: string; props: Bag }> = [];
  const provider = input.provider ?? {
    create: vi.fn(async (id: string, _type: string, props: Bag) => {
      sent.push({ op: 'create', id, props: structuredClone(props) });
      return { physicalId: `${id}-1`, attributes: {} };
    }),
    update: vi.fn(async (id: string, physicalId: string, _type: string, props: Bag) => {
      sent.push({ op: 'update', id, props: structuredClone(props) });
      return { physicalId, wasReplaced: false, attributes: {} };
    }),
    delete: vi.fn(async (id: string) => {
      sent.push({ op: 'delete', id, props: {} });
    }),
    getAttribute: vi.fn(),
    // AWS holds what was recorded: for a record of an earlier cdkd, the reference text.
    readCurrentState: vi.fn(async (_physicalId: string, id: string) => {
      const last = sent.findLast((c) => c.id === id)?.props;
      return structuredClone(
        input.readBack === undefined
          ? (last ?? input.resources?.[id]?.properties)
          : input.readBack(id, last)
      );
    }),
  };
  const saveState = vi.fn().mockResolvedValue('etag');
  const ids = Object.keys((input.template['Resources'] ?? {}) as Bag);
  const journal: unknown[] = [];
  const engine = new DeployEngine(
    {
      getState: vi.fn(async (name: string) => {
        const found = name === stackName ? state : input.children?.[name];
        return found === undefined ? null : { state: found, etag: 'e0' };
      }),
      saveState,
      loadRollbackJournal: vi.fn().mockResolvedValue(
        input.journalSegments ? { version: 1, stackName: 's', segments: input.journalSegments } : null
      ),
      purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
      rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
      warmConnections: vi.fn().mockResolvedValue(undefined),
      appendRollbackJournalSegment: vi.fn(async (...args: unknown[]) => {
        journal.push(structuredClone(args.filter((arg) => typeof arg !== 'function')));
      }),
      popRollbackJournalSegment: vi.fn(),
      deleteRollbackJournal: vi.fn(),
    } as never,
    { acquireLockWithRetry: vi.fn().mockResolvedValue(true), releaseLock: vi.fn() } as never,
    {
      buildGraph: vi.fn().mockReturnValue({}),
      getExecutionLevels: vi.fn().mockReturnValue([ids]),
      getDirectDependencies: vi.fn().mockReturnValue([]),
    } as never,
    new DiffCalculator(),
    {
      getProvider: vi.fn().mockReturnValue(provider),
      getProviderFor: vi
        .fn()
        .mockReturnValue({ provider, provisionedBy: input.provisionedBy ?? 'sdk' }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    } as never,
    { dryRun: false, ...input.options } as never,
    'us-east-1'
  );
  let thrown: unknown;
  const run = () => engine.deploy(stackName, structuredClone(input.template) as never);
  await (
    input.nestedTemplates === undefined
      ? run()
      : withNestedStackContext({ nestedTemplates: input.nestedTemplates } as never, run)
  ).catch((e: unknown) => {
    thrown = e;
  });
  const saved = saveState.mock.calls
    .flat()
    .filter((a): a is StackState => typeof a === 'object' && a !== null && 'resources' in a);
  return {
    sent,
    thrown,
    journal,
    saved: structuredClone(saved),
    /** What the next deploy reads. */
    after: structuredClone(saved.at(-1) ?? state),
  };
}

/**
 * Whether AWS holds what a fresh deploy gives, around the newline these suites' texts end with: a cdkd
 * before go-to-k/cdkd#9422 bound the text untrimmed, and an unchanged template keeps that value.
 */
export function sameAroundWhitespace(live: unknown, right: unknown): boolean {
  // A base64 run may sit inside a joined text, after a few characters of another part.
  const decoded = (run: string): string => {
    for (let at = 0; at < 4 && at < run.length; at++) {
      const part = run.slice(at);
      if (part.length % 4 !== 0) continue;
      const plain = Buffer.from(part, 'base64').toString('utf8');
      if (Buffer.from(plain, 'utf8').toString('base64') === part) return run.slice(0, at) + plain;
    }
    return run;
  };
  // An encoded text can be encoded again.
  const plainOf = (leaf: string): string => {
    let out = leaf;
    for (let depth = 0; depth < 4; depth++) {
      const next = out.replace(/[A-Za-z0-9+/]{8,}={0,2}/g, decoded);
      if (next === out) break;
      out = next;
    }
    return out;
  };
  const text = (value: unknown): string =>
    JSON.stringify(value, (_key, leaf: unknown) =>
      typeof leaf === 'string'
        ? plainOf(leaf).replace(/\n+/g, '')
        : leaf
    ) ?? '';
  return text(live) === text(right);
}
