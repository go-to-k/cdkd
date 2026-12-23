/**
 * go-to-k/cdkd#8841: a rotated key's new copy is kept iff the rotation itself is marked as read by an
 * op that started (or carries no marks: an older journal), and what its kept entry and remedy say.
 */
import { describe, it, expect } from 'vite-plus/test';
import {
  credentialHoldFor,
  deleteKeptKeyCommand,
  heldCopyReaderNames,
  heldCopyRemedy,
  heldKeysOfUser,
  keptKeyOwnerTest,
  mergeHolds,
} from '../../../src/deployment/rollback-executor/credential-hold.js';
import {
  isCredentialRotation,
  markReaderStarted,
  startedCredentialReaders,
  UNNAMED_READER,
} from '../../../src/deployment/rollback-executor/started-credential-readers.js';
import type { CompletedOperation, FailedOperation } from '../../../src/deployment/rollback-executor.js';
import type { ResourceState } from '../../../src/types/state.js';
import { planRollback } from '../../../src/deployment/rollback-executor/plan.js';
import { actionLabel } from '../../../src/cli/commands/rollback/render.js';

const KEY: CompletedOperation = {
  logicalId: 'Key',
  changeType: 'UPDATE',
  resourceType: 'AWS::IAM::AccessKey',
  physicalId: 'AKIANEWEXAMPLE',
  previousState: { physicalId: 'AKIAOLDEXAMPLE', resourceType: 'AWS::IAM::AccessKey', properties: {} },
  readersPresent: true,
  readerStarted: false,
} as CompletedOperation;
const op = (logicalId: string, extra: Partial<CompletedOperation> = {}): CompletedOperation =>
  ({ logicalId, changeType: 'UPDATE', resourceType: 'AWS::SSM::Parameter', physicalId: `/app/${logicalId}`, ...extra }) as CompletedOperation;
const failedOp = (logicalId: string, extra: Partial<FailedOperation> = {}): FailedOperation =>
  ({ logicalId, changeType: 'UPDATE', resourceType: 'AWS::SSM::Parameter', physicalId: `/app/${logicalId}`, ...extra }) as FailedOperation;
const rec = (dependencies: string[] = []): ResourceState =>
  ({ physicalId: '/app/x', resourceType: 'AWS::SSM::Parameter', properties: {}, dependencies }) as ResourceState;

describe('startedCredentialReaders (go-to-k/cdkd#8841)', () => {
  it('only a create-first replacement of a credential producer has readers', () => {
    expect(isCredentialRotation(KEY)).toBe(true);
    expect(isCredentialRotation({ ...KEY, physicalId: 'AKIAOLDEXAMPLE' })).toBe(false);
    expect(isCredentialRotation({ ...KEY, changeType: 'CREATE' })).toBe(false);
    const role = { ...KEY, resourceType: 'AWS::IAM::Role', readerStarted: true } as CompletedOperation;
    expect(startedCredentialReaders(role, false)).toEqual([]);
  });

  it('a marked rotation keeps the copy, naming its readers; an unmarked one with readers present does not', () => {
    expect(startedCredentialReaders({ ...KEY, readerStarted: true, startedReaders: ['Fn', 'Secret'] }, false)).toEqual(['Fn', 'Secret']);
    expect(startedCredentialReaders({ ...KEY, readerStarted: true }, false)).toEqual([UNNAMED_READER]);
    expect(startedCredentialReaders(KEY, false)).toEqual([]);
    expect(startedCredentialReaders({ ...KEY, readersPresent: false }, false)).toEqual([]);
  });

  it('an older journal (no readersPresent), missing, malformed or contradictory marks keep the copy', () => {
    const { readersPresent: _p, ...legacy } = KEY;
    expect(startedCredentialReaders(legacy as CompletedOperation, false)).toEqual([UNNAMED_READER]);
    expect(startedCredentialReaders({ ...KEY, readersPresent: 'yes' as never }, false)).toEqual([UNNAMED_READER]);
    const { readerStarted: _s, ...unmarked } = KEY;
    expect(startedCredentialReaders(unmarked as CompletedOperation, false)).toEqual([UNNAMED_READER]);
    expect(startedCredentialReaders({ ...KEY, readerStarted: 'no' as never }, false)).toEqual([UNNAMED_READER]);
    expect(startedCredentialReaders({ ...KEY, startedReaders: ['Fn'] }, false)).toEqual([UNNAMED_READER]);
    expect(
      startedCredentialReaders({ ...unmarked, startedReaders: ['Fn'] } as CompletedOperation, false)
    ).toEqual([UNNAMED_READER]);
    expect(
      startedCredentialReaders({ ...KEY, readerStarted: true, startedReaders: ['x y', 7] as never }, false)
    ).toEqual([UNNAMED_READER]);
  });

  it("a nested child's published Outputs reading it keep it; outside a nested revert they do not", () => {
    const withOutputs = { ...KEY, newCredentialOutputReads: ['Leak'] } as CompletedOperation;
    expect(startedCredentialReaders(withOutputs, true)).toEqual(['Outputs.Leak']);
    expect(startedCredentialReaders(withOutputs, false)).toEqual([]);
    expect(startedCredentialReaders({ ...KEY, newCredentialOutputReads: 'x' as never }, true)).toEqual(['Outputs']);
  });
});

