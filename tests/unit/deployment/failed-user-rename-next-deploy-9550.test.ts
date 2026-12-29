/**
 * go-to-k/cdkd#9550: a rename of an access key's user whose reader's update fails. The rollback
 * keeps the new user, which owns the kept key, so its name stays taken for the next deploy.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { setGoneRereadDelayMs } from '../../../src/deployment/held-copy-gone.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource/read-state.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';
import { rollbackJournalFake } from '../_rollback-journal-fake.js';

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

const STACK = 'failed-rename-stack';
const REGION = 'us-east-1';
const USER = 'AWS::IAM::User';
const KEY = 'AWS::IAM::AccessKey';
const SECRET = 'AWS::SecretsManager::Secret';
const OLD_KEY = 'AKIAOLDEXAMPLE';
const NEW_KEY = 'AKIANEWEXAMPLE1';
const SECRET_READ = { 'Fn::GetAtt': ['Key', 'SecretAccessKey'] };

const recorded = (
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  dependencies: string[],
  extra: Partial<ResourceState> = {}
): ResourceState =>
  ({
    physicalId,
    resourceType,
    properties,
    attributes: {},
    dependencies,
    provisionedBy: 'sdk',
    ...extra,
  }) as ResourceState;

const named = (name: string, message: string): Error => Object.assign(new Error(message), { name });

describe('the deploy after a failed rename of an access key user (go-to-k/cdkd#9550)', () => {
  let users: Set<string>;
  let keys: Map<string, string>;
  let state: StackState;
  let readerFails: boolean;
  let sent: string[];

  beforeEach(() => {
    setGoneRereadDelayMs(0);
    users = new Set(['ci-user-a']);
    keys = new Map([[OLD_KEY, 'ci-user-a']]);
    readerFails = true;
    sent = [];
    state = {
      version: STATE_SCHEMA_VERSION_CURRENT,
      region: REGION,
      stackName: STACK,
      resources: {
        User: recorded('ci-user-a', USER, { UserName: 'ci-user-a' }, []),
        Key: recorded(OLD_KEY, KEY, { UserName: 'ci-user-a' }, ['User'], {
          attributes: { SecretAccessKey: '***', Id: OLD_KEY },
          noEchoAttributeNames: ['SecretAccessKey'],
        }),
        Secret: recorded('arn:secret', SECRET, { Name: 'k', SecretString: '***' }, ['Key']),
      },
      outputs: {},
      lastModified: 0,
    };
  });

  const provider = {
    create: async (_id: string, type: string, props: Record<string, unknown>) => {
      const name = String(props['UserName']);
      if (type === USER) {
        if (users.has(name)) {
          throw named('EntityAlreadyExistsException', `User with name ${name} already exists.`);
        }
        users.add(name);
        return { physicalId: name, attributes: {} };
      }
      const id = `AKIANEWEXAMPLE${sent.length + 1}`;
      keys.set(id, name);
      return {
        physicalId: id,
        attributes: { SecretAccessKey: `secret-of-${id}`, Id: id },
        noEchoAttributeNames: ['SecretAccessKey'],
      };
    },
    update: async (_id: string, physicalId: string, _type: string, props: Record<string, unknown>) => {
      sent.push(String(props['SecretString']));
      if (readerFails) throw named('AccessDeniedException', 'denied');
      return { physicalId, wasReplaced: false };
    },
    delete: async (_id: string, physicalId: string) => {
      users.delete(physicalId);
      keys.delete(physicalId);
    },
    getAttribute: async () => undefined,
    readHeldKey: async (id: string) =>
      keys.has(id) ? { UserName: keys.get(id) } : RESOURCE_NOT_FOUND,
  };

  async function deploy(userName: string): Promise<string> {
    const engine = new DeployEngine(
      {
        getState: async () => ({ state: structuredClone(state), etag: 'e' }),
        saveState: async (_stack: string, _region: string, next: StackState) => {
          state = structuredClone(next);
          return 'e';
        },
        ...rollbackJournalFake({
          appendRollbackJournalSegment: async () => undefined,
          deleteRollbackJournal: async () => true,
          loadRollbackJournal: async () => null,
          markRollbackJournalSuperseded: async () => undefined,
          popRollbackJournalSegment: async () => 0,
        }),
        purgeRollbackJournalVersions: async () => undefined,
        rollbackJournalReadAbsent: () => false,
        warmConnections: async () => undefined,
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
      { dryRun: false, forceStatefulRecreation: true } as never,
      REGION,
      {
        updateForStack: async () => undefined,
        prefetch: async () => undefined,
        lookup: async () => null,
        loadCount: 1,
        patchEntry: async () => undefined,
      } as never
    );
    const messages: string[] = [];
    try {
      await engine.deploy(STACK, {
        Resources: {
          User: { Type: USER, Properties: { UserName: userName } },
          Key: { Type: KEY, Properties: { UserName: { Ref: 'User' } } },
          Secret: { Type: SECRET, Properties: { Name: 'k', SecretString: SECRET_READ } },
        },
      });
    } catch (error) {
      for (let e: unknown = error; e instanceof Error; e = e.cause) messages.push(e.message);
    }
    return messages.join('\n');
  }

  const kept = (): string[] =>
    ((state as { supersededResources?: Array<{ state: ResourceState }> }).supersededResources ?? [])
      .map((row) => row.state.physicalId)
      .sort();
  const current = (): string[] => Object.values(state.resources).map((r) => r.physicalId);

  async function failedRename(): Promise<void> {
    expect(await deploy('ci-user-b')).toContain('denied');
    expect(current()).toEqual(['ci-user-a', OLD_KEY, 'arn:secret']);
    expect(kept()).toEqual([NEW_KEY, 'ci-user-b']);
    readerFails = false;
  }

  it('fails on the same name, and loses neither user nor either key', async () => {
    await failedRename();
    expect(await deploy('ci-user-b')).toContain('User with name ci-user-b already exists.');
    expect([...users]).toEqual(['ci-user-a', 'ci-user-b']);
    expect([...keys.keys()]).toEqual([OLD_KEY, NEW_KEY]);
    expect(current()).toEqual(['ci-user-a', OLD_KEY, 'arn:secret']);
    expect(kept()).toEqual([NEW_KEY, 'ci-user-b']);
    expect(sent).not.toContain('***');
  });

  it('succeeds with another new name', async () => {
    await failedRename();
    expect(await deploy('ci-user-c')).toBe('');
    expect(current()[0]).toBe('ci-user-c');
    expect(sent.at(-1)).toBe(`secret-of-${current()[1]}`);
  });

  it('succeeds with the same name once the kept key is retired under the old template', async () => {
    await failedRename();
    keys.delete(NEW_KEY);
    // The first deploy drops the key's record, the second deletes its user.
    expect(await deploy('ci-user-a')).toBe('');
    expect(await deploy('ci-user-a')).toBe('');
    expect([...users]).toEqual(['ci-user-a']);
    expect(await deploy('ci-user-b')).toBe('');
    expect([...users]).toEqual(['ci-user-b']);
    expect(sent.at(-1)).toBe(`secret-of-${current()[1]}`);
  });
});
