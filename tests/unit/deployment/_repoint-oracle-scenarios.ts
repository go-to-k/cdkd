/**
 * go-to-k/cdkd#9562 oracle: generated journals over the dimensions a re-point interacts with, for
 * a top-level stack and its nested children (depth 1 and 2). Each stack's logical ids carry the
 * stack's prefix (`''`, `K`, `KK`), so a delete or refusal names its stack by its id alone.
 */
import fc from 'fast-check';
import type { RollbackJournal, RollbackJournalSegment } from '../../../src/types/rollback-journal.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { journalOf, stackState, type AwsWorld } from './_repoint-oracle-world.js';

export type XMode = 'create-first' | 'delete-first' | 'failed-delete-first' | 'old-delete-sent' | 'own-update';
export type Target = 'X' | 'G' | 'A';

export interface RowSpec {
  /** `skip`: the row's record is what its op restores; `revert`: it differs. */
  mode: 'skip' | 'revert';
  /** The row passes G's revision or X's id as a parameter, so G's or X's reversal moves it. */
  reads: 'G' | 'X' | 'none';
}

export interface StackSpec {
  nSeg: number;
  x?: { seg: number; mode: XMode; recreateOld: boolean };
  g?: { seg: number; already: boolean };
  /** C: a copy only an earlier run re-created (#9741), its link vouched by the identity or not. */
  c?: {
    seg: number;
    vouched: boolean;
    act: 'create' | 'update' | 'revert';
    reader: boolean;
    /** C's copy reads X: a reversal of X re-points it, an update on the carried copy (#9445). */
    readsX?: boolean;
    /** C's update as a failed op of its segment, or as a replacement of C's old copy. */
    shape?: 'completed' | 'failed' | 'replaced';
  };
  /** `twin`: a second record of A's type and id in its segment, which writes A's object too. */
  a?: { seg: number; twin?: boolean };
  b?: { seg: number; dep: 'A' | 'X' | 'none' };
  r?: {
    target: Target;
    custom: boolean;
    /** `created-*`: an older segment's CREATE recorded the same id as the record, or another one. */
    place: 'outside' | 'journaled' | 'journaled-revert' | 'failed' | 'created-same' | 'created-other';
    seg: number;
    /** What a custom reader's update answers: a fresh id, the id its CREATE recorded, or its own. */
    moves: 'fresh' | 'created' | 'none';
    /** `failed`: AWS accepted the attempt's write, so what it sent may hold what it reads (#9667). */
    accepted?: boolean;
  };
  /**
   * Another segment's completed in-place UPDATE of R, on the id R's record holds: a newer
   * segment's move of R leaves that older update's record on another copy (D4).
   */
  ru?: { seg: number };
  o?: { target: Target };
  held: boolean;
  /**
   * A nested stack's newest segment is its own failed deploy's, not one pending its parent, so its
   * failed ops replay with the parent's revert of that run.
   */
  own?: boolean;
  /** `recovered`: its id came from the create's error, so the plan asks AWS whether it is the recorded one. */
  /** `different`: AWS answers that id is not the recorded resource (`-d1`). */
  f?: { seg: number; recovered?: boolean; different?: boolean };
  /** A segment's `leftLiveReads`: a stopped pass saved a copy it left live that reads B. */
  saved?: { seg: number };
  prevDeps?: { seg: number; reader: 'B' | 'R'; to: 'restore' | 'remove' };
  /**
   * Stacked in-place updates: an older segment updates U, a newer one S, which reads U. The newer
   * rollback puts S back unless `drift`, where S's record is neither copy (#9601).
   */
  su?: { older: number; newer: number; drift: boolean };
  /** Per segment: the nested Child row it journals, if any. */
  rows: Array<RowSpec | null>;
  child?: StackSpec;
}

export interface TopSpec {
  stack: StackSpec;
  revertFailed: boolean;
  /** Every segment is one deploy run's: the plan previews each child once per parent row. */
  sharedRun?: boolean;
}

const seg = (n: number) => fc.integer({ min: 0, max: n - 1 });
const opt = <T>(a: fc.Arbitrary<T>) => fc.option(a, { nil: undefined, freq: 4 });

