import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const mockSend = vi.hoisted(() => vi.fn());
const mockWarn = vi.hoisted(() => vi.fn());

vi.mock('@aws-sdk/client-lakeformation', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  LakeFormationClient: class {
    send = mockSend;
    config = { region: async () => 'us-east-1' };
  },
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({ getAwsClients: () => undefined }));
vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  getAccountInfo: async () => ({ accountId: '123456789012', region: 'us-east-1' }),
}));
vi.mock('../../../src/utils/logger.js', async (original) => {
  const logger = { debug: () => {}, info: () => {}, warn: mockWarn, error: () => {} };
  return {
    ...(await original<Record<string, unknown>>()),
    getLogger: () => ({ ...logger, child: () => logger }),
  };
});

import { LakeFormationDataLakeSettingsProvider } from '../../../src/provisioning/providers/lakeformation-data-lake-settings-provider.js';
import {
  ADDED_SETTINGS_KEY,
  LAST_WRITE_KEY,
} from '../../../src/provisioning/providers/lakeformation-data-lake-settings/settings-merge.js';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import {
  isMarkedNonRetryable,
  isRetryableTransientError,
  retryClassificationText,
} from '../../../src/deployment/retryable-errors.js';
import {
  deployStackRecordsView,
  destroyStackRecordsView,
  replayStackRecordsView,
  withStackRecords,
} from '../../../src/deployment/stack-records-scope.js';
import type { ResourceState } from '../../../src/types/state.js';

const TYPE = 'AWS::LakeFormation::DataLakeSettings';
const ACCOUNT = '123456789012';
const role = (name: string) => `arn:aws:iam::${ACCOUNT}:role/${name}`;
const who = (...names: string[]) =>
  names.map((name) => ({ DataLakePrincipalIdentifier: role(name) }));
const IAP = [
  {
    Principal: { DataLakePrincipalIdentifier: 'IAM_ALLOWED_PRINCIPALS' },
    Permissions: ['ALL'],
  },
];

type Settings = Record<string, unknown>;
let live: Settings;
/** Roles IAM does not have: a put that names one is refused, as AWS refuses it (#8998). */
let missing: Set<string>;
/** Runs right after a put lands: another writer. */
let afterPut: (() => void) | undefined;
let putErrors: Array<Error | undefined>;
let puts: Settings[];

const awsError = (name: string, message: string, status = 400) =>
  Object.assign(new Error(message), {
    name,
    $fault: status < 500 ? 'client' : 'server',
    $metadata: { httpStatusCode: status },
  });
const conflict = () =>
  awsError('ConcurrentModificationException', 'Please retry in a short while');
const names = (key: string) =>
  ((live[key] ?? []) as Array<{ DataLakePrincipalIdentifier: string }>).map((entry) =>
    entry.DataLakePrincipalIdentifier.split('/').pop()
  );
const admins = () => names('DataLakeAdmins');

beforeEach(() => {
  live = {
    DataLakeAdmins: who('human'),
    ReadOnlyAdmins: [],
    CreateDatabaseDefaultPermissions: IAP,
    CreateTableDefaultPermissions: IAP,
    Parameters: { CROSS_ACCOUNT_VERSION: '4', SET_CONTEXT: 'TRUE' },
    TrustedResourceOwners: [],
    AllowExternalDataFiltering: false,
    ExternalDataFilteringAllowList: [],
    AuthorizedSessionTagValueList: [],
  };
  missing = new Set();
  afterPut = undefined;
  putErrors = [];
  puts = [];
  mockWarn.mockReset();
  mockSend.mockReset();
  mockSend.mockImplementation(async (command: { constructor: { name: string }; input: Settings }) => {
    expect(command.input['CatalogId']).toBe(ACCOUNT);
    if (command.constructor.name === 'GetDataLakeSettingsCommand') {
      return { DataLakeSettings: structuredClone(live) };
    }
    const error = putErrors.shift();
    if (error !== undefined) throw error;
    const next = structuredClone(command.input['DataLakeSettings']) as Settings;
    const dead = JSON.stringify(next).match(/arn:aws:iam::\d+:role\/[\w-]+/g) ?? [];
    for (const arn of dead) {
      if (missing.has(arn)) throw awsError('InvalidInputException', `Invalid principal, arn: ${arn}`);
    }
    if (
      next['AllowExternalDataFiltering'] === true &&
      (next['ExternalDataFilteringAllowList'] as unknown[]).length === 0
    ) {
      throw awsError('InvalidInputException', 'Empty list is not allowed');
    }
    puts.push(next);
    live = next;
    afterPut?.();
    return {};
  });
});

function provider(): LakeFormationDataLakeSettingsProvider {
  const made = new LakeFormationDataLakeSettingsProvider();
  made.writeLoop.sleep = async () => {};
  return made;
}
const warned = () => mockWarn.mock.calls.map((call) => String(call[0])).join('\n');
const recordOf = (
  properties: Settings,
  made: { physicalId: string; attributes?: Settings | undefined }
): ResourceState =>
  ({
    resourceType: TYPE,
    physicalId: made.physicalId,
    properties,
    attributes: made.attributes ?? {},
    dependencies: [],
  }) as ResourceState;
async function created(properties: Settings, id = 'S'): Promise<ResourceState> {
  return recordOf(properties, await provider().create(id, TYPE, properties));
}
async function updated(
  record: ResourceState,
  properties: Settings,
  context: Settings = {}
): Promise<ResourceState> {
  const result = await provider().update('S', record.physicalId, TYPE, properties, record.properties, {
    recordedAttributes: record.attributes,
    ...context,
  } as never);
  return recordOf(properties, result);
}
const destroyed = (record: ResourceState, id = 'S') =>
  provider().delete(id, record.physicalId, TYPE, record.properties, {
    recordedAttributes: record.attributes,
  } as never);
const parsed = (record: ResourceState, key: string) =>
  JSON.parse(String(record.attributes![key] ?? '{}')) as Record<string, unknown>;
const ownership = (record: ResourceState) => ({
  ...(parsed(record, ADDED_SETTINGS_KEY) as { all: Record<string, string[]> }),
  last: (parsed(record, LAST_WRITE_KEY)['added'] ?? {}) as Record<string, string[]>,
});
/** The record a rollback leaves: the restored one, with what the revert returned over it. */
async function rolledBack(current: ResourceState, restored: ResourceState): Promise<ResourceState> {
  const back = await updated(current, restored.properties, { replayingState: true });
  return { ...restored, attributes: { ...restored.attributes, ...back.attributes } };
}
/** Someone outside cdkd. */
const console_ = {
  add: (name: string) => {
    live = { ...live, DataLakeAdmins: [...(live['DataLakeAdmins'] as unknown[]), ...who(name)] };
  },
  remove: (name: string) => {
    live = { ...live, DataLakeAdmins: who(...(admins() as string[]).filter((n) => n !== name)) };
  },
};
/** The first read after the `n`th put is denied; `answer` replaces that put's own answer. */
function denyReadAfterPut(n = 1, lost?: Error): void {
  const respond = mockSend.getMockImplementation()!;
  const at = puts.length + n;
  let denied = false;
  mockSend.mockImplementation(async (command: { constructor: { name: string } }) => {
    if (command.constructor.name === 'GetDataLakeSettingsCommand' && puts.length === at && !denied) {
      denied = true;
      throw awsError('AccessDeniedException', 'denied');
    }
    const before = puts.length;
    const out = await respond(command);
    if (lost && puts.length > before) {
      const error = lost;
      lost = undefined;
      throw error;
    }
    return out;
  });
}

