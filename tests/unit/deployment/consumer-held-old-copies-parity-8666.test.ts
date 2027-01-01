/**
 * go-to-k/cdkd#8666: `cdkd diff`, the deploy's change summary and both
 * `--require-approval` gates count an old copy held for consumers
 * (go-to-k/cdkd#7017) as deleted exactly when the deploy's cleanup of the same
 * stack selection deletes it (`carriedNotHeldByConsumers`).
 *
 * The population is every combination of: the entry held or not; a consumer
 * absent, outside the run, selected, or in the run only as the dependency of a
 * selected stack (`cdkd deploy` without `-e` runs it); its records naming the old copy
 * or not; it reading the producer by `Fn::ImportValue`, `Fn::GetStackOutput`
 * or not at all; the read succeeding, its `getState` failing or the listing
 * failing; and the producer's live record sharing the needle or not; the
 * reader the consumer itself or a nested stack of it. A stack
 * inside the selection deploys before the held cleanup reads it, so the
 * deploy model reads its records as moved off the old copy.
 *
 * Every entry point is driven from its own input selection: the diff's
 * `keptOldCopiesReaders` (selection by stack and region), the engine's
 * `oldCopiesKeptByThisDeploy` (`options.inRunStacks`) into
 * `plannedChangeCounts`, `requireOldCopiesApproval` and
 * `requireDeploymentApproval`. With every read answered they equal the
 * deploy; a failed read keeps the entry at the deploy but lists it in the
 * preview (the cleanup reads again and may delete it), so the preview is then
 * a superset, never a subset.
 */
import { describe, expect, it, vi } from 'vite-plus/test';
import { carriedNotHeldByConsumers } from '../../../src/deployment/deploy-engine/consumer-held-superseded.js';
import { oldCopiesKeptByThisDeploy } from '../../../src/deployment/deploy-engine/consumer-held-superseded.js';
import { keptOldCopiesReaders } from '../../../src/cli/commands/diff-recursive/kept-old-copies.js';
import {
  keptOldCopies,
  pendingOldCopyDeletes,
} from '../../../src/analyzer/destructive-changes.js';
import { plannedChangeCounts } from '../../../src/deployment/deploy-engine/deploy-flow/change-summary.js';
import {
  requireDeploymentApproval,
  requireOldCopiesApproval,
} from '../../../src/deployment/deployment-approval.js';
import { inRunStackKey } from '../../../src/deployment/export-change-guard.js';
import type { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import type {
  ResourceState,
  StackState,
  SupersededResourceRecord,
} from '../../../src/types/state.js';

const REGION = 'us-east-1';
const OLD_URL = 'https://sqs.us-east-1.amazonaws.com/111122223333/app-q1';
const NEW_URL = 'https://sqs.us-east-1.amazonaws.com/111122223333/app-q2';
const OTHER_URL = 'https://sqs.us-east-1.amazonaws.com/111122223333/app-other1';

/** `viaDependent`: in the deploy's run only as a dependency of a selected stack. */
type Where = 'none' | 'outside' | 'inRun' | 'viaDependent';
type Reads = 'imports' | 'outputReads' | 'none';
type Fault = 'ok' | 'getState' | 'list';
interface Case {
  held: boolean;
  where: Where;
  names: boolean;
  reads: Reads;
  fault: Fault;
  shared: boolean;
  /** The reader is a nested stack of `Cons`, which deploys with its root. */
  nested?: boolean;
}

const queue = (physicalId: string): ResourceState =>
  ({
    physicalId,
    resourceType: 'AWS::SQS::Queue',
    properties: {},
    attributes: {},
  }) as unknown as ResourceState;

function producerState(c: Case): StackState {
  const old: SupersededResourceRecord = {
    logicalId: 'Q',
    supersededAt: 1,
    state: queue(OLD_URL),
    ...(c.held && { heldForConsumers: true as const }),
  };
  // A second, unheld entry the deploy always deletes.
  const other: SupersededResourceRecord = { logicalId: 'Other', supersededAt: 1, state: queue(OTHER_URL) };
  return {
    version: 18,
    stackName: 'Prod',
    region: REGION,
    resources: {
      Q: queue(NEW_URL),
      // A live record still spelling the old URL makes it no needle.
      ...(c.shared && { Keep: { ...queue('keep'), properties: { Url: OLD_URL } } }),
    },
    outputs: {},
    supersededResources: [old, other],
    lastModified: 0,
  } as unknown as StackState;
}

function consumerState(c: Case, deployed: boolean): StackState {
  const ref = { sourceStack: 'Prod', sourceRegion: REGION, exportName: 'Prod:Url' };
  const url = c.names && !deployed ? OLD_URL : NEW_URL;
  return {
    version: 18,
    stackName: 'Cons',
    region: REGION,
    resources: {
      Fn: {
        physicalId: 'fn',
        resourceType: 'AWS::Lambda::Function',
        properties: { Environment: { Variables: { QURL: url } } },
        attributes: {},
      },
    },
    outputs: {},
    ...(c.reads === 'imports' && { imports: [ref] }),
    ...(c.reads === 'outputReads' && { outputReads: [{ ...ref, outputName: 'Url' }] }),
    lastModified: 0,
  } as unknown as StackState;
}

/** The bucket as read before the run (`deployed` false) or at the held cleanup. */
function backend(c: Case, atCleanup: boolean) {
  const listStacks = vi.fn(async () => {
    if (c.fault === 'list') throw new Error('AccessDenied: s3:ListBucket');
    return [
      { stackName: 'Prod', region: REGION },
      ...(c.where === 'none'
        ? []
        : [{ stackName: c.nested === true ? 'Cons~Kid' : 'Cons', region: REGION }]),
    ];
  });
  const getState = vi.fn(async (name: string) => {
    if (name === 'Prod') throw new Error('the producer reads itself');
    if (c.fault === 'getState') throw new Error('AccessDenied: s3:GetObject');
    return { state: consumerState(c, atCleanup && inRun(c)), etag: 'e' };
  });
  return { listStacks, getState };
}

function engineOver(c: Case, atCleanup: boolean): DeployEngine {
  return {
    stackRegion: REGION,
    stateBackend: backend(c, atCleanup),
    logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn() },
    options: {
      inRunStacks: new Set([
        inRunStackKey('Prod', REGION),
        ...(inRun(c) ? [inRunStackKey('Cons', REGION)] : []),
        ...(c.where === 'viaDependent' ? [inRunStackKey('Dep', REGION)] : []),
      ]),
    },
  } as unknown as DeployEngine;
}

