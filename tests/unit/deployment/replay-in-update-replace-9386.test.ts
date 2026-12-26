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
import { segmentCleanupOptions } from '../../../src/deployment/rollback-executor/replay-moved-id-cleanup.js';
import { RevertWriteMarks } from '../../../src/deployment/rollback-executor/revert-write-marks.js';
import { secretResendOf } from '../../../src/deployment/secret-resends.js';
import { supersededResourcesOf } from '../../../src/deployment/superseded-resources.js';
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

function replacing(d: ReturnType<typeof driver>, live: Set<string>, throwsAfterDelete = false) {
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
    for (const point of d.kills.filter((p) => p.at !== 'start')) {
      const rerunLive = new Set(point.live);
      const saved =
        point.at === 'step save' ? point.saved.resources : reverts.overlay(point.saved.resources);
      const rerun = driver(rerunLive, structuredClone(saved), {
        base: structuredClone(supersededResourcesOf(point.saved)),
      });
      replacing(rerun, rerunLive);
      const result = await rerun.run([revertOp()]);
      expect(result.failures, point.at).toBe(0);
      expect(rerunLive.has(COPY), point.at).toBe(true);
      expect(rerun.store.saved.resources['Topic']?.physicalId, point.at).toBe(COPY);
    }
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

  it('a record kept on replacement (UpdateReplacePolicy: Retain) keeps the marker', async () => {
    const live = new Set([OLD]);
    const d = driver(live, {
      Topic: rec(OLD, { properties: { DisplayName: 'after' }, updateReplacePolicy: 'Retain' }),
    });
    replacing(d, live);
    await d.run([revertOp()]);
    const before = d.kills.find((k) => k.at === `before deleting ${OLD}`)!;
    expect(before.saved.resources['Topic']?.physicalId).toBe(OLD);
    expect(before.saved.destroyUnsettled).toMatchObject({ inFlight: ['Topic'] });
    expect(supersededResourcesOf(before.saved)).toEqual([]);
  });
});