export function stackSpec(nSeg: number, depth: number, maxDepth: number): fc.Arbitrary<StackSpec> {
  const base = fc.record({
    x: opt(
      fc.record({
        seg: seg(nSeg),
        mode: fc.constantFrom<XMode>('create-first', 'delete-first', 'failed-delete-first', 'old-delete-sent', 'own-update'),
        recreateOld: fc.boolean(),
      })
    ),
    g: opt(fc.record({ seg: seg(nSeg), already: fc.boolean() })),
    c: opt(
      fc.record({
        seg: seg(nSeg),
        vouched: fc.boolean(),
        act: fc.constantFrom<'create' | 'update' | 'revert'>('create', 'update', 'revert'),
        reader: fc.boolean(),
        readsX: fc.boolean(),
        shape: fc.constantFrom<'completed' | 'failed' | 'replaced'>('completed', 'failed', 'replaced'),
      })
    ),
    a: opt(fc.record({ seg: seg(nSeg), twin: fc.boolean() })),
    b: opt(fc.record({ seg: seg(nSeg), dep: fc.constantFrom<'A' | 'X' | 'none'>('A', 'X', 'none') })),
    r: opt(
      fc.record({
        target: fc.constantFrom<Target>('X', 'G', 'A'),
        custom: fc.boolean(),
        place: fc.constantFrom<NonNullable<StackSpec['r']>['place']>(
          'outside',
          'journaled',
          'journaled-revert',
          'failed',
          'created-same',
          'created-other',
          'created-other'
        ),
        seg: seg(nSeg),
        moves: fc.constantFrom<'fresh' | 'created' | 'none'>('fresh', 'fresh', 'created', 'created', 'none'),
        accepted: fc.boolean(),
      })
    ),
    ru: opt(fc.record({ seg: seg(nSeg) })),
    o: opt(fc.record({ target: fc.constantFrom<Target>('X', 'G', 'A') })),
    held: fc.boolean(),
    own: depth > 0 ? fc.boolean() : fc.constant(undefined),
    f: opt(fc.record({ seg: seg(nSeg), recovered: fc.boolean(), different: fc.boolean() })),
    // Rare, as a stopped pass is: present one time in eight.
    saved: fc.oneof(
      { arbitrary: fc.constant(undefined), weight: 7 },
      { arbitrary: fc.record({ seg: seg(nSeg) }), weight: 1 }
    ),
    su: opt(fc.record({ older: seg(nSeg), newer: seg(nSeg), drift: fc.boolean() })),
    prevDeps: opt(
      fc.record({
        seg: seg(nSeg),
        reader: fc.constantFrom<'B' | 'R'>('B', 'R'),
        to: fc.constantFrom<'restore' | 'remove'>('restore', 'remove'),
      })
    ),
    rows:
      depth < maxDepth
        ? fc.array(
            fc.option(fc.record({
                mode: fc.constantFrom<'skip' | 'revert'>('skip', 'revert'),
                reads: fc.constantFrom<'G' | 'X' | 'none'>('G', 'X', 'none'),
              }),
              {
              nil: null,
              freq: 3,
            }),
            { minLength: nSeg, maxLength: nSeg }
          )
        : fc.constant(Array.from({ length: nSeg }, () => null)),
  });
  return base.chain((spec): fc.Arbitrary<StackSpec> => {
    const n = spec.rows.filter((r) => r !== null).length;
    const s: StackSpec = { nSeg, ...spec };
    if (n === 0) return fc.constant<StackSpec>({ ...s, rows: s.rows.map(() => null) });
    return stackSpec(n, depth + 1, maxDepth).map((child): StackSpec => ({ ...s, child }));
  });
}

export const topSpec = (maxDepth: number): fc.Arbitrary<TopSpec> =>
  fc.record({
    stack: fc.constantFrom(1, 2, 2, 3, 3).chain((n) => stackSpec(n, 0, maxDepth)),
    revertFailed: fc.boolean(),
    sharedRun: fc.boolean(),
  });

const T = 'AWS::SNS::Topic';
const JD = 'AWS::Batch::JobDefinition';
const STACK = 'AWS::CloudFormation::Stack';
const CUSTOM = 'Custom::Reader';
const PLAIN = 'AWS::SSM::Parameter';
const arn = (p: string, n: number) => `arn:aws:batch:us-east-1:1:job-definition/${p.toLowerCase() || 'top'}-jd:${n}`;

const topic = (physicalId: string, tag: string, dependencies: string[] = []): ResourceState => ({
  physicalId,
  resourceType: T,
  properties: { Tag: tag },
  attributes: {},
  dependencies,
  provisionedBy: 'sdk',
});