describe('markReaderStarted (go-to-k/cdkd#8841)', () => {
  it('marks each rotation the reader reads, once per reader, and nothing else', () => {
    const key = { ...KEY };
    const other = { ...KEY, logicalId: 'Other' } as CompletedOperation;
    const notRotation = op('Param');
    const ops = [key, other, notRotation];
    markReaderStarted(ops, 'Fn', new Set(['Key', 'Param']));
    markReaderStarted(ops, 'Fn', new Set(['Key']));
    markReaderStarted(ops, 'Secret', new Set(['Key']));
    expect(key.readerStarted).toBe(true);
    expect(key.startedReaders).toEqual(['Fn', 'Secret']);
    expect(other.readerStarted).toBe(false);
    expect(other.startedReaders).toBeUndefined();
    expect(notRotation.readerStarted).toBeUndefined();
    markReaderStarted(ops, 'Key', new Set(['Key']));
    expect(key.startedReaders).toEqual(['Fn', 'Secret']);
  });

  // Codex M36/M37/M38: the mark is on the rotation, so dropping the reader's own entry loses nothing.
  it('the mark survives the reader entry being filtered, dropped or an older-shaped record', () => {
    const key = { ...KEY };
    markReaderStarted([key], 'ImportedReader', new Set(['Key']));
    const journal = JSON.parse(JSON.stringify([key])) as CompletedOperation[];
    expect(startedCredentialReaders(journal[0]!, false)).toEqual(['ImportedReader']);
  });
});

describe('keptKeyOwnerTest (go-to-k/cdkd#8841)', () => {
  const kept = (userName: unknown) => ({
    state: { physicalId: 'AKIA1', resourceType: 'AWS::IAM::AccessKey', properties: { UserName: userName } } as ResourceState,
    heldForCredentialReaders: { holders: [] },
  });
  it('matches a kept key owner by name, case-insensitively, and nothing without kept keys', () => {
    const owns = keptKeyOwnerTest([kept('Alice')]);
    expect(owns('alice')).toBe(true);
    expect(owns('bob')).toBe(false);
    expect(keptKeyOwnerTest([])('alice')).toBe(false);
  });
  it('a masked or unreadable owner name excludes no user: display and execution agree', () => {
    expect(keptKeyOwnerTest([kept('***')])('bob')).toBe(false);
    expect(keptKeyOwnerTest([kept({ Ref: 'U' })])('bob')).toBe(false);
    expect(heldKeysOfUser([kept('***')], 'bob')).toEqual([]);
  });
});

describe('credentialHoldFor (go-to-k/cdkd#8841)', () => {
  it('holds nothing with no started reader', () => {
    expect(credentialHoldFor([], [KEY], {})).toBeUndefined();
  });

  it('names each reader by its op or record, never a value', () => {
    const hold = credentialHoldFor(['Param', 'Rec', 'Outputs.Leak'], [failedOp('Param')], {
      Rec: rec(),
    });
    expect(hold).toEqual({
      holders: [
        { logicalId: 'Param', resourceType: 'AWS::SSM::Parameter', physicalId: '/app/Param' },
        { logicalId: 'Rec', resourceType: 'AWS::SSM::Parameter', physicalId: '/app/x' },
        { logicalId: 'Outputs.Leak' },
      ],
    });
  });
});

describe('mergeHolds (go-to-k/cdkd#8841)', () => {
  it('keeps every earlier holder and the recorded user beside the later ones, once each', () => {
    const merged = mergeHolds(
      { holders: [{ logicalId: 'A' }, { logicalId: 'B' }], user: { logicalId: 'U', userName: 'u2' } },
      { holders: [{ logicalId: 'B' }, { logicalId: 'C' }] }
    );
    expect(merged.holders.map((h) => h.logicalId)).toEqual(['B', 'C', 'A']);
    expect(merged.user).toEqual({ logicalId: 'U', userName: 'u2' });
  });
});

