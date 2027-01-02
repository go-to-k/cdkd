/**
 * go-to-k/cdkd#9242: the body each step of the automatic rollback saves. It keeps the key holds
 * saved before the first step (#9008) until the rollback's own last save, names an in-place
 * revert's keys unsettled until its step, and never throws on a failed write.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { rollbackStepSaves } from '../../../src/deployment/deploy-engine/execute/rollback-step-save.js';
import { noteRunLink } from '../../../src/deployment/rollback-executor/recreated-copy-vouch.js';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor.js';
import type {
  ResourceState,
  StackState,
  SupersededResourceRecord,
} from '../../../src/types/state.js';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const KEY = 'AWS::IAM::AccessKey';

function engineWith(saveState: (...args: unknown[]) => Promise<string>) {
  return {
    stackRegion: 'us-east-1',
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    recordedImports: [],
    recordedOutputReads: [],
    crossStackReadKeyNormalizer: () => (name: string) => name,
    withParentInfo: (state: StackState) => state,
    stateBackend: {
      saveState: vi.fn(saveState),
      readOwnStateWrite: vi.fn().mockResolvedValue({ kind: 'foreign' }),
      stackRef: (stack: string, region: string) => `${stack} (${region})`,
    },
  };
}

const rec = (physicalId: string, resourceType: string, properties = {}): ResourceState => ({
  physicalId,
  resourceType,
  properties,
  attributes: {},
});

const hold: SupersededResourceRecord = {
  logicalId: 'Key',
  supersededAt: 1,
  state: rec('AKIA-new', KEY),
  heldForCredentialReaders: { readers: ['Fn'] } as never,
};

const progress = (superseded: SupersededResourceRecord[] = []) => ({
  orphaned: [],
  rolledBackCreates: [],
  superseded,
  revisionMoves: new Map(),
});

function setup(saveState = async (..._args: unknown[]) => 'etag-2') {
  const engine = engineWith(saveState);
  const currentState: StackState = {
    version: 19,
    stackName: 'S',
    region: 'us-east-1',
    resources: {},
    outputs: {},
    lastModified: 0,
  };
  const newResources: Record<string, ResourceState> = {
    Key: rec('AKIA-new', KEY),
    U: rec('u-1', 'AWS::SQS::Queue', { Tag: 'v2' }),
  };
  const ops: CompletedOperation[] = [
    {
      logicalId: 'U',
      changeType: 'UPDATE',
      resourceType: 'AWS::SQS::Queue',
      physicalId: 'u-1',
      previousState: rec('u-1', 'AWS::SQS::Queue', { Tag: 'v1' }),
    },
  ];
  const etag = { current: 'etag-1' as string | undefined };
  const steps = rollbackStepSaves(
    engine as never,
    'S',
    currentState,
    newResources,
    ops,
    [hold],
    etag
  );
  const bodies = (): StackState[] =>
    engine.stateBackend.saveState.mock.calls.map((c) => c[2] as StackState);
  return { steps, bodies, etag, engine, newResources };
}

describe('a step save of the automatic rollback (#9242)', () => {
  it('keeps the holds saved before the first step, once', async () => {
    const { steps, bodies, etag } = setup();
    expect(await steps.save(progress())).toBe(true);
    expect(await steps.save(progress([hold]))).toBe(true);
    for (const body of bodies()) {
      expect(body.supersededResources?.filter((r) => r.state.physicalId === 'AKIA-new')).toEqual([
        hold,
      ]);
    }
    expect(etag.current).toBe('etag-2');
  });

  it("names a revert's keys unsettled until its step is done", async () => {
    const { steps, bodies, newResources } = setup();
    await steps.save(progress());
    expect(bodies()[0]!.resources['U']?.unsettledProperties).toEqual(['Tag']);
    expect(newResources['U']).not.toHaveProperty('unsettledProperties');
    steps.reverts.done('U');
    await steps.save(progress());
    expect(bodies()[1]!.resources['U']).not.toHaveProperty('unsettledProperties');
  });

  it('answers false on a write that did not land, and never throws', async () => {
    const { steps, engine } = setup(async () => {
      throw new Error('AccessDenied: cannot write the state');
    });
    expect(await steps.save(progress())).toBe(false);
    expect(engine.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Failed to save state after a rollback step')
    );
    // A refused overwrite (another process wrote the record) stops every later step save.
    expect(await steps.save(progress())).toBe(false);
    expect(engine.stateBackend.saveState).toHaveBeenCalledTimes(1);
  });

  it('sends again the records it began with, whatever another step drops meanwhile', async () => {
    const ref: { records?: Record<string, ResourceState> } = {};
    const { steps, bodies, engine, newResources } = setup(async () => {
      // Another step's delete lands while this write is failing.
      delete ref.records!['U'];
      throw new Error('socket hang up');
    });
    ref.records = newResources;
    steps.reverts.done('U');
    await steps.save(progress());
    expect(engine.stateBackend.saveState).toHaveBeenCalled();
    for (const body of bodies()) expect(Object.keys(body.resources).sort()).toEqual(['Key', 'U']);
  });

  it('stops every later step save, and keeps the journal, when a re-create link is not saved (#9741)', async () => {
    const engine = engineWith(async () => 'etag-2');
    Object.assign(engine, { options: {} });
    Object.assign(engine.stateBackend, {
      addRollbackJournalEvidence: vi.fn(async () => {
        throw new Error('AccessDenied: cannot write the journal');
      }),
    });
    const steps = rollbackStepSaves(engine as never, 'S', { version: 1, stackName: 'S', resources: {}, outputs: {} } as never, {}, [], [], { current: 'etag-1' }, 7);
    const revisionMoves = new Map();
    noteRunLink(revisionMoves, 'T', { from: 'role-d', to: 'role-d', identity: 'AROA1' });
    await steps.saveRecreatedCopies!({ ...progress(), revisionMoves });
    expect(steps.readsUnsaved?.()).toBe(true);
    expect(await steps.save({ ...progress(), revisionMoves })).toBe(false);
    expect(engine.stateBackend.saveState).not.toHaveBeenCalled();
  });

  it('with no journal segment, a step that re-created a copy saves no state and keeps the journal (#9741)', async () => {
    const { steps, engine } = setup();
    const revisionMoves = new Map();
    noteRunLink(revisionMoves, 'T', { from: 'role-d', to: 'role-e', identity: 'AROA1' });
    expect(await steps.save({ ...progress(), revisionMoves })).toBe(false);
    expect(steps.readsUnsaved?.()).toBe(true);
    expect(engine.stateBackend.saveState).not.toHaveBeenCalled();
  });

  it('with no journal segment and no older one, a step that re-created a copy saves its state, as on main', async () => {
    const engine = Object.assign(engineWith(async () => 'etag-2'), { journalSegmentsAtStart: [] });
    const steps = rollbackStepSaves(engine as never, 'S', { version: 1, stackName: 'S', resources: {}, outputs: {} } as never, {}, [], [], { current: 'etag-1' });
    const revisionMoves = new Map();
    noteRunLink(revisionMoves, 'T', { from: 'role-d', to: 'role-e', identity: 'AROA1' });
    expect(await steps.save({ ...progress(), revisionMoves })).toBe(true);
    expect(engine.stateBackend.saveState).toHaveBeenCalledTimes(1);
    expect(steps.readsUnsaved?.()).toBe(false);
  });
});
