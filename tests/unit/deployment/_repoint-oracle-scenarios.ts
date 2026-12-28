/**
 * go-to-k/cdkd#9562 oracle: generated journals over the dimensions a re-point interacts with, for
 * a top-level stack and its nested children (depth 1 and 2). Each stack's logical ids carry the
 * stack's prefix (`''`, `K`, `KK`), so a delete or refusal names its stack by its id alone.
 */
import fc from 'fast-check';
import type { RollbackJournal, RollbackJournalSegment } from '../../../src/types/rollback-journal.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { journalOf, stackState, type AwsWorld, type FailOn } from './_repoint-oracle-world.js';

export type XMode = 'create-first' | 'delete-first' | 'failed-delete-first' | 'old-delete-sent' | 'own-update';
export type Target = 'X' | 'G' | 'A' | 'C';
export type Failing = 'X' | 'R' | 'G' | 'A' | 'B' | 'F' | 'O';

export interface RowSpec {
  /** `skip`: the row's record is what its op restores; `revert`: it differs. */
  mode: 'skip' | 'revert';
  /** The row passes G's revision or X's id as a parameter, so G's or X's reversal moves it. */
  reads: 'G' | 'X' | 'none';
}

export interface StackSpec {
  nSeg: number;
  /** `retain`: the new copy's `UpdateReplacePolicy: Retain`, so a reversal leaves it untracked. */
  x?: { seg: number; mode: XMode; recreateOld: boolean; retain?: boolean };
  g?: { seg: number; already: boolean };
  a?: { seg: number };
  b?: { seg: number; dep: 'A' | 'X' | 'none' };
  r?: {
    target: Target;
    custom: boolean;
    /** `created-*`: an older segment's CREATE recorded the same id as the record, or another one. */
    place: 'outside' | 'journaled' | 'journaled-revert' | 'failed' | 'created-same' | 'created-other';
    seg: number;
    /** What a custom reader's update answers: a fresh id, the id its CREATE recorded, or its own. */
    moves: 'fresh' | 'created' | 'none';
    /** R's record reads X's new copy, which its own segment's or an older one's replacement made. */
    onNew?: boolean;
  };
  /**
   * Another segment's completed in-place UPDATE of R, on the id R's record holds: a newer
   * segment's move of R leaves that older update's record on another copy (D4).
   */
  ru?: { seg: number; more?: number[] };
  /** Another segment's completed in-place UPDATE of X, on the id X's record held then. */
  xu?: { seg: number };
  /** A resource this deploy created that reads X's new copy; R may read it in turn. */
  c?: { seg: number };
  /** A custom resource whose revert answers X's new physical id once X's reversal ran. */
  y?: { seg: number };
  /** The call AWS fails for one logical id of this stack. */
  fail?: { who: Failing; on: FailOn };
  /** A nested stack this deploy CREATED, so its rollback deletes it with what it holds. */
  childNew?: { seg: number };
  o?: { target: Target };
  held: boolean;
  /**
   * A nested stack's newest segment is its own failed deploy's, not one pending its parent, so its
   * failed ops replay with the parent's revert of that run.
   */
  own?: boolean;
  f?: { seg: number };
  prevDeps?: { seg: number; reader: 'B' | 'R'; to: 'restore' | 'remove' };
  /** Per segment: the nested Child row it journals, if any. */
  rows: Array<RowSpec | null>;
  child?: StackSpec;
}

