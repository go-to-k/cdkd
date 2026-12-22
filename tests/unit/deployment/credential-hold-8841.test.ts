/**
 * go-to-k/cdkd#8841: which readers keep a rotated key's new copy (any whose op started after it
 * existed, by every journaled source), and what its kept entry and remedy say.
 */
import { describe, it, expect } from 'vite-plus/test';
import {
  credentialHoldFor,
  deleteKeptKeyCommand,
  heldCopyReaderNames,
  heldCopyRemedy,
  heldKeysOfUser,
  mergeHolds,
} from '../../../src/deployment/rollback-executor/credential-hold.js';
import {
  isCredentialRotation,
  readsRotation,
  startedCredentialReaders,
} from '../../../src/deployment/rollback-executor/started-credential-readers.js';
import type { CompletedOperation, FailedOperation } from '../../../src/deployment/rollback-executor.js';
import type { ResourceState } from '../../../src/types/state.js';
import { planRollback } from '../../../src/deployment/rollback-executor/plan.js';
import { actionLabel } from '../../../src/cli/commands/rollback/render.js';

const READ = { producer: 'Key', attribute: 'SecretAccessKey' };
const KEY: CompletedOperation = {
  logicalId: 'Key',
  changeType: 'UPDATE',
  resourceType: 'AWS::IAM::AccessKey',
  physicalId: 'AKIANEWEXAMPLE',
  previousState: { physicalId: 'AKIAOLDEXAMPLE', resourceType: 'AWS::IAM::AccessKey', properties: {} },
  credentialReadersJournaled: true,
} as CompletedOperation;
const op = (logicalId: string, extra: Partial<CompletedOperation> = {}): CompletedOperation =>
  ({ logicalId, changeType: 'UPDATE', resourceType: 'AWS::SSM::Parameter', physicalId: `/app/${logicalId}`, ...extra }) as CompletedOperation;
const failedOp = (logicalId: string, extra: Partial<FailedOperation> = {}): FailedOperation =>
  ({ logicalId, changeType: 'UPDATE', resourceType: 'AWS::SSM::Parameter', physicalId: `/app/${logicalId}`, ...extra }) as FailedOperation;
const rec = (dependencies: string[] = []): ResourceState =>
  ({ physicalId: '/app/x', resourceType: 'AWS::SSM::Parameter', properties: {}, dependencies }) as ResourceState;