export interface Built {
  states: Record<string, StackState>;
  journals: Record<string, RollbackJournal>;
  world: AwsWorld;
  revertFailed: boolean;
}

export function build(top: TopSpec): Built {
  const out: Built = {
    states: {},
    journals: {},
    world: { createIds: {}, movesTo: {}, updateAttributes: {} },
    revertFailed: top.revertFailed,
  };
  const runIds = Array.from({ length: top.stack.nSeg }, (_, i) => (top.sharedRun === true ? 'r1' : `r${i + 1}`));
  buildStack(out, 'S', '', top.stack, runIds, top.revertFailed);
  return out;
}

function buildStack(
  out: Built,
  stackName: string,
  p: string,
  spec: StackSpec,
  runIds: string[],
  revertFailed: boolean
): void {
  const nested = p !== '';
  const id = (name: string) => `${p}${name}`;
  const lower = (name: string) => id(name).toLowerCase();
  const segments: RollbackJournalSegment[] = runIds.map(
    (runId, i) =>
      ({
        runId,
        timestamp: i + 1,
        reason: nested && !(spec.own === true && i === runIds.length - 1) ? 'nested-pending-parent' : 'no-rollback-failure',
        initialDeploy: false,
        skipPrefix: false,
        operations: [],
      }) as unknown as RollbackJournalSegment
  );
  const failed = (i: number) => (segments[i]!.failedOperations ??= []);
  const resources: Record<string, ResourceState> = {};
  const listed: unknown[] = [];
  const oldIdOf: Partial<Record<Target, string>> = {};

  if (spec.x) {
    const X = id('X');
    const oldId = `${lower('X')}-old-1`;
    const newId = `${lower('X')}-new-2`;
    oldIdOf.X = oldId;
    out.world.createIds[X] = spec.x.recreateOld ? oldId : `${lower('X')}-fresh-3`;
    const prev = topic(oldId, 'old');
    const ops = segments[spec.x.seg]!;
    switch (spec.x.mode) {
      case 'create-first':
      case 'delete-first':
        resources[X] = topic(newId, 'new');
        ops.operations.push({
          logicalId: X,
          changeType: 'UPDATE',
          resourceType: T,
          provisionedBy: 'sdk',
          physicalId: newId,
          properties: { Tag: 'new' },
          previousState: prev,
          wasReplaced: true,
          ...(spec.x.mode === 'delete-first' && { oldDeletedBeforeCreate: true }),
        } as never);
        break;
      case 'failed-delete-first':
        resources[X] = topic(oldId, 'old');
        failed(spec.x.seg).push({
          logicalId: X,
          changeType: 'UPDATE',
          resourceType: T,
          provisionedBy: 'sdk',
          physicalId: oldId,
          previousState: prev,
          attemptedProperties: { Tag: 'new' },
          oldDeletedBeforeCreate: true,
        } as never);
        break;
      case 'old-delete-sent':
      case 'own-update':
        resources[X] = topic(oldId, 'old');
        failed(spec.x.seg).push({
          logicalId: X,
          changeType: 'UPDATE',
          resourceType: T,
          provisionedBy: spec.x.mode === 'own-update' ? 'cc-api' : 'sdk',
          physicalId: oldId,
          previousState: prev,
          attemptedProperties: { Tag: 'new' },
          ...(spec.x.mode === 'own-update' ? { ownUpdateMarked: true } : { replacementAttempt: 'old-delete-sent' }),
        } as never);
        break;
    }
    if (spec.held && (spec.x.mode === 'delete-first' || spec.x.mode === 'create-first')) {
      listed.push({ logicalId: id('Q'), supersededAt: 1, state: { ...topic(`${lower('Q')}-old-1`, 'old'), dependencies: [X] } });
    }
  }
  if (spec.g) {
    const G = id('G');
    oldIdOf.G = arn(p, 1);
    const jd = (rev: number, at: number): ResourceState => ({
      physicalId: `${lower('G')}-jd`,
      resourceType: JD,
      properties: { Revision: rev },
      attributes: { JobDefinitionArn: arn(p, at) },
      dependencies: [],
      provisionedBy: 'sdk',
    });
    resources[G] = spec.g.already ? jd(1, 3) : jd(2, 2);
    out.world.updateAttributes[G] = [{ JobDefinitionArn: arn(p, 3) }, { JobDefinitionArn: arn(p, 4) }];
    segments[spec.g.seg]!.operations.push({
      logicalId: G,
      changeType: 'UPDATE',
      resourceType: JD,
      provisionedBy: 'sdk',
      physicalId: `${lower('G')}-jd`,
      properties: { Revision: 2 },
      previousState: jd(1, 1),
    } as never);
  }
  if (spec.c) {
    const C = id('C');
    const role = (physicalId: string, tag: string, roleId: string): ResourceState => ({
      physicalId,
      resourceType: 'AWS::IAM::Role',
      properties: { Description: tag },
      attributes: { RoleId: roleId },
      dependencies: [],
      provisionedBy: 'sdk',
    });
    const copy = `${lower('C')}-copy-1`;
    resources[C] = role(copy, 'new', 'AROACOPYONE');
    if (spec.c.readsX === true && oldIdOf.X !== undefined) {
      resources[C] = {
        ...resources[C]!,
        properties: { Description: 'new', Ref: oldIdOf.X },
        dependencies: [id('X')],
      };
    }
    const last = segments.length - 1;
    const carried = segments[last]!;
    carried.recreatedCopies = { ...carried.recreatedCopies, [C]: { [`${lower('C')}-0`]: copy } };
    if (spec.c.vouched) {
      carried.recreatedLinks = {
        ...carried.recreatedLinks,
        [C]: [
          {
            from: spec.c.act !== 'create' && spec.c.shape === 'replaced' ? `${lower('C')}-old` : `${lower('C')}-0`,
            to: copy,
            identity: 'AROACOPYONE',
          },
        ],
      };
    }
    const cDeps = spec.c.readsX === true && oldIdOf.X !== undefined ? [id('X')] : [];
    const cPrevRole = role(`${lower('C')}-0`, spec.c.act === 'revert' ? 'old' : 'new', 'AROAORIGINAL');
    const cPrev = {
      ...cPrevRole,
      ...(cDeps.length > 0 && { properties: { ...cPrevRole.properties, Ref: oldIdOf.X } }),
      dependencies: cDeps,
    };
    if (spec.c.act !== 'create' && spec.c.shape === 'failed') {
      failed(spec.c.seg).push({
        logicalId: C,
        changeType: 'UPDATE',
        resourceType: 'AWS::IAM::Role',
        provisionedBy: 'sdk',
        physicalId: `${lower('C')}-0`,
        previousState: cPrev,
        attemptedProperties: { Description: 'new' },
      } as never);
    } else if (spec.c.act !== 'create' && spec.c.shape === 'replaced') {
      segments[spec.c.seg]!.operations.push({
        logicalId: C,
        changeType: 'UPDATE',
        resourceType: 'AWS::IAM::Role',
        provisionedBy: 'sdk',
        physicalId: `${lower('C')}-0`,
        wasReplaced: true,
        properties: { Description: 'new' },
        previousState: { ...cPrev, physicalId: `${lower('C')}-old`, attributes: { RoleId: 'AROAOLD' } },
      } as never);
    } else {
      segments[spec.c.seg]!.operations.push(
        (spec.c.act === 'create'
          ? {
              logicalId: C,
              changeType: 'CREATE',
              resourceType: 'AWS::IAM::Role',
              provisionedBy: 'sdk',
              physicalId: `${lower('C')}-0`,
              properties: { Description: 'new' },
            }
          : {
              logicalId: C,
              changeType: 'UPDATE',
              resourceType: 'AWS::IAM::Role',
              provisionedBy: 'sdk',
              physicalId: `${lower('C')}-0`,
              properties: { Description: 'new' },
              // An in-place revert sends the old values: it reads the copy's identity first (#9445).
              previousState: role(`${lower('C')}-0`, spec.c.act === 'revert' ? 'old' : 'new', 'AROAORIGINAL'),
            }) as never
      );
    }
    if (spec.c.reader && spec.c.seg < last) {
      const D = id('D');
      resources[D] = { ...topic(`${lower('D')}-1`, 'new', [C]) };
      segments[last]!.operations.push({
        logicalId: D,
        changeType: 'UPDATE',
        resourceType: 'AWS::SNS::Topic',
        provisionedBy: 'sdk',
        physicalId: `${lower('D')}-1`,
        properties: { Tag: 'new' },
        previousState: topic(`${lower('D')}-1`, 'old', [C]),
      } as never);
    }
  }
  if (spec.a) {
    const A = id('A');
    oldIdOf.A = `${lower('A')}-only-1`;
    resources[A] = topic(oldIdOf.A, 'new');
    segments[spec.a.seg]!.operations.push({
      logicalId: A,
      changeType: 'UPDATE',
      resourceType: T,
      provisionedBy: 'sdk',
      physicalId: oldIdOf.A,
      properties: { Tag: 'new' },
      previousState: topic(oldIdOf.A, 'old'),
    } as never);
    if (spec.a.twin === true) {
      resources[id('ATwin')] = topic(oldIdOf.A, 'twin');
      segments[spec.a.seg]!.operations.push({
        logicalId: id('ATwin'),
        changeType: 'UPDATE',
        resourceType: T,
        provisionedBy: 'sdk',
        physicalId: oldIdOf.A,
        properties: { Tag: 'twin' },
        previousState: topic(oldIdOf.A, 'twin-old'),
      } as never);
    }
  }
  const depsOf = (name: string, target: string | undefined): string[] => {
    const deps = target === undefined || resources[id(target)] === undefined ? [] : [id(target)];
    const pd = spec.prevDeps;
    if (pd?.reader === name && deps.length > 0) {
      segments[pd.seg]!.previousDependencies = {
        ...segments[pd.seg]!.previousDependencies,
        [id(name)]: pd.to === 'restore' ? deps : [],
      };
      return pd.to === 'restore' ? [] : deps;
    }
    return deps;
  };
  if (spec.b) {
    const B = id('B');
    const target = spec.b.dep === 'none' ? undefined : spec.b.dep;
    resources[B] = {
      ...topic(`${lower('B')}-created-1`, 'new', depsOf('B', target)),
      properties: { Tag: 'new', ...(target && oldIdOf[target] && { Ref: oldIdOf[target] }) },
    };
    segments[spec.b.seg]!.operations.push({
      logicalId: B,
      changeType: 'CREATE',
      resourceType: T,
      provisionedBy: 'sdk',
      physicalId: `${lower('B')}-created-1`,
      properties: resources[B]!.properties,
    } as never);
    if (spec.saved) {
      const physicalId = `${lower('B')}-created-1`;
      const leftBy = [{ logicalId: id('Saved'), physicalId: `${lower('Saved')}-1`, resourceType: T, reads: [B] }];
      segments[spec.saved.seg]!.leftLiveReads = [{ logicalId: B, physicalId, readers: [], leftBy }];
    }
  }
  const readerRecord = (name: string, target: Target, custom: boolean): ResourceState | undefined => {
    if (oldIdOf[target] === undefined) return undefined;
    const type = custom ? CUSTOM : PLAIN;
    return {
      physicalId: `${lower(name)}-1`,
      resourceType: type,
      properties: {
        ...(custom && { ServiceToken: 'arn:aws:lambda:us-east-1:1:function:h' }),
        Target: oldIdOf[target],
      },
      attributes: {},
      dependencies: depsOf(name, target),
      provisionedBy: 'sdk',
    };
  };
  if (spec.r) {
    const R = id('R');
    const r = readerRecord('R', spec.r.target, spec.r.custom);
    if (r) {
      resources[R] = r;
      const createdId = spec.r.place === 'created-same' ? r.physicalId : `${lower('R')}-0`;
      if (spec.r.moves === 'fresh') out.world.movesTo[R] = `${lower('R')}-2`;
      if (spec.r.moves === 'created') out.world.movesTo[R] = createdId;
      if (spec.r.place === 'created-same' || spec.r.place === 'created-other') {
        segments[spec.r.seg]!.operations.push({
          logicalId: R,
          changeType: 'CREATE',
          resourceType: r.resourceType,
          provisionedBy: 'sdk',
          physicalId: createdId,
          properties: r.properties,
        } as never);
      } else if (spec.r.place === 'journaled' || spec.r.place === 'journaled-revert') {
        const prev = structuredClone(r);
        if (spec.r.place === 'journaled-revert') prev.properties = { ...prev.properties, Prev: 'y' };
        segments[spec.r.seg]!.operations.push({
          logicalId: R,
          changeType: 'UPDATE',
          resourceType: r.resourceType,
          provisionedBy: 'sdk',
          physicalId: r.physicalId,
          properties: r.properties,
          previousState: prev,
        } as never);
      } else if (spec.r.place === 'failed') {
        failed(spec.r.seg).push({
          logicalId: R,
          changeType: 'UPDATE',
          resourceType: r.resourceType,
          provisionedBy: 'sdk',
          physicalId: r.physicalId,
          previousState: structuredClone(r),
          attemptedProperties: { ...r.properties, Extra: 'x' },
          ...(spec.r.accepted === true && { acceptedWrite: true }),
        } as never);
      }
    }
  }
  if (spec.ru && spec.r && spec.ru.seg !== spec.r.seg && resources[id('R')] !== undefined) {
    const r = resources[id('R')]!;
    segments[spec.ru.seg]!.operations.push({
      logicalId: id('R'),
      changeType: 'UPDATE',
      resourceType: r.resourceType,
      provisionedBy: 'sdk',
      physicalId: r.physicalId,
      properties: r.properties,
      previousState: { ...structuredClone(r), properties: { ...r.properties, Older: 'y' } },
    } as never);
  }
  if (spec.o) {
    const O = id('O');
    const o = readerRecord('O', spec.o.target, true);
    if (o) {
      resources[O] = o;
      out.world.movesTo[O] = `${lower('O')}-2`;
    }
  }
  if (spec.f) {
    const F = id('F');
    resources[F] = topic(`${lower('F')}-other-1`, 'new');
    failed(spec.f.seg).push({
      logicalId: F,
      changeType: 'CREATE',
      resourceType: T,
      provisionedBy: 'sdk',
      physicalId: `${lower('F')}-${spec.f.different === true ? 'd1' : '1'}`,
      attemptedProperties: { Tag: 'new' },
      ...(spec.f.recovered === true && { physicalIdRecoveredFromError: true }),
    } as never);
  }
  if (spec.su && spec.su.older < spec.su.newer) {
    const [U, S] = [id('U'), id('S')];
    const u = `${lower('U')}-1`;
    resources[U] = topic(u, 'new');
    segments[spec.su.older]!.operations.push({
      logicalId: U,
      changeType: 'UPDATE',
      resourceType: T,
      provisionedBy: 'sdk',
      physicalId: u,
      properties: { Tag: 'new' },
      previousState: topic(u, 'old'),
    } as never);
    const sRecord = (raw: string): ResourceState => ({
      physicalId: `${lower('S')}-1`,
      resourceType: PLAIN,
      properties: { Target: u, Raw: raw },
      attributes: {},
      dependencies: [U],
      provisionedBy: 'sdk',
    });
    resources[S] = sRecord(spec.su.drift ? 'other' : 'new');
    segments[spec.su.newer]!.operations.push({
      logicalId: S,
      changeType: 'UPDATE',
      resourceType: PLAIN,
      provisionedBy: 'sdk',
      physicalId: `${lower('S')}-1`,
      properties: { Target: u, Raw: 'new' },
      previousState: sRecord('old'),
    } as never);
  }
  const childRuns: string[] = [];
  if (spec.child) {
    const C = id('Child');
    const childName = `${stackName}~${C}`;
    // One record: it reads whatever any of its rows reads, of what this stack holds.
    const reads = (['G', 'X'] as const).filter(
      (t) => spec.rows.some((r) => r?.reads === t) && oldIdOf[t] !== undefined
    );
    const params = (v: string, on: readonly Target[]) => ({
      Parameters: { P: v, ...Object.fromEntries(on.map((t) => [`Ref${t}`, oldIdOf[t]])) },
    });
    const record = (v: string, on: readonly Target[]): ResourceState => ({
      physicalId: `arn:aws:cloudformation:us-east-1:1:stack/${childName.replace(/~/g, '-')}/id`,
      resourceType: STACK,
      properties: params(v, on),
      attributes: {},
      dependencies: on.map(id),
      provisionedBy: 'sdk',
    });
    resources[C] = record('cur', reads);
    spec.rows.forEach((row, i) => {
      if (row === null) return;
      childRuns.push(runIds[i]!);
      const def = reads;
      segments[i]!.operations.push({
        logicalId: C,
        changeType: 'UPDATE',
        resourceType: STACK,
        provisionedBy: 'sdk',
        physicalId: resources[C]!.physicalId,
        properties: params('cur', def),
        previousState: record(row.mode === 'skip' ? 'cur' : `v${i}`, def),
      } as never);
    });
    buildStack(out, childName, `${p}K`, spec.child, childRuns, revertFailed);
  }
  for (const s of segments) if (s.failedOperations?.length === 0) delete s.failedOperations;
  out.states[stackName] = stackState(stackName, resources, listed.length > 0 ? ({ supersededResources: listed } as never) : {});
  out.journals[stackName] = journalOf(stackName, segments);
}