export interface TopSpec {
  stack: StackSpec;
  revertFailed: boolean;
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
        retain: fc.boolean(),
      })
    ),
    g: opt(fc.record({ seg: seg(nSeg), already: fc.boolean() })),
    a: opt(fc.record({ seg: seg(nSeg) })),
    b: opt(fc.record({ seg: seg(nSeg), dep: fc.constantFrom<'A' | 'X' | 'none'>('A', 'X', 'none') })),
    r: opt(
      fc.record({
        target: fc.constantFrom<Target>('X', 'G', 'A', 'C'),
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
        onNew: fc.boolean(),
      })
    ),
    ru: opt(fc.record({ seg: seg(nSeg), more: fc.array(seg(nSeg), { maxLength: 2 }) })),
    xu: opt(fc.record({ seg: seg(nSeg) })),
    fail: opt(
      fc.record({
        who: fc.constantFrom<Failing>('X', 'X', 'R', 'R', 'G', 'A', 'B', 'F', 'O'),
        on: fc.constantFrom<FailOn>('update', 'create', 'create-made', 'delete'),
      })
    ),
    c: opt(fc.record({ seg: seg(nSeg) })),
    y: opt(fc.record({ seg: seg(nSeg) })),
    childNew: opt(fc.record({ seg: seg(nSeg) })),
    o: opt(fc.record({ target: fc.constantFrom<Target>('X', 'G', 'A') })),
    held: fc.boolean(),
    own: depth > 0 ? fc.boolean() : fc.constant(undefined),
    f: opt(fc.record({ seg: seg(nSeg) })),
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
    world: { createIds: {}, movesTo: {}, updateAttributes: {}, fails: {} },
    revertFailed: top.revertFailed,
  };
  const runIds = Array.from({ length: top.stack.nSeg }, (_, i) => `r${i + 1}`);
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
        resources[X] = {
          ...topic(newId, 'new'),
          ...(spec.x.retain === true && { updateReplacePolicy: 'Retain' as const }),
        };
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
  if (spec.xu && spec.x && spec.xu.seg !== spec.x.seg) {
    const X = id('X');
    const replaced = spec.x.mode === 'create-first' || spec.x.mode === 'delete-first';
    const onId = spec.xu.seg > spec.x.seg ? resources[X]!.physicalId : oldIdOf.X!;
    const tag = spec.xu.seg > spec.x.seg && replaced ? 'new' : 'old';
    segments[spec.xu.seg]!.operations.push({
      logicalId: X,
      changeType: 'UPDATE',
      resourceType: T,
      provisionedBy: 'sdk',
      physicalId: onId,
      properties: { Tag: tag },
      previousState: { ...topic(onId, tag), properties: { Tag: tag, Older: 'y' } },
    } as never);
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
  }
  const xNewId =
    spec.x?.mode === 'create-first' || spec.x?.mode === 'delete-first' ? resources[id('X')]!.physicalId : undefined;
  if (spec.c && xNewId !== undefined) {
    const C = id('C');
    oldIdOf.C = `${lower('C')}-created-1`;
    // X's new copy exists from its own segment on.
    const reads = spec.c.seg >= spec.x!.seg ? xNewId : oldIdOf.X!;
    resources[C] = { ...topic(oldIdOf.C, 'new', [id('X')]), resourceType: PLAIN, properties: { Target: reads } };
    segments[spec.c.seg]!.operations.push({
      logicalId: C,
      changeType: 'CREATE',
      resourceType: PLAIN,
      provisionedBy: 'sdk',
      physicalId: oldIdOf.C,
      properties: resources[C]!.properties,
    } as never);
  }
  if (spec.y && xNewId !== undefined) {
    const Y = id('Y');
    const props = (target: string) => ({ ServiceToken: 'arn:aws:lambda:us-east-1:1:function:h', Target: target });
    resources[Y] = { ...topic(`${lower('Y')}-1`, 'new'), resourceType: CUSTOM, properties: props('none') };
    out.world.movesTo[Y] = xNewId;
    // Completed before X's replacement: its revert waits for X's re-create all the same.
    segments[spec.y.seg]!.operations.unshift({
      logicalId: Y,
      changeType: 'UPDATE',
      resourceType: CUSTOM,
      provisionedBy: 'sdk',
      physicalId: `${lower('Y')}-1`,
      properties: props('none'),
      previousState: { ...resources[Y]!, properties: props(oldIdOf.X!), dependencies: [id('X')] },
    } as never);
  }
  const depsOf = (name: string, target: string | undefined): string[] => {
    const deps = target === undefined || resources[id(target)] === undefined ? [] : [id(target)];
    const pd = spec.prevDeps;
    // A dependency on C, which a journaled deploy created, is never one from before it.
    if (pd?.reader === name && deps.length > 0 && target !== 'C') {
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
    const r =
      spec.r.target === 'C' && !(spec.c !== undefined && spec.c.seg <= spec.r.seg)
        ? undefined
        : readerRecord('R', spec.r.target, spec.r.custom);
    // C did not exist before the deploy that created it: only an older segment's C is read before.
    const readsNewC = spec.r.target === 'C' && !(spec.c !== undefined && spec.c.seg < spec.r.seg);
    const onNewX = spec.r.onNew === true && spec.r.target === 'X' && xNewId !== undefined && spec.r.seg >= spec.x!.seg;
    if (r && onNewX) r.properties = { ...r.properties, Target: xNewId };
    const before = (rec: ResourceState): ResourceState =>
      // Before the deploy that made X's new copy, R read nothing: that deploy added the reference.
      readsNewC || (onNewX && spec.r!.seg === spec.x!.seg)
        ? { ...rec, properties: { ...rec.properties, Target: 'none' }, dependencies: [] }
        : rec;
    // Every deploy since C's journals its ops: an unjournaled reader of C has no deploy to come from.
    if (r && !(spec.r.target === 'C' && spec.r.place === 'outside')) {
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
        const prev = before(structuredClone(r));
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
          previousState: before(structuredClone(r)),
          attemptedProperties: { ...r.properties, Extra: 'x' },
        } as never);
      }
    }
  }
  if (spec.ru && spec.r && resources[id('R')] !== undefined) {
    const r = resources[id('R')]!;
    const segs = [...new Set([spec.ru.seg, ...(spec.ru.more ?? [])])].filter((k) => k !== spec.r!.seg);
    for (const k of segs) {
      const noC = spec.r.target === 'C' && !(spec.c !== undefined && spec.c.seg <= k);
      segments[k]!.operations.push({
        logicalId: id('R'),
        changeType: 'UPDATE',
        resourceType: r.resourceType,
        provisionedBy: 'sdk',
        physicalId: r.physicalId,
        properties: noC
          ? { ...r.properties, Target: 'none' }
          : r.properties['Target'] === xNewId && k < spec.x!.seg
            ? { ...r.properties, Target: oldIdOf.X }
            : r.properties,
        previousState: {
          ...structuredClone(r),
          properties: {
            ...r.properties,
            Older: `y${k}`,
            ...(spec.r.target === 'C' && !(spec.c !== undefined && spec.c.seg < k) && { Target: 'none' }),
          },
        },
      } as never);
    }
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
      physicalId: `${lower('F')}-1`,
      attemptedProperties: { Tag: 'new' },
    } as never);
  }
  if (spec.childNew) {
    const N = id('N');
    const childName = `${stackName}~${N}`;
    resources[N] = {
      physicalId: `arn:aws:cloudformation:us-east-1:1:stack/${childName.replace(/~/g, '-')}/id`,
      resourceType: STACK,
      properties: { Parameters: { P: 'new' } },
      attributes: {},
      dependencies: [],
      provisionedBy: 'sdk',
    };
    segments[spec.childNew.seg]!.operations.push({
      logicalId: N,
      changeType: 'CREATE',
      resourceType: STACK,
      provisionedBy: 'sdk',
      physicalId: resources[N]!.physicalId,
      properties: resources[N]!.properties,
    } as never);
    out.states[childName] = stackState(childName, { [`${N}T`]: topic(`${lower('N')}t-1`, 'new') });
  }
  if (spec.fail && resources[id(spec.fail.who)] !== undefined) out.world.fails[id(spec.fail.who)] = spec.fail.on;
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
