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
  template: Bag;
  resources?: StackState['resources'];
  outputs?: Bag;
  options?: Bag;
  stateVersion?: number;
  /** The records of the nested stacks, by name, and their template files. */
  children?: Record<string, StackState>;
  nestedTemplates?: Record<string, string>;
  /** What AWS reports for a resource, given the last properties it was sent. */
  readBack?: (id: string, sent: Bag | undefined) => Bag | undefined;
}) {
  const state = {
    version: input.stateVersion ?? 19,
    stackName: 's',
    region: 'us-east-1',
    resources: structuredClone(input.resources ?? {}),
    outputs: structuredClone(input.outputs ?? {}),
    lastModified: 0,
  } as unknown as StackState;
  const sent: Array<{ op: string; id: string; props: Bag }> = [];
  const provider = {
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
        const found = name === 's' ? state : input.children?.[name];
        return found === undefined ? null : { state: found, etag: 'e0' };
      }),
      saveState,
      loadRollbackJournal: vi.fn().mockResolvedValue(null),
      purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
      rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
      warmConnections: vi.fn().mockResolvedValue(undefined),
      appendRollbackJournalSegment: vi.fn(async (...args: unknown[]) => {
        journal.push(structuredClone(args));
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
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    } as never,
    { dryRun: false, ...input.options } as never,
    'us-east-1'
  );
  let thrown: unknown;
  const run = () => engine.deploy('s', structuredClone(input.template) as never);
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
