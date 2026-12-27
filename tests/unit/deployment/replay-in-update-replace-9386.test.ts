/**
 * go-to-k/cdkd#9386: a revert whose `update()` replaces the resource inside the provider, create
 * first. The save before the provider's delete points the record at the copy and lists the copy
 * being deleted superseded, so a kill at any point leaves every live copy named, the next deploy
 * keeps the copy, and a re-run of the rollback deletes nothing.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  replayFailedOperations,
  type CompletedOperation,
  type FailedOperation,
} from '../../../src/deployment/rollback-executor.js';
import { staleUpdateError } from '../../../src/deployment/rollback-executor/plan/classify.js';
import { segmentCleanupOptions } from '../../../src/deployment/rollback-executor/replay-moved-id-cleanup.js';
import { RevertWriteMarks } from '../../../src/deployment/rollback-executor/revert-write-marks.js';
import { secretResendOf } from '../../../src/deployment/secret-resends.js';
import { supersededResourcesOf } from '../../../src/deployment/superseded-resources.js';
import { CcCreateKeys } from '../../../src/deployment/cc-create-keys.js';
import type { UpdateContext } from '../../../src/types/resource.js';
import { driver, namedIds, nextDeploy, rec, OLD, TYPE } from './_replay-kill-driver.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const COPY = 'topic-copy';

/** The forward updated `Topic` in place; its revert's `update()` replaces it. */
const revertOp = (): CompletedOperation => ({
  logicalId: 'Topic',
  changeType: 'UPDATE',
  resourceType: TYPE,
  provisionedBy: 'sdk',
  physicalId: OLD,
  previousState: rec(OLD, { properties: { DisplayName: 'before' } }),
});

const forwardRecord = () => rec(OLD, { properties: { DisplayName: 'after' } });

function replacing(
  d: ReturnType<typeof driver>,
  live: Set<string>,
  throwsAfterDelete = false,
  ignoresRetain = false
) {
  const provider = d.provider as typeof d.provider & { update?: unknown };
  provider.update = vi.fn(
    async (
      logicalId: string,
      physicalId: string,
      _type: string,
      desired: Record<string, unknown>,
      previous: Record<string, unknown>,
      context?: UpdateContext
    ) => {
      if (desired['DisplayName'] === previous['DisplayName']) {
        return { physicalId, wasReplaced: false, attributes: {} };
      }
      await context?.beforeReplace?.('create-first');
      live.add(COPY);
      const made = { physicalId: COPY, attributes: { TopicArn: COPY } };
      if (context?.retainOldOnReplace === true && !ignoresRetain) {
        return { ...made, wasReplaced: true };
      }
      try {
        await context?.beforeOldDelete?.(made);
        await d.provider.delete(logicalId, physicalId);
      } catch {
        return {
          ...made,
          wasReplaced: true,
          outcome: 'partial' as const,
          reason: 'not deleted',
        };
      }
      if (throwsAfterDelete) throw new Error('InternalFailure: the update failed after its delete');
      return { ...made, wasReplaced: true };
    }
  );
}

/** As the delete-first providers do: delete the record's resource, then create the copy. */
function deletingFirst(d: ReturnType<typeof driver>, live: Set<string>, cfnInPlace = false) {
  const provider = d.provider as typeof d.provider & { update?: unknown };
  provider.update = vi.fn(
    async (
      logicalId: string,
      physicalId: string,
      _type: string,
      desired: Record<string, unknown>,
      previous: Record<string, unknown>,
      context?: UpdateContext
    ) => {
      if (desired['DisplayName'] === previous['DisplayName']) {
        return { physicalId, wasReplaced: false, attributes: {} };
      }
      await context?.beforeReplace?.(
        'delete-first',
        cfnInPlace ? { cfnUpdatesInPlace: true } : undefined
      );
      await d.provider.delete(logicalId, physicalId);
      live.add(COPY);
      return { physicalId: COPY, attributes: { TopicArn: COPY }, wasReplaced: true };
    }
  );
}

