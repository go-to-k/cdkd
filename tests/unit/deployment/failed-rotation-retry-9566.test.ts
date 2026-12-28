/**
 * go-to-k/cdkd#9566: a deploy that rotates an access key fails after the secret that stores it was
 * updated. The rollback keeps the new key and the secret, and the next deploy, which it names as
 * the way forward, must go through.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import type { StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});
vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);

const STACK = 'failed-rotation-stack';
const REGION = 'us-east-1';
const USER = 'AWS::IAM::User';
const KEY = 'AWS::IAM::AccessKey';
const SECRET = 'AWS::SecretsManager::Secret';
const SECRET_READ = { 'Fn::GetAtt': ['Key', 'SecretAccessKey'] };

const named = (name: string, message: string): Error => Object.assign(new Error(message), { name });


const QUEUE = 'AWS::SQS::Queue';

describe('the deploy after a failed access key rotation (go-to-k/cdkd#9566)', () => {
  let state: StackState;
  let journal: { segments: unknown[] } | null;
  let made: number;
  let secretWrites: string[];

  beforeEach(() => {
    state = {
      version: STATE_SCHEMA_VERSION_CURRENT,
      region: REGION,
      stackName: STACK,
      resources: {},
      outputs: {},
      lastModified: 0,
    };
    journal = null;
    made = 0;
    secretWrites = [];
  });

  const provider = {
    create: async (id: string, type: string, props: Record<string, unknown>) => {
      if (type === QUEUE) throw named('InvalidAttributeValue', 'the queue was refused');
      if (type === KEY) {
        const key = `AKIANEWEXAMPLE${++made}`;
        return {
          physicalId: key,
          attributes: { SecretAccessKey: `plaintext-of-${key}`, Id: key },
          noEchoAttributeNames: ['SecretAccessKey'],
        };
      }
      if (type === SECRET) secretWrites.push(String(props['SecretString']));
      return { physicalId: type === USER ? String(props['UserName']) : `arn:${id}`, attributes: {} };
    },
    update: async (
      _id: string,
      physicalId: string,
      type: string,
      props: Record<string, unknown>
    ) => {
      if (type === SECRET) secretWrites.push(String(props['SecretString']));
      return { physicalId, wasReplaced: false };
    },
    delete: async () => undefined,
    getAttribute: async () => undefined,
    readHeldKey: async () => ({ UserName: 'ci-user' }),
  };

  const deploy = async (serial: number, withQueue: boolean): Promise<string | undefined> => {
    const engine = new DeployEngine(
      {
        getState: async () => ({ state: structuredClone(state), etag: 'e' }),
        saveState: async (_s: string, _r: string, next: StackState) => {
          state = structuredClone(next);
          return 'e';
        },
        appendRollbackJournalSegment: async (...args: unknown[]) => {
          const segment = args.find((x) => x !== null && typeof x === 'object');
          journal ??= { segments: [] };
          journal.segments.push(structuredClone(segment));
        },
        deleteRollbackJournal: async () => {
          journal = null;
        },
        loadRollbackJournal: async () => (journal === null ? null : { ...journal }),
        purgeRollbackJournalVersions: async () => undefined,
        rollbackJournalReadAbsent: () => false,
        warmConnections: async () => undefined,
        markRollbackJournalSuperseded: async () => undefined,
        popRollbackJournalSegment: async () => 0,
        listStacks: async () => [],
      } as never,
      { acquireLockWithRetry: async () => true, releaseLock: async () => undefined } as never,
      new DagBuilder(),
      new DiffCalculator(),
      {
        getProvider: () => provider,
        getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
        getRegisteredTypes: () => [],
        validateResourceTypes: () => undefined,
        validateResourceProperties: () => undefined,
        ccRouteUnavailableReason: () => undefined,
      } as never,
      { dryRun: false } as never,
      REGION,
      {
        updateForStack: async () => undefined,
        prefetch: async () => undefined,
        lookup: async () => null,
        loadCount: 1,
        patchEntry: async () => undefined,
      } as never
    );
    const template = {
      Resources: {
        User: { Type: USER, Properties: { UserName: 'ci-user' } },
        Key: { Type: KEY, Properties: { UserName: { Ref: 'User' }, Serial: serial } },
        Secret: { Type: SECRET, Properties: { Name: 'k', SecretString: SECRET_READ } },
        ...(withQueue && {
          Queue: { Type: QUEUE, Properties: { QueueName: 'q' }, DependsOn: ['Secret'] },
        }),
      },
    };
    return await engine.deploy(STACK, template as never).then(
      () => undefined,
      (error: unknown) => {
        const messages: string[] = [];
        for (let e = error; e instanceof Error; e = e.cause) messages.push(e.message);
        return messages.join(' <- ');
      }
    );
  };

  for (const [name, serial, keys] of [
    ['the same Serial finishes the rotation without another key', 2, 2],
    ['a further Serial rotates again', 3, 3],
  ] as const) {
    it(name, async () => {
      expect(await deploy(1, false)).toBeUndefined();
      expect(await deploy(2, true)).toContain('the queue was refused');
      expect(state.resources['Key']?.physicalId).toBe('AKIANEWEXAMPLE2');

      expect(await deploy(serial, false)).toBeUndefined();
      expect(state.resources['Key']?.physicalId).toBe(`AKIANEWEXAMPLE${keys}`);
      expect(secretWrites).toEqual(
        Array.from({ length: keys }, (_, i) => `plaintext-of-AKIANEWEXAMPLE${i + 1}`)
      );
      expect(state.resources['Secret']).not.toHaveProperty('unsettledProperties');
      expect(JSON.stringify(state)).not.toContain('plaintext-of-');
    });
  }
});