describe('heldKeysOfUser (go-to-k/cdkd#8841)', () => {
  const row = (logicalId: string, userName: string, held = true) => ({
    logicalId,
    supersededAt: 1,
    state: { physicalId: `AKIA${logicalId}`, resourceType: 'AWS::IAM::AccessKey', properties: { UserName: userName } },
    ...(held && { heldForCredentialReaders: { holders: [] } }),
  });

  it('only a kept key of that user', () => {
    const rows = [row('A', 'u2'), row('B', 'u1'), row('C', 'u2', false)] as never[];
    expect(heldKeysOfUser(rows, 'u2').map((r: { logicalId: string }) => r.logicalId)).toEqual(['A']);
    expect(heldKeysOfUser(rows, undefined)).toEqual([]);
    expect(heldKeysOfUser(rows, '')).toEqual([]);
  });
});

describe('heldCopyRemedy (go-to-k/cdkd#8841)', () => {
  const key = { physicalId: 'AKIAKEPT0000000000', properties: { UserName: 'app-user' } };

  it('names the four steps, the pasteable IAM delete and the two-key limit', () => {
    const text = heldCopyRemedy(key);
    expect(text).toContain(
      'no cdkd delete but an explicit destroy of the stack removes it; it drops the record only once IAM reports the key gone'
    );
    expect(text).toContain('(1) change each reader named so it no longer reads the kept key, or remove it');
    expect(text).toContain(
      '(2) delete the kept key: aws iam delete-access-key --user-name app-user --access-key-id AKIAKEPT0000000000'
    );
    expect(text).toContain('(3) the next `cdkd deploy` drops the record;');
    expect(text).toContain('(4) only then rotate the key again: IAM allows two access keys per user');
    expect(text).not.toMatch(/point .* at the current key|deploy` deletes/);
  });

  it('names the IAM user it kept for the key', () => {
    expect(heldCopyRemedy(key, { user: { logicalId: 'User2', userName: 'u2' } })).toContain(
      'drops the record, then deletes User2, the IAM user it kept for the key, unless the template still declares it;'
    );
  });

  it.each([
    ['a masked user name', { ...key, properties: { UserName: '***' } }, "--user-name '<user-name>'"],
    ['no user name', { ...key, properties: {} }, "--user-name '<user-name>'"],
    ['a shell-active key id', { ...key, physicalId: 'AKIA$(x)' }, "--access-key-id '<access-key-id>'"],
  ])('%s becomes a hole', (_l, k, hole) => {
    expect(deleteKeptKeyCommand(k)).toContain(hole);
  });

  it('names each holder once, and an unnamed or malformed one as such', () => {
    expect(heldCopyReaderNames([{ logicalId: 'B' }, { logicalId: 'A' }, { logicalId: 'B' }])).toBe('A, B');
    expect(heldCopyReaderNames([{ logicalId: 'A' }, null])).toBe('A, a reader cdkd could not name');
    expect(heldCopyReaderNames([])).toBe('a reader cdkd could not name');
    expect(heldCopyReaderNames('x')).toBe('a reader cdkd could not name');
  });
});

describe('the cdkd rollback preview (go-to-k/cdkd#8841)', () => {
  const state: Record<string, ResourceState> = {
    Key: { physicalId: 'AKIANEWEXAMPLE', resourceType: 'AWS::IAM::AccessKey', properties: { UserName: 'u' } } as ResourceState,
    Reader: rec(['Key']),
  };
  const label = (key: CompletedOperation): string => {
    const [item] = planRollback([key], state, new Set());
    return actionLabel(item!, false);
  };

  it('says the new key is kept, with its delete command and the two-key limit, when a reader started', () => {
    const shown = label({ ...KEY, readerStarted: true, startedReaders: ['Reader'] });
    expect(shown).toContain(
      'KEEP the new key, which a resource this deploy started updating may hold — delete it once nothing uses it: ' +
        'aws iam delete-access-key --user-name u --access-key-id AKIANEWEXAMPLE'
    );
    expect(shown).toContain('IAM allows two keys per user, so the next rotation fails until it is deleted');
  });

  it('says the new key is deleted when no reader started', () => {
    const shown = label(KEY);
    expect(shown).toContain('delete new');
    expect(shown).not.toContain('KEEP');
  });
});