describe('startedCredentialReaders (go-to-k/cdkd#8841)', () => {
  const started = (
    completed: CompletedOperation[],
    failed: FailedOperation[] = [],
    state: Record<string, ResourceState> = {},
    outputs = false,
    target: CompletedOperation = KEY
  ): string[] => startedCredentialReaders(target, completed, failed, state, outputs);

  it('only a create-first replacement of a credential producer has started readers', () => {
    expect(isCredentialRotation(KEY)).toBe(true);
    expect(isCredentialRotation({ ...KEY, physicalId: 'AKIAOLDEXAMPLE' })).toBe(false);
    expect(isCredentialRotation({ ...KEY, changeType: 'CREATE' })).toBe(false);
    expect(isCredentialRotation({ ...KEY, resourceType: 'AWS::IAM::Role' })).toBe(false);
    const role = { ...KEY, resourceType: 'AWS::IAM::Role' };
    expect(started([role, op('R', { credentialReads: [READ] })], [], {}, false, role)).toEqual([]);
  });

  it('a completed op after the rotation journaling a read of it started, whatever its kind', () => {
    expect(
      started([
        KEY,
        op('Upd', { credentialReads: [READ] }),
        op('Created', { changeType: 'CREATE', credentialReads: [READ] }),
        op('Replaced', { previousState: rec(), physicalId: '/app/new', credentialReads: [READ] }),
        op('OtherKey', { credentialReads: [{ producer: 'Other', attribute: 'SecretAccessKey' }] }),
        op('Plain'),
      ])
    ).toEqual(['Created', 'Replaced', 'Upd']);
  });

  it('a completed op before the rotation cannot have read the new copy', () => {
    expect(started([op('Early', { credentialReads: [READ] }), KEY])).toEqual([]);
  });

  it('a journaled rotation: a completed op without the field read nothing, though its record names the key', () => {
    expect(started([KEY, op('Dep')], [], { Dep: rec(['Key']) })).toEqual([]);
  });

  it('an older journal (no marker): a completed op whose record names the key, or with no record, started', () => {
    const legacy = { ...KEY, credentialReadersJournaled: undefined };
    expect(
      started([legacy, op('Dep'), op('Orphaned'), op('Unrelated')], [], {
        Dep: rec(['Key']),
        Unrelated: rec(['Other']),
      }, false, legacy)
    ).toEqual(['Dep', 'Orphaned']);
  });

  it('a malformed journaled list is unknown, so the op started', () => {
    expect(started([KEY, op('Bad', { credentialReads: 'x' as never })])).toEqual(['Bad']);
  });

  it('every failed op of any kind reading it started: UPDATE, CREATE, a recovered or orphan CREATE', () => {
    expect(
      started(
        [KEY],
        [
          failedOp('Upd', { credentialReads: [READ] }),
          failedOp('Fn', {
            changeType: 'CREATE',
            physicalIdRecoveredFromError: true,
            deletionPolicy: 'Retain',
            credentialReads: [READ],
          }),
          failedOp('Swap', { replacementOrphaned: 'create-first', credentialReads: [] }),
          failedOp('Swap', { changeType: 'CREATE', replacedPhysicalId: 'old', credentialReads: [READ] }),
          failedOp('Gone', { changeType: 'DELETE', credentialReads: [] }),
          failedOp('Plain', { credentialReads: [] }),
        ]
      )
    ).toEqual(['Fn', 'Swap', 'Upd']);
  });

  it('a failed op without the field started, whatever its old record names', () => {
    expect(
      started(
        [KEY],
        [failedOp('Dep', { previousState: rec(['Key']) }), failedOp('New', { changeType: 'CREATE' }), failedOp('Unrelated', { previousState: rec(['X']) })]
      )
    ).toEqual(['Dep', 'New', 'Unrelated']);
  });

  it('a malformed producer or attribute name counts as a read', () => {
    for (const read of [
      { producer: '', attribute: 'SecretAccessKey' },
      { producer: 'Key.Other', attribute: 'SecretAccessKey' },
      { producer: 'Other', attribute: '' },
    ]) {
      expect(started([KEY], [failedOp('Odd', { credentialReads: [read] as never })])).toEqual(['Odd']);
    }
  });

  it("an older nested journal's Outputs, with no list, may read it; a marked one without a list did not", () => {
    const { credentialReadersJournaled: _m, ...legacy } = KEY;
    expect(started([legacy as CompletedOperation], [], {}, true, legacy as CompletedOperation)).toEqual(['Outputs']);
    expect(started([KEY], [], {}, true, KEY)).toEqual([]);
  });

  it("a nested child's published Outputs reading it started; outside a nested revert they did not", () => {
    const key = { ...KEY, newCredentialOutputReads: ['Leak'] };
    expect(started([key], [], {}, true, key)).toEqual(['Outputs.Leak']);
    expect(started([key], [], {}, false, key)).toEqual([]);
    const bad = { ...KEY, newCredentialOutputReads: 'Leak' as never };
    expect(started([bad], [], {}, true, bad)).toEqual(['Outputs']);
  });

  it('readsRotation keeps a failed reader journaled while a rotation it reads remains', () => {
    expect(readsRotation(failedOp('R', { credentialReads: [READ] }), [KEY])).toBe(true);
    expect(readsRotation(failedOp('R', { credentialReads: [] }), [KEY])).toBe(false);
    expect(readsRotation(failedOp('R'), [KEY])).toBe(true);
    expect(readsRotation(failedOp('R', { credentialReads: [READ] }), [op('Plain')])).toBe(false);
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
    expect(text).toContain('cdkd never deletes it; it drops the record only once IAM reports the key gone');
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
  const label = (failed: FailedOperation[]): string => {
    const [item] = planRollback([KEY], state, new Set(), undefined, { failed });
    return actionLabel(item!, false);
  };

  it('says the new key is kept, with its delete command, when a reader started', () => {
    expect(label([failedOp('Reader', { credentialReads: [READ] })])).toContain(
      'KEEP the new key, which a resource this deploy started updating may hold — delete it once nothing uses it: ' +
        'aws iam delete-access-key --user-name u --access-key-id AKIANEWEXAMPLE'
    );
  });

  it('says the new key is deleted when no reader started', () => {
    const shown = label([failedOp('Reader', { credentialReads: [] })]);
    expect(shown).toContain('delete new');
    expect(shown).not.toContain('KEEP');
  });
});