/** In the deploy's run, so deployed (and moved off the old copy) before the held cleanup. */
const inRun = (c: Case): boolean => c.where === 'inRun' || c.where === 'viaDependent';

/** The app's stacks as `cdkd diff` resolves them; `Dep` depends on `Cons`. */
const appStack = (stackName: string, dependencyIds: string[] = []) => ({
  stackName,
  artifactId: stackName,
  region: REGION,
  template: { Resources: {} },
  dependencyIds,
});
const app = { Prod: appStack('Prod'), Cons: appStack('Cons'), Dep: appStack('Dep', ['Cons']) };

const population: Case[] = [];
for (const held of [true, false])
  for (const where of ['none', 'outside', 'inRun', 'viaDependent'] as const)
    for (const names of [true, false])
      for (const reads of ['imports', 'outputReads', 'none'] as const)
        for (const fault of ['ok', 'getState', 'list'] as const)
          for (const shared of [true, false])
            for (const nested of [true, false])
              population.push({ held, where, names, reads, fault, shared, nested });

const ids = (list: { logicalId: string }[]): string[] => list.map((e) => e.logicalId).sort();

async function deployDeletes(c: Case): Promise<string[]> {
  const state = producerState(c);
  return ids(
    await carriedNotHeldByConsumers(
      engineOver(c, true),
      'Prod',
      state.supersededResources ?? [],
      state.resources
    )
  );
}

async function previews(c: Case): Promise<Record<string, string[]>> {
  const state = producerState(c);
  // The diff's own input: the stacks named, resolved over the app's stacks.
  const selected = [
    app.Prod,
    ...(c.where === 'inRun' ? [app.Cons] : []),
    ...(c.where === 'viaDependent' ? [app.Dep] : []),
  ];
  const diffBackend = backend(c, false);
  const diffKept = await keptOldCopiesReaders(diffBackend, selected, Object.values(app), async () => REGION)(
    'Prod',
    REGION
  )(state);
  const diff = ids(pendingOldCopyDeletes('Prod', state, diffKept));

  const engine = engineOver(c, false);
  const kept = await oldCopiesKeptByThisDeploy(engine, 'Prod', state);
  const counts = plannedChangeCounts([], state, undefined, kept);
  // The count of the summary line, as an id list of the same length.
  const summary = diff.length === (counts.oldCopies ?? 0) ? diff : ['count mismatch'];
  expect(counts.oldCopiesKept ?? 0).toBe(keptOldCopies('Prod', state, kept).length);

  const asked: string[][] = [];
  const approveDeployment = Object.assign(
    vi.fn(async (request: { destructiveChanges: { logicalId: string; oldCopy?: true }[] }) => {
      asked.push(ids(request.destructiveChanges.filter((d) => d.oldCopy === true)));
      return true;
    }),
    { autoApproves: false }
  );
  const options = { requireApproval: 'destructive' as const, approveDeployment };
  await requireOldCopiesApproval({ options, stackName: 'Prod', state, keptForConsumers: kept });
  const noChangeGate = asked.pop() ?? [];
  await requireDeploymentApproval({
    options: options as never,
    stackName: 'Prod',
    changes: [],
    records: state.resources,
    supersededResources: state.supersededResources,
    keptForConsumers: kept,
    template: { Resources: {} },
  });
  const changeGate = asked.pop() ?? [];
  return { diff, summary, noChangeGate, changeGate };
}