function capturingWarnings(d: ReturnType<typeof driver>): string[] {
  const warned: string[] = [];
  const logger = {
    ...d.ctx.logger,
    warn: (message: string) => {
      warned.push(message);
    },
    child: () => logger,
  } as unknown as typeof d.ctx.logger;
  d.ctx.logger = logger;
  return warned;
}

const retainedRecord = () =>
  rec(OLD, { properties: { DisplayName: 'after' }, updateReplacePolicy: 'Retain' });

const failedRevertOp = (): FailedOperation =>
  ({
    logicalId: 'Topic',
    changeType: 'UPDATE',
    resourceType: TYPE,
    provisionedBy: 'sdk',
    physicalId: OLD,
    previousState: rec(OLD, { properties: { DisplayName: 'before' } }),
    attemptedProperties: { DisplayName: 'after' },
  }) as FailedOperation;

describe('a killed revert whose update() replaces create-first leaves every copy named (#9386)', () => {
  it('the body saved before the delete names the copy and lists the old resource', async () => {
    const live = new Set([OLD]);
    const d = driver(live, { Topic: forwardRecord() });
    replacing(d, live);
    const result = await d.run([revertOp()]);
    expect(result.failures).toBe(0);
    expect(d.deleted).toEqual([OLD]);
    const before = d.kills.find((k) => k.at === `before deleting ${OLD}`)!;
    expect(before.saved.resources['Topic']?.physicalId).toBe(COPY);
    expect(before.saved.resources['Topic']?.properties).toEqual({
      DisplayName: 'before',
    });
    expect(before.saved.resources['Topic']?.attributes).toEqual({
      TopicArn: COPY,
    });
    expect(supersededResourcesOf(before.saved).map((e) => e.state.physicalId)).toEqual([OLD]);
    expect(before.saved.destroyUnsettled).toBeUndefined();
    expect(d.store.saved.resources['Topic']?.physicalId).toBe(COPY);
    expect(supersededResourcesOf(d.store.saved)).toEqual([]);
  });

  it('at every kill point from the copy on, each live copy is named; the next deploy keeps it', async () => {
    const live = new Set([OLD]);
    const d = driver(live, { Topic: forwardRecord() });
    replacing(d, live);
    await d.run([revertOp()]);
    const points = d.kills.filter((p) => p.at !== 'start');
    expect(points.some((p) => p.at === `after deleting ${OLD}`)).toBe(true);
    for (const point of points) {
      const named = namedIds(point.saved);
      for (const id of point.live) expect(named.has(id), `${point.at}: ${id}`).toBe(true);
      const next = await nextDeploy(point);
      expect(next.resources['Topic']?.physicalId, point.at).toBe(COPY);
    }
  });

  it('a re-run of the rollback after a kill deletes nothing', async () => {
    const live = new Set([OLD]);
    const d = driver(live, { Topic: forwardRecord() });
    // What `cdkd rollback`'s saves write: the revert's keys named unsettled on its record.
    const reverts = new RevertWriteMarks([revertOp()], { Topic: forwardRecord() });
    replacing(d, live);
    await d.run([revertOp()]);
    // At every kill point the record already names the copy, and a re-run has no in-run evidence
    // the copy is the op's: the revert is refused and the journal kept, the fail-and-keep cost of
    // #9435 (#9445). It still deletes nothing.
    const points = d.kills.filter((p) => p.at !== 'start').map((p) => p.at);
    expect(points).toEqual(['marker save', 'before deleting topic-old', 'after deleting topic-old', 'step save']);
    for (const point of d.kills.filter((p) => p.at !== 'start')) {
      const rerunLive = new Set(point.live);
      const saved =
        point.at === 'step save' ? point.saved.resources : reverts.overlay(point.saved.resources);
      const rerun = driver(rerunLive, structuredClone(saved), {
        base: structuredClone(supersededResourcesOf(point.saved)),
      });
      replacing(rerun, rerunLive);
      const result = await rerun.run([revertOp()]);
      expect(result.failures, point.at).toBe(1);
      expect(rerun.provider.delete, point.at).not.toHaveBeenCalled();
      expect(rerunLive.has(COPY), point.at).toBe(true);
      expect(rerun.store.saved.resources['Topic']?.physicalId, point.at).toBe(COPY);
    }
    expect(staleUpdateError(revertOp(), COPY, (s) => s, { region: 'us-east-1' }).message).toContain(
      '--orphan Topic'
    );
  });

  it('a re-point save that does not land sends no delete and keeps the old record', async () => {
    const live = new Set([OLD]);
    const state = { Topic: forwardRecord() };
    const d = driver(live, state, { failSave: true });
    replacing(d, live);
    await d.run([revertOp()]);
    expect(d.provider.delete).not.toHaveBeenCalled();
    expect(live.has(OLD)).toBe(true);
    expect(supersededResourcesOf(d.pending)).toEqual([]);
  });

  it('a driver that cannot list superseded copies marks the record instead', async () => {
    const live = new Set([OLD]);
    const d = driver(live, { Topic: forwardRecord() }, { unlisted: true });
    replacing(d, live);
    await d.run([revertOp()]);
    const before = d.kills.find((k) => k.at === `before deleting ${OLD}`)!;
    expect(before.saved.resources['Topic']?.physicalId).toBe(OLD);
    expect(before.saved.destroyUnsettled).toMatchObject({
      inFlight: ['Topic'],
    });
  });

  it.each([false, true])(
    'a secret the revert could only send as AWS held it is marked on the copy, failed update %s',
    async (failed) => {
      const live = new Set([OLD]);
      const masked = (name: string) => ({
        ...rec(OLD, { properties: { DisplayName: name, Token: '***' } }),
        derivedSecretLeaves: [['Token']],
      });
      const state = { Topic: masked('after') };
      const d = driver(live, state);
      replacing(d, live);
      Object.assign(d.provider, {
        readCurrentState: vi.fn(async () => ({ DisplayName: 'after', Token: 'held-token-value' })),
      });
      const op = { ...revertOp(), previousState: masked('before'), secretMoves: { Token: 'written' } };
      if (failed) {
        const attemptedProperties = { DisplayName: 'after', Token: '***' };
        const one = { ...op, attemptedProperties } as FailedOperation;
        await replayFailedOperations([one], state, 'S', d.ctx, {
          afterOp: () => d.saveAgain(),
          ...segmentCleanupOptions(false, d.pending, d.base),
        });
      } else await d.run([op as CompletedOperation]);
      expect(d.deleted).toEqual([OLD]);
      const { saved } = d.kills.find((k) => k.at === `before deleting ${OLD}`)!;
      expect(saved.resources['Topic']).toMatchObject({ physicalId: COPY });
      expect(secretResendOf(saved.resources['Topic'], 'Token')).toEqual({ move: 'unknown' });
      expect(JSON.stringify(saved)).not.toContain('held-token-value');
    }
  );

  it("a failed update's revert (`--revert-failed`) re-points before the delete too", async () => {
    const live = new Set([OLD]);
    const state = { Topic: forwardRecord() };
    const d = driver(live, state);
    replacing(d, live);
    const failed: FailedOperation = {
      logicalId: 'Topic',
      changeType: 'UPDATE',
      resourceType: TYPE,
      provisionedBy: 'sdk',
      physicalId: OLD,
      previousState: rec(OLD, { properties: { DisplayName: 'before' } }),
      attemptedProperties: { DisplayName: 'after' },
    } as FailedOperation;
    const result = await replayFailedOperations([failed], state, 'S', d.ctx, {
      afterOp: () => d.saveAgain(),
      ...segmentCleanupOptions(false, d.pending, d.base),
    });
    expect(result.failures).toBe(0);
    expect(d.deleted).toEqual([OLD]);
    const before = d.kills.find((k) => k.at === `before deleting ${OLD}`)!;
    expect(before.saved.resources['Topic']?.physicalId).toBe(COPY);
    expect(supersededResourcesOf(before.saved).map((e) => e.state.physicalId)).toEqual([OLD]);
    const after = d.kills.find((k) => k.at === `after deleting ${OLD}`)!;
    expect((await nextDeploy(after)).resources['Topic']?.physicalId).toBe(COPY);
  });

  it('an update() that throws after the re-point keeps it: the copy recorded, the old listed', async () => {
    const live = new Set([OLD]);
    const state = { Topic: forwardRecord() };
    const d = driver(live, state);
    replacing(d, live, true);
    const result = await d.run([revertOp()]);
    expect(result.failures).toBe(1);
    expect(state.Topic.physicalId).toBe(COPY);
    expect(live.has(COPY)).toBe(true);
    const named = namedIds(d.store.saved);
    for (const id of live) expect(named.has(id), id).toBe(true);
    expect(supersededResourcesOf(d.store.saved).map((e) => e.state.physicalId)).toEqual([OLD]);
  });

  it("an IAM role's revert is re-pointed though its own inline policies claim names", async () => {
    const ROLE = 'AWS::IAM::Role';
    const live = new Set([OLD]);
    const d = driver(live, {
      Topic: rec(OLD, {
        resourceType: ROLE,
        properties: { DisplayName: 'after' },
        attributes: { RoleId: 'AROAOLD' },
      }),
    });
    replacing(d, live);
    const op = {
      ...revertOp(),
      resourceType: ROLE,
      previousState: rec(OLD, { resourceType: ROLE, properties: { DisplayName: 'before' } }),
    };
    expect((await d.run([op])).failures).toBe(0);
    const before = d.kills.find((k) => k.at === `before deleting ${OLD}`)!;
    expect(before.saved.resources['Topic']?.physicalId).toBe(COPY);
    expect(supersededResourcesOf(before.saved).map((e) => e.state.physicalId)).toEqual([OLD]);
  });

  it('a record kept on replacement (UpdateReplacePolicy: Retain) keeps the old resource (#9397)', async () => {
    const live = new Set([OLD]);
    const d = driver(live, { Topic: retainedRecord() });
    const warned = capturingWarnings(d);
    const retained = vi.spyOn(CcCreateKeys.prototype, 'retain');
    replacing(d, live);
    const result = await d.run([revertOp()]);
    expect(retained).toHaveBeenCalledWith('Topic', expect.objectContaining({ physicalId: OLD }));
    expect(result.failures).toBe(0);
    expect(d.provider.delete).not.toHaveBeenCalled();
    expect(live).toEqual(new Set([OLD, COPY]));
    expect(d.store.saved.resources['Topic']?.physicalId).toBe(COPY);
    expect(supersededResourcesOf(d.store.saved)).toEqual([]);
    expect(d.store.saved.destroyUnsettled).toBeUndefined();
    expect(warned.join('\n')).toContain(
      `UpdateReplacePolicy: Retain kept the ${TYPE} (${OLD}) this rollback replaced`
    );
  });

  it('a provider ignoring the Retain flag reaches a delete guard and sends no delete', async () => {
    const live = new Set([OLD]);
    const d = driver(live, { Topic: retainedRecord() });
    const warned = capturingWarnings(d);
    replacing(d, live, false, true);
    const result = await d.run([revertOp()]);
    expect(result.failures).toBe(0);
    expect(d.provider.delete).not.toHaveBeenCalled();
    expect(live.has(OLD)).toBe(true);
    // The provider's own partial reason stands; the Retain survivor is not reported twice.
    expect(warned.join('\n')).toContain('partial (not deleted)');
    expect(warned.join('\n')).not.toContain('Retain kept the');
  });

  it('a delete-first provider ignoring Retain is refused before it deletes anything (#9407)', async () => {
    const live = new Set([OLD]);
    const d = driver(live, { Topic: retainedRecord() });
    deletingFirst(d, live);
    expect((await d.run([revertOp()])).failures).toBe(1);
    expect(d.deleted).toEqual([]);
    expect(live).toEqual(new Set([OLD]));
    expect(d.store.saved.resources['Topic']?.physicalId).toBe(OLD);
  });

  it('a delete-first re-create CloudFormation updates in place still deletes first under Retain (#9407)', async () => {
    const live = new Set([OLD]);
    const d = driver(live, { Topic: retainedRecord() });
    deletingFirst(d, live, true);
    expect((await d.run([revertOp()])).failures).toBe(0);
    expect(d.deleted).toEqual([OLD]);
    expect(d.store.saved.resources['Topic']?.physicalId).toBe(COPY);
  });

  it('a delete-first replacement without Retain still deletes first', async () => {
    const live = new Set([OLD]);
    const d = driver(live, { Topic: forwardRecord() });
    deletingFirst(d, live);
    expect((await d.run([revertOp()])).failures).toBe(0);
    expect(d.deleted).toEqual([OLD]);
    expect(d.store.saved.resources['Topic']?.physicalId).toBe(COPY);
  });

  it('a Retain replacement whose copy shares the old id reports the old one kept (#9407)', async () => {
    const live = new Set([OLD]);
    const d = driver(live, { Topic: retainedRecord() });
    const warned = capturingWarnings(d);
    const provider = d.provider as typeof d.provider & { update?: unknown };
    provider.update = vi.fn(async (_l: string, physicalId: string, _t: string, desired: Record<string, unknown>, previous: Record<string, unknown>, context?: UpdateContext) => {
      if (desired['DisplayName'] === previous['DisplayName']) {
        return { physicalId, wasReplaced: false, attributes: {} };
      }
      await context?.beforeReplace?.('create-first');
      return { physicalId: OLD, attributes: {}, wasReplaced: true, oldRetained: true as const };
    });
    expect((await d.run([revertOp()])).failures).toBe(0);
    expect(d.provider.delete).not.toHaveBeenCalled();
    expect(warned.join('\n')).toContain(
      `UpdateReplacePolicy: Retain kept the ${TYPE} (${OLD}) this rollback replaced`
    );
  });

  it('a Retain replacement that found nothing to keep reports nothing kept (#9407)', async () => {
    const live = new Set([OLD]);
    const d = driver(live, { Topic: retainedRecord() });
    const warned = capturingWarnings(d);
    const retained = vi.spyOn(CcCreateKeys.prototype, 'retain');
    const provider = d.provider as typeof d.provider & { update?: unknown };
    provider.update = vi.fn(async (_l: string, physicalId: string, _t: string, desired: Record<string, unknown>, previous: Record<string, unknown>, context?: UpdateContext) => {
      if (desired['DisplayName'] === previous['DisplayName']) {
        return { physicalId, wasReplaced: false, attributes: {} };
      }
      await context?.beforeReplace?.('create-first');
      live.add(COPY);
      return { physicalId: COPY, attributes: {}, wasReplaced: true, nothingRetained: true as const };
    });
    expect((await d.run([revertOp()])).failures).toBe(0);
    expect(warned.join('\n')).not.toContain('Retain kept the');
    expect(retained).not.toHaveBeenCalled();
    expect(d.store.saved.resources['Topic']?.physicalId).toBe(COPY);
  });

  it("a failed update's revert (`--revert-failed`) under Retain keeps the old resource too", async () => {
    const live = new Set([OLD]);
    const state = { Topic: retainedRecord() };
    const d = driver(live, state);
    const warned = capturingWarnings(d);
    replacing(d, live);
    const result = await replayFailedOperations([failedRevertOp()], state, 'S', d.ctx, {
      afterOp: () => d.saveAgain(),
      ...segmentCleanupOptions(false, d.pending, d.base),
    });
    expect(result.failures).toBe(0);
    expect(d.provider.delete).not.toHaveBeenCalled();
    expect(live).toEqual(new Set([OLD, COPY]));
    expect(state.Topic.physicalId).toBe(COPY);
    expect(warned.join('\n')).toContain(
      `UpdateReplacePolicy: Retain kept the ${TYPE} (${OLD}) this rollback replaced`
    );
  });

  it('a record replaced under Delete or Snapshot still deletes its old copy', async () => {
    for (const policy of ['Delete', 'Snapshot'] as const) {
      const live = new Set([OLD]);
      const d = driver(live, {
        Topic: rec(OLD, { properties: { DisplayName: 'after' }, updateReplacePolicy: policy }),
      });
      replacing(d, live);
      await d.run([revertOp()]);
      expect(d.deleted, policy).toEqual([OLD]);
    }
  });
});
