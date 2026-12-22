import { describe, it, expect } from 'vite-plus/test';
import {
  classifyRollbackOp,
  type CompletedOperation,
} from '../../../src/deployment/rollback-executor.js';
import type { ResourceState } from '../../../src/types/state.js';

function res(overrides: Partial<ResourceState> = {}): ResourceState {
  return {
    physicalId: 'phys',
    resourceType: 'AWS::S3::Bucket',
    properties: {},
    attributes: {},
    dependencies: [],
    ...overrides,
  };
}

function replacementOp(
  overrides: {
    oldResourceRetained?: boolean;
    previousPolicy?: ResourceState['updateReplacePolicy'];
  } = {}
): CompletedOperation {
  return {
    logicalId: 'B',
    changeType: 'UPDATE',
    resourceType: 'AWS::S3::Bucket',
    physicalId: 'phys-new',
    previousState: res({
      physicalId: 'phys-old',
      properties: { a: 1 },
      ...(overrides.previousPolicy !== undefined && {
        updateReplacePolicy: overrides.previousPolicy,
      }),
    }),
    ...(overrides.oldResourceRetained !== undefined && {
      oldResourceRetained: overrides.oldResourceRetained,
    }),
  };
}

const currentState = { B: res({ physicalId: 'phys-new', properties: { a: 2 } }) };

describe('classifyRollbackOp reads the retain verdict the DEPLOY acted on (issue #2603)', () => {
  describe('the two disagreeing cells — the whole point of the change', () => {
    it('ADD direction: recorded retained=true with NO policy on the previous record → readopt', () => {
      expect(
        classifyRollbackOp(replacementOp({ oldResourceRetained: true }), currentState, new Set())
      ).toBe('reverse-replacement-readopt');
    });

    it('DROP direction: recorded retained=false with a STALE Retain on the previous record → re-create', () => {
      expect(
        classifyRollbackOp(
          replacementOp({ oldResourceRetained: false, previousPolicy: 'Retain' }),
          currentState,
          new Set()
        )
      ).toBe('reverse-replacement');
    });
  });

  describe('the agreeing cells stay where they were', () => {
    it('retained=true and the previous record also says Retain → readopt', () => {
      expect(
        classifyRollbackOp(
          replacementOp({ oldResourceRetained: true, previousPolicy: 'Retain' }),
          currentState,
          new Set()
        )
      ).toBe('reverse-replacement-readopt');
    });

    it('retained=false and the previous record has no policy → re-create', () => {
      expect(
        classifyRollbackOp(replacementOp({ oldResourceRetained: false }), currentState, new Set())
      ).toBe('reverse-replacement');
    });

    it('`Snapshot` is not retention on either source — recorded false, previous Snapshot → re-create', () => {
      expect(
        classifyRollbackOp(
          replacementOp({ oldResourceRetained: false, previousPolicy: 'Snapshot' }),
          currentState,
          new Set()
        )
      ).toBe('reverse-replacement');
    });
  });

  describe('a journal written by a pre-#2603 binary keeps the old read', () => {
    it('absent verdict + previous Retain → readopt (unchanged from pre-#2603)', () => {
      expect(
        classifyRollbackOp(replacementOp({ previousPolicy: 'Retain' }), currentState, new Set())
      ).toBe('reverse-replacement-readopt');
    });

    it('absent verdict + no previous policy → re-create (unchanged from pre-#2603)', () => {
      expect(classifyRollbackOp(replacementOp(), currentState, new Set())).toBe(
        'reverse-replacement'
      );
    });
  });

  it('the recorded verdict does NOT override the earlier already-reverted guard', () => {
    const state = { B: res({ physicalId: 'phys-old', properties: { a: 1 } }) };
    expect(
      classifyRollbackOp(replacementOp({ oldResourceRetained: true }), state, new Set())
    ).toBe('skip-already-done');
  });
});