describe('old copies held for consumers: preview and gates match the deploy (#8666)', () => {
  it('covers the whole population, with a floor per verdict', async () => {
    let kept = 0;
    let deleted = 0;
    let superset = 0;
    for (const c of population) {
      const deploy = await deployDeletes(c);
      const got = await previews(c);
      for (const [entry, preview] of Object.entries(got)) {
        const label = `${entry} ${JSON.stringify(c)}`;
        if (c.fault === 'ok') {
          expect(preview, label).toEqual(deploy);
        } else {
          // Never under-ask: everything the deploy deletes is listed.
          expect(deploy.every((id) => preview.includes(id)), label).toBe(true);
        }
      }
      if (c.fault === 'ok' && !deploy.includes('Q')) kept++;
      if (c.fault === 'ok' && deploy.includes('Q')) deleted++;
      if (c.fault !== 'ok' && !deploy.includes('Q') && got.diff!.includes('Q')) superset++;
    }
    expect(population.length).toBe(576);
    // Each verdict is reached: kept for an outside consumer, deleted otherwise,
    // and an unread record listed by the preview while the deploy keeps it.
    // Exact counts, so a branch of the population that drops out fails here.
    expect({ kept, deleted, superset }).toEqual({ kept: 8, deleted: 184, superset: 168 });
  });

  it('keeps exactly the held entry an outside consumer names, and names it', async () => {
    const c: Case = {
      held: true,
      where: 'outside',
      names: true,
      reads: 'imports',
      fault: 'ok',
      shared: false,
    };
    const state = producerState(c);
    const kept = await oldCopiesKeptByThisDeploy(engineOver(c, false), 'Prod', state);
    expect(keptOldCopies('Prod', state, kept)).toEqual([
      { stackName: 'Prod', logicalId: 'Q', resourceType: 'AWS::SQS::Queue', heldBy: ['Cons'] },
    ]);
    expect(ids(pendingOldCopyDeletes('Prod', state, kept))).toEqual(['Other']);
  });

  it('reads no state when no entry is held for consumers', async () => {
    const c: Case = {
      held: false,
      where: 'outside',
      names: true,
      reads: 'imports',
      fault: 'ok',
      shared: false,
    };
    const engine = engineOver(c, false);
    const diffBackend = backend(c, false);
    const regionOf = vi.fn(async () => REGION);
    const state = producerState(c);
    expect((await oldCopiesKeptByThisDeploy(engine, 'Prod', state)).size).toBe(0);
    expect(
      (await keptOldCopiesReaders(diffBackend, [app.Prod], Object.values(app), regionOf)('Prod', REGION)(state))
        .size
    ).toBe(0);
    expect(engine.stateBackend.listStacks).not.toHaveBeenCalled();
    expect(diffBackend.listStacks).not.toHaveBeenCalled();
    expect(regionOf).not.toHaveBeenCalled();
  });

  // The diff keys its run by (stack, region) as the deploy's `inRunStacks`
  // does: a same-named stack in another region is another stack.
  it('keys the run by stack and region', async () => {
    const c: Case = {
      held: true,
      where: 'outside',
      names: true,
      reads: 'imports',
      fault: 'ok',
      shared: false,
    };
    const state = producerState(c);
    const regions: Record<string, string> = { Prod: REGION, Cons: 'eu-west-1' };
    const regionOf = async (name: string) => regions[name] ?? REGION;
    // `Cons` in eu-west-1 is selected; the one in us-east-1 naming the copy is not.
    const diffBackend = backend(c, false);
    const kept = await keptOldCopiesReaders(
      diffBackend,
      [app.Prod, app.Cons],
      Object.values(app),
      regionOf
    )('Prod', REGION)(state);
    expect(keptOldCopies('Prod', state, kept).map((k) => k.heldBy)).toEqual([['Cons']]);
    // With `Cons` resolved to us-east-1 it is in the run, so not read.
    regions['Cons'] = REGION;
    const inRunKept = await keptOldCopiesReaders(
      backend(c, false),
      [app.Prod, app.Cons],
      Object.values(app),
      regionOf
    )('Prod', REGION)(state);
    expect(inRunKept.size).toBe(0);
  });

  it('does not read a stack of the selection', async () => {
    const c: Case = {
      held: true,
      where: 'inRun',
      names: true,
      reads: 'imports',
      fault: 'ok',
      shared: false,
    };
    const engine = engineOver(c, false);
    await oldCopiesKeptByThisDeploy(engine, 'Prod', producerState(c));
    expect(engine.stateBackend.getState).not.toHaveBeenCalled();
  });
});