describe('create', () => {
  it('adds the declared entries and sends every other setting the SDK reads back', async () => {
    const before = structuredClone(live);
    const record = await created({ Admins: who('a') });
    expect(live).toEqual({ ...before, DataLakeAdmins: who('human', 'a') });
    expect(record.physicalId).toMatch(/^123456789012\|[0-9a-f-]{36}$/);
    expect(record.attributes).toMatchObject({ CatalogId: ACCOUNT, UniqueId: record.physicalId.split('|')[1] });
    expect(ownership(record)).toEqual({ all: { Admins: [role('a')] }, last: { Admins: [role('a')] } });
    expect(mockWarn).not.toHaveBeenCalled();
  });

  it('writes every property', async () => {
    const properties = {
      MutationType: 'APPEND',
      Admins: who('a'),
      ReadOnlyAdmins: who('r'),
      ExternalDataFilteringAllowList: [{ DataLakePrincipalIdentifier: '444455556666' }],
      AuthorizedSessionTagValueList: ['tag'],
      TrustedResourceOwners: ['444455556666'],
      CreateDatabaseDefaultPermissions: [],
      Parameters: { SET_CONTEXT: 'FALSE' },
      AllowExternalDataFiltering: 'true',
      AllowFullTableExternalDataAccess: true,
    };
    const record = await created(properties);
    expect(record.physicalId).toBe(`${ACCOUNT}|main`);
    expect(live).toMatchObject({
      ReadOnlyAdmins: who('r'),
      ExternalDataFilteringAllowList: [{ DataLakePrincipalIdentifier: '444455556666' }],
      AuthorizedSessionTagValueList: ['tag'],
      TrustedResourceOwners: ['444455556666'],
      CreateDatabaseDefaultPermissions: IAP,
      Parameters: { CROSS_ACCOUNT_VERSION: '4', SET_CONTEXT: 'FALSE' },
      AllowExternalDataFiltering: true,
      AllowFullTableExternalDataAccess: true,
    });
    expect(ownership(record).all['Booleans']).toEqual([
      'AllowExternalDataFiltering',
      'AllowFullTableExternalDataAccess',
    ]);
    expect(warned()).toContain('an empty CreateDatabaseDefaultPermissions changes nothing');
  });

  it('does not claim an entry that was already there, and says so', async () => {
    const record = await created({ Admins: who('human', 'a') });
    expect(ownership(record).all).toEqual({ Admins: [role('a')] });
    expect(warned()).toContain(`Admins: ${role('human')}`);
  });

  it.each([
    ['REPLACE', { MutationType: 'REPLACE' }, /through Cloud Control only/],
    ['an unknown mode', { MutationType: 'MERGE' }, /must be APPEND or REPLACE/],
    ['a list that is not one', { Admins: 'x' }, /Admins does not have the shape/],
    ['an entry with no principal', { Admins: [{}] }, /Admins does not have the shape/],
    ['a boolean that is not one', { AllowExternalDataFiltering: 'maybe' }, /AllowExternalDataFiltering/],
  ])('refuses %s before any call', async (_name, properties, says) => {
    await expect(provider().create('S', TYPE, properties)).rejects.toThrow(says);
    expect(() => provider().refuseCreate('S', TYPE, properties)).toThrow(says);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('retries a role IAM has just created, and names a foreign role IAM no longer has', async () => {
    missing.add(role('a'));
    const fresh = await provider().create('S', TYPE, { Admins: who('a') }).catch((e: Error) => e);
    expect(isRetryableTransientError(fresh, retryClassificationText(fresh))).toBe(true);
    expect((fresh as Error).message).toContain(`The template names ${role('a')}, which IAM does not have`);

    missing = new Set([role('human')]);
    const stale = await provider().create('S', TYPE, { Admins: who('a') }).catch((e: Error) => e);
    expect((stale as Error).message).toContain(`name ${role('human')}, which no longer exists`);
    expect(isMarkedNonRetryable(stale)).toBe(true);
    expect(puts).toEqual([]);
  });

  it('leaves an entry built from a secret out of the record', async () => {
    const result = await provider().create('S', TYPE, { Admins: who('hidden', 'a') }, {
      maskSecrets: (text: string) => text.replaceAll('hidden', '***'),
    } as never);
    expect(JSON.stringify(result)).not.toContain('hidden');
    expect(ownership(recordOf({}, result)).all).toEqual({ Admins: [role('a')] });
  });
});

describe('concurrent writers', () => {
  it('writes again when another writer dropped the entry after the put', async () => {
    afterPut = () => {
      live = { ...live, DataLakeAdmins: who('human', 'other') };
      afterPut = undefined;
    };
    const record = await created({ Admins: who('a') });
    expect(admins()).toEqual(['human', 'other', 'a']);
    expect(ownership(record).all).toEqual({ Admins: [role('a')] });
  });

  it('merges into a fresh read after ConcurrentModificationException', async () => {
    putErrors = [conflict(), conflict()];
    await created({ Admins: who('a') });
    expect(admins()).toEqual(['human', 'a']);
  });

  it('fails, and records nothing, when the entry never stays', async () => {
    afterPut = () => {
      live = { ...live, DataLakeAdmins: who('human') };
    };
    await expect(created({ Admins: who('a') })).rejects.toThrow(/another writer kept changing/);
  });

  it('claims what a put with a lost answer wrote', async () => {
    const answer = mockSend.getMockImplementation()!;
    let lost = false;
    mockSend.mockImplementation(async (command: { constructor: { name: string } }) => {
      const result = await answer(command);
      if (command.constructor.name === 'PutDataLakeSettingsCommand' && !lost) {
        lost = true;
        throw awsError('InternalServiceException', 'internal', 500);
      }
      return result;
    });
    const record = await created({ Admins: who('a') });
    expect(ownership(record).all).toEqual({ Admins: [role('a')] });
    expect(warned()).toBe('');
  });

  it('reads again when the read after an accepted put fails for a moment', async () => {
    const answer = mockSend.getMockImplementation()!;
    let failed = false;
    mockSend.mockImplementation(async (command: { constructor: { name: string } }) => {
      if (command.constructor.name === 'GetDataLakeSettingsCommand' && puts.length === 1 && !failed) {
        failed = true;
        throw awsError('InternalServiceException', 'try later', 500);
      }
      return answer(command);
    });
    const record = await provider().create('S', TYPE, { Admins: who('a') });
    expect(failed).toBe(true);
    expect(admins()).toEqual(['human', 'a']);
    expect(record.attributes?.[ADDED_SETTINGS_KEY]).toContain(role('a'));
  });

  it('runs the writes of one process one at a time', async () => {
    await Promise.all(['a', 'b', 'c', 'd'].map((name) => created({ Admins: who(name) }, name)));
    expect(admins()).toHaveLength(5);
    expect(puts).toHaveLength(4);
  });
});

describe('a failure after the put', () => {
  it('takes back only what this write added, and the scalars it changed', async () => {
    const reads = mockSend.getMockImplementation()!;
    let failRead = false;
    mockSend.mockImplementation(async (command: { constructor: { name: string } }) => {
      if (failRead && command.constructor.name === 'GetDataLakeSettingsCommand') {
        failRead = false;
        throw awsError('AccessDeniedException', 'denied');
      }
      return reads(command);
    });
    afterPut = () => {
      failRead = puts.length === 1;
    };
    const before = structuredClone(live);
    await expect(
      created({
        Admins: who('human', 'a'),
        Parameters: { SET_CONTEXT: 'FALSE' },
        AllowFullTableExternalDataAccess: true,
      })
    ).rejects.toThrow(/Failed to create data lake settings S: AccessDeniedException/);
    expect(live).toEqual({ ...before, AllowFullTableExternalDataAccess: false });
  });

  it('takes the entry back when the deadline passed between the put and the verdict', async () => {
    const made = provider();
    made.writeLoop.sleep = () => new Promise((resolve) => setTimeout(resolve, 60));
    await expect(
      withResourceDeadline(() => made.create('S', TYPE, { Admins: who('a') }), {
        warnAfterMs: 5,
        timeoutMs: 20,
        onTimeout: () => new Error('timed out'),
      })
    ).rejects.toThrow('timed out');
    expect(admins()).toEqual(['human', 'a']);
    await vi.waitFor(() => expect(admins()).toEqual(['human']));
  });

  it('warns when it cannot take the entry back', async () => {
    const answer = mockSend.getMockImplementation()!;
    mockSend.mockImplementation(async (command: { constructor: { name: string } }) => {
      if (puts.length > 0) throw awsError('AccessDeniedException', 'denied');
      return answer(command);
    });
    await expect(created({ Admins: who('a') })).rejects.toThrow(/AccessDeniedException/);
    expect(warned()).toContain('could not take back');
  });

  it('re-run after a crash between the put and the state write: warns, and the destroy keeps it', async () => {
    await created({ Admins: who('a') });
    const again = await created({ Admins: who('a') });
    expect(warned()).toContain('If an interrupted deploy of this stack added them');
    await destroyed(again);
    expect(admins()).toEqual(['human', 'a']);
    expect(warned()).toContain('cdkd did not add them');
  });
});

describe('update', () => {
  it('adds, and keeps what the template no longer declares, with a warning', async () => {
    const first = await created({ Admins: who('a'), Parameters: { SET_CONTEXT: 'FALSE' } });
    const second = await updated(first, { Admins: who('b') });
    expect(admins()).toEqual(['human', 'a', 'b']);
    expect(second.physicalId).toBe(first.physicalId);
    expect(ownership(second)).toEqual({
      all: { Admins: [role('a'), role('b')] },
      last: { Admins: [role('b')] },
    });
    expect(warned()).toContain(`Admins: ${role('a')}; Parameters: SET_CONTEXT`);
  });

  it('then destroys: the entry the template dropped stays, as in CloudFormation, with a warning', async () => {
    const second = await updated(await created({ Admins: who('a') }), { Admins: who('b') });
    mockWarn.mockReset();
    const result = await destroyed(second);
    expect(admins()).toEqual(['human', 'a']);
    expect(warned()).toContain(`an earlier deploy added Admins: ${role('a')}`);
    expect(result).toMatchObject({ outcome: 'deleted' });
  });

  it('a rollback takes back what the reverted update added, and nothing else', async () => {
    const first = await created({ Admins: who('a') });
    const second = await updated(first, { Admins: who('a', 'b', 'human') });
    live = { ...live, DataLakeAdmins: [...(live['DataLakeAdmins'] as unknown[]), ...who('late')] };
    const back = await updated(second, first.properties, { replayingState: true });
    expect(admins()).toEqual(['human', 'a', 'late']);
    expect(ownership(back)).toEqual({ all: { Admins: [role('a')] }, last: {} });
    expect(back.attributes).not.toHaveProperty([LAST_WRITE_KEY]);
  });

  it('a rollback turns off a boolean the reverted update turned on', async () => {
    const first = await created({ AllowFullTableExternalDataAccess: false });
    const second = await updated(first, {
      AllowFullTableExternalDataAccess: false,
      AllowExternalDataFiltering: true,
      ExternalDataFilteringAllowList: [{ DataLakePrincipalIdentifier: '444455556666' }],
    });
    expect(live['AllowExternalDataFiltering']).toBe(true);
    await updated(second, first.properties, { replayingState: true });
    expect(live['AllowExternalDataFiltering']).toBe(false);
    expect(live['ExternalDataFilteringAllowList']).toEqual([]);
  });

  it('a drift revert puts the entry back and takes nothing out', async () => {
    const record = await updated(await created({ Admins: who('a') }), { Admins: who('a', 'b') });
    console_.remove('a');
    // The desired bag of a revert can lack an entry the last deploy added.
    await updated(record, { Admins: who('a') }, { replayingState: true, desiredFromAwsReadback: true });
    expect(admins()).toEqual(['human', 'b', 'a']);
  });

  it.each([
    ['APPEND to REPLACE', {}, { MutationType: 'REPLACE' }],
    ['REPLACE to APPEND', { MutationType: 'REPLACE' }, {}],
  ])('refuses %s', async (_name, from, to) => {
    await expect(updated(recordOf(from, { physicalId: `${ACCOUNT}|main` }), to)).rejects.toThrow(
      /MutationType cannot change on an existing resource/
    );
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('refuses a boolean on a resource created without one', async () => {
    const record = await created({ Admins: who('a') });
    puts = [];
    await expect(
      updated(record, { Admins: who('a'), AllowFullTableExternalDataAccess: true })
    ).rejects.toThrow(/cannot be added to a resource created without a boolean/);
    expect(puts).toEqual([]);
  });

  it('drops its own entry when IAM lost the role, but not one it did not add', async () => {
    const record = await created({ Admins: who('a') });
    missing.add(role('a'));
    const next = await updated(record, { Admins: who('b') });
    expect(admins()).toEqual(['human', 'b']);
    expect(ownership(next).all).toEqual({ Admins: [role('b')] });
    missing = new Set([role('human')]);
    await expect(updated(next, { Admins: who('b', 'c') })).rejects.toThrow(/did not add that entry/);
  });
});

describe('who owns an entry over several writes', () => {
  it('two stacked rollbacks take back what each deploy added', async () => {
    const one = await created({ Admins: who('a') });
    const two = await updated(one, { Admins: who('a', 'b') });
    const three = await updated(two, { Admins: who('a', 'b', 'c') });
    const back = await rolledBack(three, two);
    expect(admins()).toEqual(['human', 'a', 'b']);
    const first = await rolledBack(back, one);
    expect(admins()).toEqual(['human', 'a']);
    await destroyed(first);
    expect(admins()).toEqual(['human']);
  });

  it('a rollback leaves an entry an older deploy added and dropped', async () => {
    const one = await created({ Admins: who('a') });
    const two = await updated(one, { Admins: who('b') });
    await rolledBack(await updated(two, { Admins: who('c') }), two);
    expect(admins()).toEqual(['human', 'a', 'b']);
  });

  it('replaying a failed update keeps what the deploy before it added', async () => {
    const record = await created({ Admins: who('a') });
    await updated(record, record.properties, { replayingState: true });
    expect(admins()).toEqual(['human', 'a']);
  });

  it('a rollback does not bring back an administrator somebody removed, and says so', async () => {
    const one = await created({ Admins: who('a') });
    console_.remove('a');
    const two = await updated(one, { Admins: who('b') });
    mockWarn.mockReset();
    await rolledBack(two, one);
    expect(admins()).toEqual(['human']);
    expect(warned()).toContain(`Admins: ${role('a')} (missing)`);
  });

  it('a rollback restores the scalars the update changed and no other', async () => {
    const parameters = { SET_CONTEXT: 'FALSE', CROSS_ACCOUNT_VERSION: '3' };
    const bag = { Parameters: parameters, AllowFullTableExternalDataAccess: true };
    const one = await created(bag);
    const two = await updated(one, {
      Parameters: { ...parameters, SET_CONTEXT: 'TRUE' },
      AllowFullTableExternalDataAccess: true,
    });
    live = {
      ...live,
      AllowFullTableExternalDataAccess: false,
      Parameters: { ...(live['Parameters'] as object), CROSS_ACCOUNT_VERSION: '5' },
    };
    await rolledBack(two, one);
    expect(live).toMatchObject({
      AllowFullTableExternalDataAccess: false,
      Parameters: { SET_CONTEXT: 'FALSE', CROSS_ACCOUNT_VERSION: '5' },
    });
  });

  const failReads = (count: number) => {
    const respond = mockSend.getMockImplementation()!;
    let left = count;
    mockSend.mockImplementation(async (command: { constructor: { name: string } }) => {
      if (command.constructor.name === 'GetDataLakeSettingsCommand' && puts.length === 1 && left-- > 0) {
        throw awsError('InternalServiceException', 'try later', 500);
      }
      return respond(command);
    });
  };
  it('six transient reads after the put do not fail the create', async () => {
    failReads(6);
    await created({ Admins: who('a') });
    expect(admins()).toEqual(['human', 'a']);
  });
  it('the last read error is reported as itself', async () => {
    failReads(12);
    await expect(created({ Admins: who('a') })).rejects.toThrow(/InternalServiceException/);
  });
  it('a lost race after one transient answer is reported as another writer', async () => {
    putErrors = [awsError('InternalServiceException', 'x', 500)];
    afterPut = () => { live = { ...live, DataLakeAdmins: who('human') }; };
    await expect(created({ Admins: who('a') })).rejects.toThrow(/another writer kept changing/);
  });
  it('an entry built from a secret is no drift', async () => {
    const properties = { Admins: [{ DataLakePrincipalIdentifier: '{{resolve:secretsmanager:x}}' }] };
    expect(await provider().readCurrentState(`${ACCOUNT}|u`, 'S', TYPE, properties)).toEqual(properties);
  });
  it('an update keeps the untracked note', async () => {
    const mask = { maskSecrets: (s: string) => s.replaceAll('s3cret', '***') };
    const made = await provider().create('S', TYPE, { Admins: who('s3cret') }, mask as never);
    const r = recordOf({ Admins: [] }, made);
    const two = await updated(r, { Admins: who('b') });
    mockWarn.mockReset();
    await destroyed(two);
    expect(warned()).toContain('may still be there');
  });
  it('an update stops at a deleted role that a foreign list names too', async () => {
    const r = await created({ Admins: who('a') });
    live = { ...live, ReadOnlyAdmins: who('a') };
    missing.add(role('a'));
    await expect(updated(r, { Admins: who('b') })).rejects.toThrow(/did not add that entry/);
  });
  it('filtering handed to a sibling stays on', async () => {
    const list = (id: string) => [{ DataLakePrincipalIdentifier: id }];
    const x = await created({ AllowExternalDataFiltering: true, ExternalDataFilteringAllowList: list('444455556666') }, 'X');
    const records = { X: x, New: await created({ AllowExternalDataFiltering: true }, 'New') };
    await withStackRecords(
      deployStackRecordsView(records, records, new Set(['X']), () => false, undefined, () => true),
      () => destroyed(x, 'X')
    );
    expect(live['AllowExternalDataFiltering']).toBe(true);
    expect(records.New.attributes).toMatchObject({ UniqueId: 'main' });
    expect(records.New.attributes).toHaveProperty([LAST_WRITE_KEY]);
  });

  const FULL = 'AllowFullTableExternalDataAccess';
  const setFull = (on: boolean) => {
    live = { ...live, [FULL]: on };
  };
  it.each([
    ['an operator had turned it off', true, () => setFull(false), false, false],
    ['the update turned it off', true, () => {}, false, true],
    ['another stack had turned it on', false, () => setFull(true), true, true],
    ['the update turned it on', false, () => {}, true, false],
  ] as const)('a rollback of a boolean: %s', async (_name, before, meanwhile, after, expected) => {
    const one = await created({ [FULL]: before });
    meanwhile();
    const two = await updated(one, { [FULL]: after });
    mockWarn.mockReset();
    await rolledBack(two, one);
    expect(live[FULL]).toBe(expected);
    if (expected !== before) expect(warned()).toContain(`${FULL} (another value)`);
  });

  it('a rollback leaves a boolean somebody changed after the update', async () => {
    const one = await created({ [FULL]: false });
    const two = await updated(one, { [FULL]: true });
    const three = await updated(two, { [FULL]: false });
    setFull(true);
    puts = [];
    await rolledBack(three, two);
    expect(puts).toEqual([]);
  });

  it('replaying a failed update leaves the boolean the deploy before it changed', async () => {
    setFull(true);
    const one = await created({ [FULL]: false });
    await updated(one, one.properties, { replayingState: true });
    expect(live[FULL]).toBe(false);
  });

  it('a rollback leaves a Parameter that somebody had set to the same value', async () => {
    const one = await created({ Parameters: { SET_CONTEXT: 'FALSE' } });
    live = { ...live, Parameters: { ...(live['Parameters'] as object), SET_CONTEXT: 'TRUE' } };
    const two = await updated(one, { Parameters: { SET_CONTEXT: 'TRUE' } });
    await rolledBack(two, one);
    expect(live['Parameters']).toMatchObject({ SET_CONTEXT: 'TRUE' });
  });

  it('a rollback restores the boolean of somebody else without claiming it', async () => {
    setFull(true);
    const one = await created({ [FULL]: true });
    const back = await rolledBack(await updated(one, { [FULL]: false }), one);
    expect(live[FULL]).toBe(true);
    await destroyed(back);
    expect(live[FULL]).toBe(true);
  });

  it('a rollback restores its own boolean and keeps it as its own', async () => {
    const one = await created({ [FULL]: true });
    const back = await rolledBack(await updated(one, { [FULL]: false }), one);
    expect(live[FULL]).toBe(true);
    await destroyed(back);
    expect(live[FULL]).toBe(false);
  });

  it('a boolean this resource holds off is not its own when somebody turns it on', async () => {
    const two = await updated(await created({ [FULL]: true }), { [FULL]: false });
    setFull(true);
    const three = await updated(two, { [FULL]: true });
    expect(warned()).toContain(`already on: ${FULL}`);
    await destroyed(three);
    expect(live[FULL]).toBe(true);
  });

  it('a failed write leaves a boolean somebody changed after it', async () => {
    afterPut = () => {
      afterPut = undefined;
      setFull(false);
    };
    denyReadAfterPut();
    await expect(created({ [FULL]: true, Admins: who('a') })).rejects.toThrow(/AccessDenied/);
    expect(live[FULL]).toBe(false);
  });

  it('refuses to update in another Region', async () => {
    const record = await created({ Admins: who('a') });
    await expect(
      updated(record, { Admins: who('b') }, { expectedRegion: 'eu-west-1' })
    ).rejects.toThrow(/eu-west-1/);
  });

  it('a drift revert leaves what the last deploy added to its rollback', async () => {
    const one = await created({ Admins: who('a') });
    const two = await updated(one, { Admins: who('a', 'b') });
    console_.remove('a');
    const back = await updated(two, two.properties, { desiredFromAwsReadback: true });
    const fixed = { ...two, attributes: { ...two.attributes, ...back.attributes } };
    await rolledBack(fixed, one);
    expect(admins()).toEqual(['human', 'a']);
  });

  it('a rollback keeps the last allowed account while the template filters', async () => {
    const account = (id: string) => ({ DataLakePrincipalIdentifier: id });
    const bag = (...ids: string[]) => ({
      AllowExternalDataFiltering: true,
      ExternalDataFilteringAllowList: ids.map(account),
    });
    const one = await created(bag('123456789012'));
    const two = await updated(one, bag('123456789012', '444455556666'));
    live = { ...live, ExternalDataFilteringAllowList: [account('444455556666')] };
    await rolledBack(two, one);
    expect(live).toMatchObject(bag('444455556666'));
  });

  it('a rollback of a write whose answer was lost restores the parameter', async () => {
    const one = await created({ Parameters: { SET_CONTEXT: 'FALSE' } });
    const respond = mockSend.getMockImplementation()!;
    let lost = false;
    mockSend.mockImplementation(async (command: { constructor: { name: string } }) => {
      const out = await respond(command);
      if (command.constructor.name === 'PutDataLakeSettingsCommand' && !lost) {
        lost = true;
        throw awsError('InternalServiceException', 'x', 500);
      }
      return out;
    });
    const two = await updated(one, { Parameters: { SET_CONTEXT: 'TRUE' } });
    await rolledBack(two, one);
    expect(live['Parameters']).toMatchObject({ SET_CONTEXT: 'FALSE' });
  });
  it('a rollback leaves a parameter somebody changed after the update', async () => {
    const one = await created({ Parameters: { SET_CONTEXT: 'FALSE' } });
    const two = await updated(one, { Parameters: { SET_CONTEXT: 'TRUE' } });
    live = { ...live, Parameters: { ...(live['Parameters'] as object), SET_CONTEXT: 'OTHER' } };
    mockWarn.mockReset();
    await rolledBack(two, one);
    expect(live['Parameters']).toMatchObject({ SET_CONTEXT: 'OTHER' });
    expect(warned()).toContain('Parameters.SET_CONTEXT');
  });
  it('a rollback leaves on a boolean a sibling declares and the restored template does not', async () => {
    const OTHER = 'AllowExternalDataFiltering';
    const one = await created({ [OTHER]: false });
    const two = await updated(one, { [OTHER]: false, [FULL]: true });
    const records = { S: two, New: await created({ [FULL]: true }, 'New') };
    await withStackRecords(
      deployStackRecordsView(records, records, new Set(), () => false, undefined, () => true),
      () => updated(two, one.properties, { replayingState: true })
    );
    expect(live[FULL]).toBe(true);
  });
  it('a failed update puts the boolean and parameter back', async () => {
    const one = await created({ [FULL]: false, Parameters: { SET_CONTEXT: 'FALSE' } });
    denyReadAfterPut();
    await expect(updated(one, { [FULL]: true, Parameters: { SET_CONTEXT: 'TRUE' } })).rejects.toThrow(/AccessDenied/);
    expect(live).toMatchObject({ [FULL]: false, Parameters: { SET_CONTEXT: 'FALSE' } });
  });

  it('reverting a failed update leaves a boolean an operator had turned off', async () => {
    const one = await created({ [FULL]: false });
    const two = await updated(one, { [FULL]: true });
    setFull(false);
    mockWarn.mockReset();
    await provider().update(
      'S',
      two.physicalId,
      TYPE,
      two.properties,
      { [FULL]: false },
      { recordedAttributes: two.attributes, replayingState: true, previousIsAttempted: true } as never
    );
    expect(live[FULL]).toBe(false);
    expect(warned()).toContain(`${FULL} (another value)`);
  });

  /** Refuses the next put as a conflict with a writer that makes `change`. */
  const conflictWith = (change: () => void) => {
    const respond = mockSend.getMockImplementation()!;
    let done = false;
    mockSend.mockImplementation(async (command: { constructor: { name: string } }) => {
      if (command.constructor.name === 'PutDataLakeSettingsCommand' && !done) {
        done = true;
        change();
        throw conflict();
      }
      return respond(command);
    });
  };

  it('a retried rollback leaves a Parameter somebody changed during the conflict', async () => {
    const one = await created({ Parameters: { SET_CONTEXT: 'FALSE' } });
    const two = await updated(one, { Parameters: { SET_CONTEXT: 'TRUE' } });
    conflictWith(() => {
      live = { ...live, Parameters: { ...(live['Parameters'] as object), SET_CONTEXT: 'OTHER' } };
    });
    await rolledBack(two, one);
    expect(live['Parameters']).toMatchObject({ SET_CONTEXT: 'OTHER' });
  });

  it('a retried rollback leaves off what somebody turned on and off again', async () => {
    const one = await created({ [FULL]: true, Admins: who('a') });
    const two = await updated(one, { [FULL]: false, Admins: who('a', 'b') });
    setFull(true);
    conflictWith(() => setFull(false));
    await rolledBack(two, one);
    expect(live[FULL]).toBe(false);
  });

  it('a rollback that fails undoes only the scalars it wrote', async () => {
    const one = await created({ Admins: who('a'), Parameters: { SET_CONTEXT: 'FALSE' } });
    const two = await updated(one, { Admins: who('a', 'b'), Parameters: { SET_CONTEXT: 'TRUE' } });
    conflictWith(() => {
      live = { ...live, Parameters: { ...(live['Parameters'] as object), SET_CONTEXT: 'FALSE' } };
    });
    puts = [];
    denyReadAfterPut();
    await expect(rolledBack(two, one)).rejects.toThrow(/AccessDenied/);
    expect(live['Parameters']).toMatchObject({ SET_CONTEXT: 'FALSE' });
  });

  it('a rollback leaves the filtering on that a sibling declares', async () => {
    const accounts = [{ DataLakePrincipalIdentifier: '123456789012' }];
    const one = await created({ AllowExternalDataFiltering: false });
    const two = await updated(one, {
      AllowExternalDataFiltering: true,
      ExternalDataFilteringAllowList: accounts,
    });
    const records = { S: two, New: await created({ AllowExternalDataFiltering: true }, 'New') };
    await withStackRecords(
      deployStackRecordsView(records, records, new Set(), () => false, undefined, () => true),
      () => updated(two, one.properties, { replayingState: true })
    );
    expect(live['AllowExternalDataFiltering']).toBe(true);
  });

  it('reverting a failed update takes back nothing an older deploy added', async () => {
    const one = await created({ Admins: who('a', 'x') });
    await provider().update('S', one.physicalId, TYPE, { Admins: who('a') }, { Admins: who('b') }, {
      recordedAttributes: one.attributes,
      replayingState: true,
      previousIsAttempted: true,
    } as never);
    expect(admins()).toEqual(['human', 'a', 'x']);
  });

  it('a rollback leaves the filtering on that a sibling declares and an older deploy added', async () => {
    const accounts = (...ids: string[]) => ({
      ExternalDataFilteringAllowList: ids.map((id) => ({ DataLakePrincipalIdentifier: id })),
    });
    const zero = await created({
      AllowExternalDataFiltering: true,
      ...accounts('123456789012'),
    });
    const one = await updated(zero, accounts('123456789012'));
    const two = await updated(one, accounts('123456789012', '444455556666'));
    const records = { S: two, New: await created({ AllowExternalDataFiltering: true }, 'New') };
    live = { ...live, ...accounts('444455556666') };
    await withStackRecords(
      deployStackRecordsView(records, records, new Set(), () => false, undefined, () => true),
      () => updated(two, one.properties, { replayingState: true })
    );
    expect(live['AllowExternalDataFiltering']).toBe(true);
  });

  it('a failed write puts back the value from just before it, not from the first read', async () => {
    live = { ...live, [FULL]: false };
    const one = await created({ Parameters: { SET_CONTEXT: 'TRUE' } });
    conflictWith(() => {
      live = { ...live, Parameters: { ...(live['Parameters'] as object), SET_CONTEXT: 'OTHER' } };
    });
    denyReadAfterPut();
    await expect(
      updated(one, { Admins: who('b'), Parameters: { SET_CONTEXT: 'TRUE' } })
    ).rejects.toThrow(/AccessDenied/);
    expect(live['Parameters']).toMatchObject({ SET_CONTEXT: 'OTHER' });
  });

  it('gives up an entry that somebody removed right after the write', async () => {
    const one = await created({ Admins: who('a') });
    afterPut = () => {
      afterPut = undefined;
      console_.remove('a');
    };
    const two = await updated(one, { Admins: who('b') });
    console_.add('a');
    const three = await updated(two, { Admins: who('a', 'b') });
    await destroyed(three);
    expect(admins()).toEqual(['human', 'a']);
  });

  it('warns about a boolean it turned off that came on during a conflict', async () => {
    conflictWith(() => setFull(true));
    await created({ [FULL]: false, Admins: who('a') });
    expect(live[FULL]).toBe(false);
    expect(warned()).toContain(`turned off ${FULL}`);
  });

  it('a lost answer then a denied read puts the Parameter back', async () => {
    denyReadAfterPut(1, awsError('InternalServiceException', 'x', 500));
    await expect(created({ Parameters: { SET_CONTEXT: 'FALSE' } })).rejects.toThrow(/AccessDenied/);
    expect(live['Parameters']).toMatchObject({ SET_CONTEXT: 'TRUE' });
  });
  it('a delete hands over nothing removed after its write', async () => {
    const x = await created({ Admins: who('a', 'b') }, 'X');
    const records = { X: x, New: await created({ Admins: who('a') }, 'New') };
    afterPut = () => { afterPut = undefined; console_.remove('a'); };
    await withStackRecords(
      deployStackRecordsView(records, records, new Set(['X']), () => false, undefined, () => true),
      () => destroyed(x, 'X')
    );
    console_.add('a');
    await destroyed(records.New, 'New');
    expect(admins()).toEqual(['human', 'a']);
  });
  it('a rollback whose write was overwritten takes the entry back again', async () => {
    const one = await created({ Admins: who('a') });
    const two = await updated(one, { Admins: who('a', 'b') });
    afterPut = () => { afterPut = undefined; console_.add('b'); };
    await rolledBack(two, one);
    expect(admins()).toEqual(['human', 'a']);
  });
  it('the undo leaves a Parameter changed and changed back during its own conflict', async () => {
    const setP = (v: string) => { live = { ...live, Parameters: { ...(live['Parameters'] as object), SET_CONTEXT: v } }; };
    afterPut = () => { afterPut = undefined; setP('OTHER'); };
    putErrors = [undefined, conflict()];
    const respond = mockSend.getMockImplementation()!;
    mockSend.mockImplementation(async (c: { constructor: { name: string } }) => {
      const had = putErrors.length;
      try { return await respond(c); } catch (e) { if (had === 1) setP('FALSE'); throw e; }
    });
    denyReadAfterPut();
    await expect(created({ Admins: who('a'), Parameters: { SET_CONTEXT: 'FALSE' } })).rejects.toThrow(/AccessDenied/);
    expect(live['Parameters']).toMatchObject({ SET_CONTEXT: 'FALSE' });
  });
  it('a retried rollback keeps an entry removed and added again during two conflicts', async () => {
    const one = await created({ Admins: who('a') });
    const two = await updated(one, { Admins: who('a', 'b', 'c') });
    const respond = mockSend.getMockImplementation()!;
    const steps = [() => console_.remove('b'), () => console_.add('b')];
    mockSend.mockImplementation(async (c: { constructor: { name: string } }) => {
      if (c.constructor.name === 'PutDataLakeSettingsCommand' && steps.length > 0) {
        steps.shift()!();
        throw conflict();
      }
      return respond(c);
    });
    await rolledBack(two, one);
    expect(admins()).toEqual(['human', 'a', 'b']);
  });

  it('a rollback hands over nothing removed after its write', async () => {
    const one = await created({ Admins: who('a') });
    const two = await updated(one, { Admins: who('a', 'b', 'c') });
    const records = { S: two, New: await created({ Admins: who('b') }, 'New') };
    afterPut = () => {
      afterPut = undefined;
      console_.remove('b');
    };
    await withStackRecords(
      deployStackRecordsView(records, records, new Set(), () => false, undefined, () => true),
      () => updated(two, one.properties, { replayingState: true })
    );
    console_.add('b');
    await destroyed(records.New, 'New');
    expect(admins()).toEqual(['human', 'a', 'b']);
  });

  it('a delete keeps an entry removed and added again during two conflicts', async () => {
    const one = await created({ Admins: who('a', 'b') });
    conflictWith(() => console_.add('a'));
    conflictWith(() => console_.remove('a'));
    await destroyed(one);
    expect(admins()).toEqual(['human', 'a']);
  });

  it('a retried delete hands over nothing somebody added during the conflict', async () => {
    const x = await created({ Admins: who('a', 'b') }, 'X');
    const records = { X: x, New: await created({ Admins: who('a') }, 'New') };
    console_.remove('a');
    conflictWith(() => console_.add('a'));
    await withStackRecords(
      deployStackRecordsView(records, records, new Set(['X']), () => false, undefined, () => true),
      () => destroyed(x, 'X')
    );
    await destroyed(records.New, 'New');
    expect(admins()).toEqual(['human', 'a']);
  });

  it('a retried delete stops at a deleted role somebody added during the conflict', async () => {
    const one = await created({ Admins: who('a', 'b') });
    console_.remove('a');
    conflictWith(() => {
      console_.add('a');
      missing.add(role('a'));
    });
    await expect(destroyed(one)).rejects.toThrow(/did not add that entry/);
  });

  it('a retried delete keeps an entry somebody added during the conflict', async () => {
    const one = await created({ Admins: who('a', 'b') });
    console_.remove('a');
    conflictWith(() => console_.add('a'));
    await destroyed(one);
    expect(admins()).toEqual(['human', 'a']);
  });

  it('a retried rollback hands over only what is still in the settings', async () => {
    const one = await created({ Admins: who('a') });
    const two = await updated(one, { Admins: who('a', 'b', 'c') });
    const records = { S: two, New: await created({ Admins: who('b') }, 'New') };
    conflictWith(() => console_.remove('b'));
    await withStackRecords(
      deployStackRecordsView(records, records, new Set(), () => false, undefined, () => true),
      () => updated(two, one.properties, { replayingState: true })
    );
    console_.add('b');
    await destroyed(records.New, 'New');
    expect(admins()).toEqual(['human', 'a', 'b']);
  });

  it('says that an update adds again what somebody removed', async () => {
    const one = await created({ Admins: who('a') });
    console_.remove('a');
    await updated(one, { Admins: who('a', 'b') });
    expect(admins()).toEqual(['human', 'a', 'b']);
    expect(warned()).toContain(`added again Admins: ${role('a')},`);
  });

  it('an entry somebody removed and added again is theirs', async () => {
    const one = await created({ Admins: who('a', 'x') });
    const two = await updated(one, { Admins: who('x') });
    console_.remove('a');
    const three = await updated(two, { Admins: who('x', 'y') });
    console_.add('a');
    const four = await updated(three, { Admins: who('a', 'x', 'y') });
    expect(warned()).toContain(`already had Admins: ${role('a')}`);
    await destroyed(four);
    expect(admins()).toEqual(['human', 'a']);
  });

  it('an update run again after a crash before the state write warns', async () => {
    const record = await created({ Admins: who('a') });
    await updated(record, { Admins: who('a', 'b') });
    mockWarn.mockReset();
    const again = await updated(record, { Admins: who('a', 'b') });
    expect(warned()).toContain(`already had Admins: ${role('b')}`);
    expect(ownership(again).all).toEqual({ Admins: [role('a')] });
  });

  it('a failed update takes back only what it added', async () => {
    const record = await created({ Admins: who('a') });
    denyReadAfterPut();
    await expect(updated(record, { Admins: who('a', 'b') })).rejects.toThrow(/AccessDenied/);
    expect(admins()).toEqual(['human', 'a']);
  });

  it('a failed write takes the entry back when its answer was lost, through a conflict', async () => {
    denyReadAfterPut(1, awsError('InternalServiceException', 'x', 500));
    await expect(created({ Admins: who('a') })).rejects.toThrow(/AccessDenied/);
    expect(admins()).toEqual(['human']);
    putErrors = [undefined, conflict()];
    denyReadAfterPut();
    await expect(created({ Admins: who('b') })).rejects.toThrow(/AccessDenied/);
    expect(admins()).toEqual(['human']);
  });

  it('a failed write leaves a scalar somebody changed after it', async () => {
    afterPut = () => {
      afterPut = undefined;
      live = { ...live, Parameters: { ...(live['Parameters'] as object), SET_CONTEXT: 'OTHER' } };
    };
    denyReadAfterPut();
    await expect(created({ Parameters: { SET_CONTEXT: 'FALSE' } })).rejects.toThrow(/AccessDenied/);
    expect(live['Parameters']).toMatchObject({ SET_CONTEXT: 'OTHER' });
  });

  it('waits before the read that ends the loop, so a concurrent write shows', async () => {
    const made = provider();
    const waits: number[] = [];
    made.writeLoop.sleep = async (ms) => {
      waits.push(ms);
    };
    await made.create('S', TYPE, { Admins: who('a') });
    expect(waits).toHaveLength(1);
    expect(waits[0]).toBeGreaterThanOrEqual(1000);
  });

  it('says when it turns off what this resource had not turned on', async () => {
    live = { ...live, AllowFullTableExternalDataAccess: true };
    await created({ AllowFullTableExternalDataAccess: false });
    expect(live['AllowFullTableExternalDataAccess']).toBe(false);
    expect(warned()).toContain('turned off AllowFullTableExternalDataAccess');
  });

  it('leaves on a boolean it had turned off and somebody turned on', async () => {
    const one = await created({ AllowFullTableExternalDataAccess: true });
    const two = await updated(one, { AllowFullTableExternalDataAccess: false });
    live = { ...live, AllowFullTableExternalDataAccess: true };
    await destroyed(two);
    expect(live['AllowFullTableExternalDataAccess']).toBe(true);
  });

  it('tells two permission sets of one principal apart', async () => {
    const select = [{ ...IAP[0], Permissions: ['SELECT'] }];
    const record = await created({ CreateTableDefaultPermissions: select });
    expect(live['CreateTableDefaultPermissions']).toEqual([...IAP, ...select]);
    await destroyed(record);
    expect(live['CreateTableDefaultPermissions']).toEqual(IAP);
  });
});

describe('delete', () => {
  it('stops at a deleted role it did not add, in any list', async () => {
    const record = await created({ Admins: who('a') });
    missing.add(role('human'));
    await expect(destroyed(record)).rejects.toThrow(/did not add that entry/);
    expect(admins()).toEqual(['human', 'a']);
    missing = new Set([role('a')]);
    live = { ...live, ReadOnlyAdmins: who('a') };
    await expect(destroyed(record)).rejects.toThrow(/did not add that entry/);
  });

  it('says that an entry built from a secret may be left', async () => {
    const properties = { Admins: who('s3cret') };
    const mask = (text: string) => text.replaceAll('s3cret', '***');
    const record = recordOf(
      { Admins: [{ DataLakePrincipalIdentifier: '{{resolve:secretsmanager:x}}' }] },
      await provider().create('S', TYPE, properties, { maskSecrets: mask } as never)
    );
    expect(warned()).toContain('an entry of Admins is built from a secret');
    expect(JSON.stringify(record.attributes)).not.toContain('s3cret');
    mockWarn.mockReset();
    expect(await destroyed(record)).toMatchObject({ outcome: 'deleted' });
    expect(warned()).toContain('may still be there');
  });

  it('removes what it added and leaves the rest', async () => {
    const before = structuredClone(live);
    const record = await created({ Admins: who('a'), AllowFullTableExternalDataAccess: true });
    expect(await destroyed(record)).toBeUndefined();
    expect(live).toEqual({ ...before, AllowFullTableExternalDataAccess: false });
  });

  it('keeps an entry that was there before, with a warning', async () => {
    await destroyed(await created({ Admins: who('human', 'a') }));
    expect(admins()).toEqual(['human']);
    expect(warned()).toContain(`left in the Region's settings: Admins: ${role('human')}`);
  });

  it.each([
    ['no ownership record', {}],
    ['an unreadable one', { [ADDED_SETTINGS_KEY]: '***' }],
    ['one of another shape', { [ADDED_SETTINGS_KEY]: '[]' }],
  ])('removes nothing with %s', async (_name, attributes) => {
    const record = await created({ Admins: who('a') });
    await destroyed({ ...record, attributes } as ResourceState);
    expect(admins()).toEqual(['human', 'a']);
    expect(warned()).toContain('no record of who added them');
  });

  it('two stacks that name one principal: the one that added it removes it', async () => {
    const one = await created({ Admins: who('a') });
    const two = await created({ Admins: who('a') });
    await destroyed(two);
    expect(admins()).toEqual(['human', 'a']);
    await destroyed(one);
    expect(admins()).toEqual(['human']);
  });

  it('the other order: the second stack finds nothing to remove', async () => {
    const one = await created({ Admins: who('a') });
    const two = await created({ Admins: who('a') });
    await destroyed(one);
    expect(admins()).toEqual(['human']);
    puts = [];
    await destroyed(two);
    expect(puts).toEqual([]);
  });

  it('turns its own filtering off when the last allowed account goes', async () => {
    const properties = {
      AllowExternalDataFiltering: true,
      ExternalDataFilteringAllowList: [{ DataLakePrincipalIdentifier: '444455556666' }],
    };
    await destroyed(await created(properties));
    expect(live).toMatchObject({
      AllowExternalDataFiltering: false,
      ExternalDataFilteringAllowList: [],
    });
  });

  it("keeps the last allowed account while somebody else's filtering is on", async () => {
    const list = [{ DataLakePrincipalIdentifier: '444455556666' }];
    const record = await created({ Admins: who('a'), ExternalDataFilteringAllowList: list });
    live = { ...live, AllowExternalDataFiltering: true };
    expect(await destroyed(record)).toMatchObject({ outcome: 'deleted' });
    expect(live['ExternalDataFilteringAllowList']).toEqual(list);
    expect(admins()).toEqual(['human']);
  });

  it('refuses to run in another Region', async () => {
    const record = await created({ Admins: who('a') });
    await expect(
      provider().delete('S', record.physicalId, TYPE, record.properties, {
        expectedRegion: 'eu-west-1',
      } as never)
    ).rejects.toThrow(/eu-west-1/);
  });
});

describe('two resources of one stack', () => {
  it('a renamed construct keeps the administrator and takes over the ownership', async () => {
    const old = await created({ Admins: who('a') }, 'Old');
    const fresh = await created({ Admins: who('a') }, 'New');
    const records = { Old: old, New: fresh };
    await withStackRecords(
      deployStackRecordsView(records, records, new Set(['Old']), () => false, undefined, () => true),
      () => destroyed(old, 'Old')
    );
    expect(admins()).toEqual(['human', 'a']);
    expect(ownership(records.New).all).toEqual({ Admins: [role('a')] });
    await destroyed(records.New, 'New');
    expect(admins()).toEqual(['human']);
  });

  it("says so when another stack's record cannot take the administrator over", async () => {
    const old = await created({ Admins: who('a') }, 'Old');
    const fresh = await created({ Admins: who('a') }, 'New');
    const view = deployStackRecordsView({ Old: old }, { Old: old }, new Set(['Old']));
    await withStackRecords({ ...view, survivors: () => [['P~C/New', fresh]] }, () => destroyed(old, 'Old'));
    expect(admins()).toEqual(['human', 'a']);
    expect(warned()).toMatch(/P~C\/New declares settings Old had added.*Remove them by hand/s);
  });

  it('a rollback leaves what another resource declares and hands it over', async () => {
    const one = await created({ Admins: who('a') });
    const two = await updated(one, { Admins: who('a', 'b') });
    const records = { S: two, New: await created({ Admins: who('b') }, 'New') };
    await withStackRecords(
      deployStackRecordsView(records, records, new Set(), () => false, undefined, () => true),
      () => updated(two, one.properties, { replayingState: true })
    );
    expect(admins()).toEqual(['human', 'a', 'b']);
    expect(ownership(records.New).all).toEqual({ Admins: [role('b')] });
  });

  it('does not hand over an entry that is no longer in the settings', async () => {
    const x = await created({ Admins: who('a') }, 'X');
    const records = { X: x, New: await created({ Admins: who('a') }, 'New') };
    console_.remove('a');
    await withStackRecords(
      deployStackRecordsView(records, records, new Set(['X']), () => false, undefined, () => true),
      () => destroyed(x, 'X')
    );
    console_.add('a');
    await destroyed(records.New, 'New');
    expect(admins()).toEqual(['human', 'a']);
  });

  it('two removed resources both hand over to the one that stays', async () => {
    const x = await created({ Admins: who('a') }, 'X');
    const y = await updated(await created({ Admins: who('b') }, 'Y'), { Admins: who('q') });
    const records = { X: x, Y: y, New: await created({ Admins: who('a', 'b') }, 'New') };
    await withStackRecords(
      deployStackRecordsView(records, records, new Set(['X', 'Y']), () => false, undefined, () => true),
      () => Promise.all([destroyed(x, 'X'), destroyed(y, 'Y')])
    );
    // Y had dropped `b`, which New declares.
    expect(ownership(records.New).all).toEqual({ Admins: [role('a'), role('b')] });
    expect(admins()).toEqual(['human', 'a', 'b']);
  });

  it('a whole destroy removes the entry with either order', async () => {
    const old = await created({ Admins: who('a') }, 'Old');
    const fresh = await created({ Admins: who('a') }, 'New');
    await withStackRecords(destroyStackRecordsView({}), async () => {
      await destroyed(fresh, 'New');
      await destroyed(old, 'Old');
    });
    expect(admins()).toEqual(['human']);
  });
});

describe('drift, attributes and import', () => {
  it('reads back only what the record declares, without the ownership record', async () => {
    const properties = {
      Admins: who('a'),
      AllowFullTableExternalDataAccess: false,
      Parameters: { SET_CONTEXT: 'TRUE' },
      CreateTableDefaultPermissions: [],
    };
    const record = await created(properties);
    const read = () => provider().readCurrentState(record.physicalId, 'S', TYPE, properties);
    expect(await read()).toEqual(properties);
    live = { ...live, DataLakeAdmins: who('human') };
    expect(await read()).toEqual({ ...properties, Admins: [] });
  });

  it('serves the CloudFormation attributes and not the ownership record', async () => {
    const at = (name: string) => provider().getAttribute(`${ACCOUNT}|main`, TYPE, name);
    expect(await at('CatalogId')).toBe(ACCOUNT);
    expect(await at('UniqueId')).toBe('main');
    expect(await at(ADDED_SETTINGS_KEY)).toBeUndefined();
  });

  it.each([
    [ACCOUNT, {}, /^123456789012\|[0-9a-f-]{36}$/],
    [ACCOUNT, { AllowExternalDataFiltering: true }, /^123456789012\|main$/],
    [`${ACCOUNT}|main`, {}, /^123456789012\|main$/],
  ])('imports %s without claiming its entries', async (knownPhysicalId, properties, id) => {
    const result = await provider().import({
      logicalId: 'S',
      resourceType: TYPE,
      properties,
      knownPhysicalId,
    } as never);
    expect(result!.physicalId).toMatch(id);
    expect(result!.attributes).not.toHaveProperty([ADDED_SETTINGS_KEY]);
  });
});

/** What a deploy's records look like to the providers it runs. */
const inDeploy = <T>(records: Record<string, ResourceState>, run: () => Promise<T>, deleting: string[] = []) =>
  withStackRecords(
    deployStackRecordsView(records, records, new Set(deleting), () => false, undefined, () => true),
    run
  );
const grant = (name: string, ...permissions: string[]) => ({
  Principal: { DataLakePrincipalIdentifier: role(name) },
  Permissions: permissions,
});

describe('reverting an update that was refused before any write', () => {
  it.each([true, 'marks-lost'])('settles a refused mode change (%s)', async (previousIsAttempted) => {
    const record = await created({ Admins: who('a') });
    const attempted = { Admins: who('a'), MutationType: 'REPLACE' };
    await expect(updated(record, attempted)).rejects.toThrow(/MutationType cannot change/);
    const writes = puts.length;
    const back = await updated({ ...record, properties: attempted }, record.properties, {
      replayingState: true,
      previousIsAttempted,
    });
    expect(puts).toHaveLength(writes);
    expect(back.physicalId).toBe(record.physicalId);
    expect(back.attributes).toEqual(record.attributes);
  });

  it('restores a boolean that an imported record had under a UUID id', async () => {
    live = { ...live, AllowFullTableExternalDataAccess: true };
    const before = recordOf(
      { Admins: who('human'), AllowFullTableExternalDataAccess: true },
      { physicalId: `${ACCOUNT}|11111111-2222-4333-8444-555555555555` }
    );
    const after = await updated(before, { Admins: who('human') });
    await rolledBack(after, before);
    expect(live['AllowFullTableExternalDataAccess']).toBe(true);
    await expect(updated(after, before.properties)).rejects.toThrow(/cannot be added/);
  });
});

describe('a principal named only in default permissions', () => {
  it('is the template\'s own, so a role IAM just created is retried', async () => {
    missing.add(role('new'));
    const error = await created({ CreateTableDefaultPermissions: [grant('new', 'SELECT')] }).catch(
      (e: Error) => e
    );
    expect(isRetryableTransientError(error, retryClassificationText(error))).toBe(true);
  });

  it('is cdkd\'s own entry to drop once IAM lost the role, but not a longer name', async () => {
    const first = { CreateTableDefaultPermissions: [grant('gone', 'SELECT', 'ALTER'), grant('gone-2', 'SELECT')] };
    const record = await updated(await created(first), { Admins: who('a') });
    missing.add(role('gone'));
    const next = await updated(record, { Admins: who('a', 'b') });
    expect(live['CreateTableDefaultPermissions']).toEqual([...IAP, grant('gone-2', 'SELECT')]);
    expect(ownership(next).all['CreateTableDefaultPermissions']).toEqual([`${role('gone-2')}: SELECT`]);
    expect(warned()).toContain(`removing ${role('gone')}`);
  });
});

describe('a Parameter cdkd cannot put back', () => {
  it('a rollback names the one the reverted deploy wrote over, without a value', async () => {
    const record = await created({ Admins: who('a') });
    const after = await updated(record, { ...record.properties, Parameters: { CROSS_ACCOUNT_VERSION: '5' } });
    mockWarn.mockReset();
    await rolledBack(after, record);
    const line = mockWarn.mock.calls.map(String).find((text) => text.includes('the reverted deploy changed'));
    expect(line).toContain('Parameters.CROSS_ACCOUNT_VERSION');
    expect(line).not.toMatch(/[45]/);
  });

  it('a rollback says nothing about one the deploy found at that value', async () => {
    const record = await created({ Admins: who('a') });
    const after = await updated(record, { ...record.properties, Parameters: { CROSS_ACCOUNT_VERSION: '4' } });
    await rolledBack(after, record);
    expect(warned()).not.toContain('the reverted deploy changed');
  });

  it('a failed write names the new one it leaves', async () => {
    denyReadAfterPut();
    await expect(created({ Admins: who('a'), Parameters: { NEW_NAME: 'hush' } })).rejects.toThrow();
    expect(admins()).toEqual(['human']);
    expect(warned()).toContain('a failed write set Parameters.NEW_NAME');
    expect(warned()).not.toContain('hush');
  });
});

describe('secrets in messages and records', () => {
  // As the real masker: a short secret is replaced only where it is the whole value.
  const maskSecrets = (text: string) => (text === 'xyz' ? '***' : text);
  const secret = { DataLakePrincipalIdentifier: 'xyz' };

  it('masks a short secret in every list of entries', async () => {
    live = { ...live, DataLakeAdmins: [...who('human'), secret], TrustedResourceOwners: ['xyz'] };
    const properties = { Admins: [secret], TrustedResourceOwners: ['xyz'] };
    const run = { maskSecrets } as never;
    const made = await provider().create('S', TYPE, properties, run);
    await provider().update('S', made.physicalId, TYPE, {}, properties, {
      maskSecrets,
      recordedAttributes: made.attributes,
    } as never);
    await provider().delete('S', made.physicalId, TYPE, properties, {
      maskSecrets,
      recordedAttributes: made.attributes,
    } as never);
    live = { ...live, DataLakeAdmins: [] };
    await provider().update('S', made.physicalId, TYPE, properties, properties, {
      maskSecrets,
      replayingState: true,
    } as never);
    expect(mockWarn.mock.calls.length).toBeGreaterThanOrEqual(4);
    expect(warned()).not.toContain('xyz');
    expect(warned()).toContain('***');
  });

  it('neither records nor prints a permission entry built from a short secret', async () => {
    const properties = { CreateTableDefaultPermissions: [{ Principal: secret, Permissions: ['ALL'] }] };
    const made = await provider().create('S', TYPE, properties, { maskSecrets } as never);
    expect(JSON.stringify(made.attributes)).not.toContain('xyz');
    expect(warned()).toContain('built from a secret');
  });

  it('an entry recorded as the redaction mask is no drift', async () => {
    const properties = { Admins: [{ DataLakePrincipalIdentifier: '***' }, ...who('human')] };
    expect(await provider().readCurrentState(`${ACCOUNT}|main`, 'S', TYPE, properties)).toEqual(properties);
  });
});

describe('entries that several copies or resources declare', () => {
  it('a whole destroy takes out an administrator that had moved to a sibling, in either order', async () => {
    for (const order of [['A', 'B'], ['B', 'A']] as const) {
      const a = await created({ Admins: who('x') }, 'A');
      const b = await created({ Admins: who('x') }, 'B');
      const records: Record<string, ResourceState> = { A: await updated(a, { Admins: who('y') }), B: b };
      await withStackRecords(destroyStackRecordsView(records), async () => {
        for (const id of order) await destroyed(records[id]!, id);
      });
      expect(admins(), order.join()).toEqual(['human']);
    }
  });

  it('a deploy that removes both takes it out too', async () => {
    const b = await created({ Admins: who('x') }, 'B');
    const a = { ...b, properties: { Admins: who('y') } };
    const before = { A: a, B: { ...b, attributes: {} } };
    // The deploy has already deleted B, and dropped its record.
    const records = { A: a };
    await withStackRecords(
      deployStackRecordsView(records, before, new Set(['A', 'B']), () => false),
      () => destroyed(a, 'A')
    );
    expect(admins()).toEqual(['human']);
  });

  it('a destroy that retains the sibling leaves it', async () => {
    const made = await created({ Admins: who('x') }, 'A');
    const a = { ...made, properties: { Admins: who('y') } };
    const b = { ...made, attributes: {}, deletionPolicy: 'Retain' } as ResourceState;
    await withStackRecords(destroyStackRecordsView({ A: a, B: b }), () => destroyed(a, 'A'));
    expect(admins()).toEqual(['human', 'x']);
  });

  it.each([
    [['B', 'A']],
    [['A', 'B']],
  ])('two updates newly declared it; the rollback in order %s takes it out', async (order) => {
    const before = { A: await created({ Admins: who('a') }, 'A'), B: await created({ Admins: who('b') }, 'B') };
    const records: Record<string, ResourceState> = { ...before };
    const forward = { A: { Admins: who('a', 'x') }, B: { Admins: who('b', 'x') } };
    const run = async (id: 'A' | 'B', to: Settings, context: Settings = {}) => {
      const from = records[id]!;
      const result = await inDeploy(records, () =>
        provider().update(id, from.physicalId, TYPE, to, from.properties, {
          recordedAttributes: from.attributes,
          ...context,
        } as never)
      );
      records[id] = { ...from, properties: to, attributes: { ...from.attributes, ...result.attributes } };
    };
    await run('A', forward.A);
    await run('B', forward.B);
    expect(admins()).toEqual(['human', 'a', 'b', 'x']);
    for (const id of order as Array<'A' | 'B'>) {
      await run(id, before[id].properties, { replayingState: true });
    }
    expect(admins()).toEqual(['human', 'a', 'b']);
  });

  it('deleting the copy a rollback replaced keeps what the restored copy declares', async () => {
    const superseded = await created({ Admins: who('x', 'only-new') });
    const restored = await created({ Admins: who('x') });
    const records = { S: restored };
    await withStackRecords(replayStackRecordsView(records), () =>
      provider().delete('S', superseded.physicalId, TYPE, superseded.properties, {
        recordedAttributes: superseded.attributes,
        supersededCopy: true,
      } as never)
    );
    expect(admins()).toEqual(['human', 'x']);
    expect(ownership(records.S).all).toEqual({ Admins: [role('x')] });
  });

  it('the undo of a failed write leaves what a finished sibling declares, and hands it over', async () => {
    const declared = {
      Admins: who('x'),
      AllowFullTableExternalDataAccess: true,
      Parameters: { CROSS_ACCOUNT_VERSION: '5' },
    };
    const records: Record<string, ResourceState> = {};
    denyReadAfterPut();
    // The sibling finds the entry between this write and the read that fails.
    afterPut = () => {
      afterPut = undefined;
      records['Two'] = recordOf(declared, { physicalId: `${ACCOUNT}|main` });
    };
    await expect(
      inDeploy(records, () =>
        provider().create('One', TYPE, { ...declared, Admins: who('x', 'mine') })
      )
    ).rejects.toThrow();
    expect(admins()).toEqual(['human', 'x']);
    expect(live).toMatchObject({
      AllowFullTableExternalDataAccess: true,
      Parameters: { CROSS_ACCOUNT_VERSION: '5' },
    });
    expect(ownership(records['Two']!).all).toEqual({
      Admins: [role('x')],
      Booleans: ['AllowFullTableExternalDataAccess'],
    });
  });
});

describe('hand-over details', () => {
  it('a hand-over keeps the scalars the holder can roll back', async () => {
    const x = await created({ Admins: who('a') }, 'X');
    const one = await created({ Parameters: { SET_CONTEXT: 'FALSE' } }, 'S');
    const two = await updated(one, { Parameters: { SET_CONTEXT: 'TRUE' }, Admins: who('a') });
    const records: Record<string, ResourceState> = { X: x, S: two };
    await inDeploy(records, () => destroyed(x, 'X'), ['X']);
    await rolledBack(records['S']!, one);
    expect(live['Parameters']).toMatchObject({ SET_CONTEXT: 'FALSE' });
  });
  it('the added-again warning masks a short secret', async () => {
    const maskSecrets = (s: string) => (s === '123123123123' ? '***' : s);
    const properties = { TrustedResourceOwners: ['123123123123'] };
    const made = await provider().create('S', TYPE, properties, { maskSecrets } as never);
    live = { ...live, TrustedResourceOwners: [] };
    mockWarn.mockReset();
    await provider().update('S', made.physicalId, TYPE, { ...properties, Admins: who('a') }, properties, { maskSecrets, recordedAttributes: made.attributes } as never);
    expect(warned()).toContain('added again');
    expect(warned()).not.toContain('123123123123');
  });
  it('an undo leaves filtering a sibling declares when the last account goes', async () => {
    const records: Record<string, ResourceState> = {};
    denyReadAfterPut();
    afterPut = () => { afterPut = undefined; records['Two'] = recordOf({ AllowExternalDataFiltering: true }, { physicalId: `${ACCOUNT}|main` }); };
    await expect(inDeploy(records, () => provider().create('One', TYPE, {
      AllowExternalDataFiltering: true, ExternalDataFilteringAllowList: [{ DataLakePrincipalIdentifier: '444455556666' }],
    }))).rejects.toThrow();
    expect(live['AllowExternalDataFiltering']).toBe(true);
  });
  it('a rollback says nothing false about a Parameter somebody changed since', async () => {
    const one = await created({ Admins: who('a') });
    const two = await updated(one, { Admins: who('a'), Parameters: { SET_CONTEXT: 'FALSE' } });
    live = { ...live, Parameters: { SET_CONTEXT: 'OTHER' } };
    mockWarn.mockReset();
    await rolledBack(two, one);
    expect(warned()).not.toContain('the reverted deploy changed');
  });
  it('a superseded copy hands a dropped entry to the restored one', async () => {
    const made = await created({ Admins: who('x', 'y') });
    const old = await updated(made, { Admins: who('y') });
    const records = { S: { ...(await created({ Admins: who('x') })) } };
    await withStackRecords(replayStackRecordsView(records), () => provider().delete('S', old.physicalId, TYPE, old.properties, { recordedAttributes: old.attributes, supersededCopy: true } as never));
    expect(ownership(records.S).all).toEqual({ Admins: [role('x')] });
  });

  it('an undo hands a sibling the changed names, so its own rollback puts them back', async () => {
    const one = await created({ Admins: who('a') }, 'S');
    const declared = { Admins: who('a'), Parameters: { CROSS_ACCOUNT_VERSION: '5' } };
    const before = { ...one, properties: { Admins: who('a'), Parameters: { CROSS_ACCOUNT_VERSION: '4' } } };
    const records: Record<string, ResourceState> = {};
    denyReadAfterPut();
    afterPut = () => {
      afterPut = undefined;
      records['S'] = { ...one, properties: declared };
    };
    await expect(
      inDeploy(records, () =>
        provider().create('One', TYPE, { Parameters: { CROSS_ACCOUNT_VERSION: '5' } })
      )
    ).rejects.toThrow();
    expect(live['Parameters']).toMatchObject({ CROSS_ACCOUNT_VERSION: '5' });
    await rolledBack(records['S']!, before);
    expect(live['Parameters']).toMatchObject({ CROSS_ACCOUNT_VERSION: '4' });
  });

  it('an undo hands over no secret, but says at the destroy that one may be left', async () => {
    const maskSecrets = (text: string) => (text === 'xyz' ? '***' : text);
    const properties = { AuthorizedSessionTagValueList: ['xyz'] };
    const records: Record<string, ResourceState> = {};
    denyReadAfterPut();
    afterPut = () => {
      afterPut = undefined;
      records['Two'] = recordOf(properties, { physicalId: `${ACCOUNT}|main` });
    };
    await expect(
      inDeploy(records, () => provider().create('One', TYPE, properties, { maskSecrets } as never))
    ).rejects.toThrow();
    expect(live['AuthorizedSessionTagValueList']).toEqual(['xyz']);
    expect(JSON.stringify(records['Two']!.attributes)).not.toContain('xyz');
    await destroyed(records['Two']!, 'Two');
    expect(warned()).toContain('an entry of AuthorizedSessionTagValueList that was built from a secret');
  });

  it('a tag value that spells a dead role is neither a principal nor removed with it', async () => {
    const tags = { AuthorizedSessionTagValueList: [role('gone')] };
    const record = await created({ ...tags, Admins: who('gone') });
    const dropped = await updated(record, tags);
    // Only the lists that name principals are checked against IAM.
    const respond = mockSend.getMockImplementation()!;
    mockSend.mockImplementation(async (command: { input: Settings }) => {
      const sent = command.input['DataLakeSettings'] as Settings | undefined;
      const names = JSON.stringify(sent?.['DataLakeAdmins'] ?? []);
      if (names.includes(role('gone'))) {
        throw awsError('InvalidInputException', `Invalid principal, arn: ${role('gone')}`);
      }
      return respond(command);
    });
    await updated(dropped, { ...tags, Admins: who('a') });
    expect(admins()).toEqual(['human', 'a']);
    expect(live['AuthorizedSessionTagValueList']).toEqual([role('gone')]);
  });

  it.each(['***', '{{resolve:ssm:x}}'])('a destroy without a record says that %s may be left', async (spelled) => {
    const properties = { Admins: [{ DataLakePrincipalIdentifier: spelled }] };
    const result = await provider().delete('S', `${ACCOUNT}|main`, TYPE, properties, {} as never);
    expect(result).toMatchObject({ leftInPlace: expect.any(String) });
    expect(warned()).toContain('an entry of Admins that was built from a secret');
  });

  it('a rollback names a Parameter it cannot put back once', async () => {
    const one = await created({ Admins: who('a') });
    const two = await updated(one, { ...one.properties, Parameters: { SET_CONTEXT: 'FALSE' } });
    mockWarn.mockReset();
    await rolledBack(two, one);
    expect(warned().match(/SET_CONTEXT/g)).toHaveLength(1);
  });
});

describe('a rollback beside a sibling that declares the value of now', () => {
  const FULL = 'AllowFullTableExternalDataAccess';
  type Before = Settings;
  const steps: Array<[Settings, Before, Settings]> = [
    [{ [FULL]: false }, {}, { [FULL]: true }],
    [{ [FULL]: true }, {}, { [FULL]: false }],
    [{ [FULL]: false }, { [FULL]: true }, { [FULL]: true }],
    [{ [FULL]: true }, { [FULL]: false }, { [FULL]: false }],
    [{ Parameters: { V: '5' } }, { Parameters: { V: '4' } }, { Parameters: { V: '4' } }],
  ];

  it.each(steps.slice(0, 2))('leaves %j, which the restored template does not declare', async (now, was, start) => {
    live = { ...live, ...start };
    const one = recordOf(was, { physicalId: `${ACCOUNT}|main` });
    const two = await updated(one, now);
    const keep = recordOf(now, { physicalId: `${ACCOUNT}|main` });
    await withStackRecords(replayStackRecordsView({ S: two, Keep: keep }), () => rolledBack(two, one));
    expect(live).toMatchObject(now);
    await withStackRecords(replayStackRecordsView({ S: two }), () => rolledBack(two, one));
    expect(live).toMatchObject(start);
  });

  it.each(steps.flatMap((step) => [[...step, 'S'], [...step, 'T']] as const))(
    'both wrote %j in one deploy; from %j the rollback restores %j with %s first',
    async (now, was, start, first) => {
      live = { ...live, ...start };
      const before = recordOf(was, { physicalId: `${ACCOUNT}|main` });
      const records: Record<string, ResourceState> = { S: before, T: before };
      const run = async (id: string, to: Settings, context: Settings = {}) => {
        const from = records[id]!;
        const result = await withStackRecords(replayStackRecordsView(records), () =>
          provider().update(id, from.physicalId, TYPE, to, from.properties, {
            recordedAttributes: from.attributes,
            ...context,
          } as never)
        );
        records[id] = { ...from, properties: to, attributes: { ...from.attributes, ...result.attributes } };
      };
      await run('S', now);
      await run('T', now);
      for (const id of first === 'S' ? ['S', 'T'] : ['T', 'S']) {
        await run(id, was, { replayingState: true });
      }
      expect(live).toMatchObject(start);
    }
  );

  it('names a boolean it leaves for a sibling, which a delete of that sibling does not restore', async () => {
    live = { ...live, [FULL]: true };
    const one = recordOf({}, { physicalId: `${ACCOUNT}|main` });
    const two = await updated(one, { [FULL]: false });
    const fresh = recordOf({ [FULL]: false }, { physicalId: `${ACCOUNT}|main` });
    mockWarn.mockReset();
    await withStackRecords(replayStackRecordsView({ S: two, New: fresh }), () => rolledBack(two, one));
    expect(live).toMatchObject({ [FULL]: false });
    expect(warned()).toContain(`the rollback left ${FULL} as the reverted deploy set it`);
  });

  it('restores a boolean the restored template declares, whatever a sibling declares', async () => {
    live = { ...live, [FULL]: true };
    const one = recordOf({ [FULL]: true }, { physicalId: `${ACCOUNT}|main` });
    const two = await updated(one, { [FULL]: false });
    const keep = recordOf({ [FULL]: false }, { physicalId: `${ACCOUNT}|main` });
    await withStackRecords(replayStackRecordsView({ S: two, Keep: keep }), () => rolledBack(two, one));
    expect(live).toMatchObject({ [FULL]: true });
  });

  it('an ordinary update hands no name of an earlier deploy to a sibling', async () => {
    live = { ...live, [FULL]: true };
    const one = await created({ [FULL]: false });
    const records = { S: one, T: recordOf({ [FULL]: false }, { physicalId: `${ACCOUNT}|main` }) };
    mockWarn.mockReset();
    await withStackRecords(replayStackRecordsView(records), () => updated(one, {}));
    expect(records.T.attributes?.[LAST_WRITE_KEY]).toBeUndefined();
    expect(warned()).not.toContain('the rollback left');
  });

  it('restores a Parameter that a resource created in the reverted deploy declares too', async () => {
    const one = await created({ Parameters: { V: '4' } });
    const two = await updated(one, { Parameters: { V: '5' } });
    const fresh = recordOf({ Parameters: { V: '5' } }, { physicalId: `${ACCOUNT}|main` });
    await withStackRecords(replayStackRecordsView({ S: two, New: fresh }), () => rolledBack(two, one));
    expect(live['Parameters']).toMatchObject({ V: '4' });
  });

  it('a destroy after an update of an unowned record still names the secret list', async () => {
    const secret = { Admins: [{ DataLakePrincipalIdentifier: '{{resolve:ssm:x}}' }] };
    const record = recordOf(secret, { physicalId: `${ACCOUNT}|main` });
    const next = await updated(record, { ...secret, TrustedResourceOwners: ['444455556666'] });
    mockWarn.mockReset();
    await destroyed(next);
    expect(warned()).toContain('an entry of Admins that was built from a secret');
  });
});
