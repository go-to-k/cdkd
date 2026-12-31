/** The #9641 worlds: a copy read by a copy the moved-id cleanup deletes, replayed for real. */
import { vi } from 'vite-plus/test';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import {
  replayRollback,
  type CompletedOperation,
  type RollbackExecutorContext,
  type RollbackReplayResult,
} from '../../../src/deployment/rollback-executor.js';
import type { ResourceState, SupersededResourceRecord } from '../../../src/types/state.js';
import { namesSameResource } from '../../../src/deployment/superseded-resources.js';

export const T = 'AWS::SNS::Topic';
export const CR = 'Custom::Reader';
export const topic = (physicalId: string, tag: string): ResourceState => ({
  physicalId,
  resourceType: T,
  properties: { Tag: tag },
  attributes: {},
  dependencies: [],
  provisionedBy: 'sdk',
});
export const reader = (
  physicalId: string,
  reads: string,
  resourceType: string,
  dependencies: string[] = ['X']
): ResourceState => ({
  physicalId,
  resourceType,
  properties: {
    ...(resourceType === CR && { ServiceToken: 'arn:aws:lambda:us-east-1:1:function:h' }),
    Target: reads,
  },
  attributes: {},
  dependencies,
  provisionedBy: 'sdk',
});
export const xOp = (): CompletedOperation =>
  ({
    logicalId: 'X',
    changeType: 'UPDATE',
    resourceType: T,
    provisionedBy: 'sdk',
    physicalId: 'x-new-2',
    properties: { Tag: 'new' },
    previousState: topic('x-old-1', 'old'),
    wasReplaced: true,
  }) as unknown as CompletedOperation;

export interface World {
  state: Record<string, ResourceState>;
  ops: CompletedOperation[];
  rows: SupersededResourceRecord[];
  deleted: string[];
  warns: string[];
  failCleanup?: boolean;
  /** Ctrl-C lands after the last step, as the moved-id cleanup is about to run. */
  interruptAtCleanup?: boolean;
  /** Ctrl-C lands once the cleanup's first delete returned. */
  interruptAfterFirstDelete?: boolean;
  /** Ctrl-C lands once this `<logicalId>:<physicalId>` delete returned. */
  interruptOnDelete?: string;
  /** Ctrl-C lands once this logical id's update returned. */
  interruptOnUpdate?: string;
  updated?: string[];
  /** Deletes of these `<logicalId>:<physicalId>` fail. */
  failDelete?: string[];
  interruptFired?: boolean;
  /** How many deletes had returned when the Ctrl-C landed. */
  deletedAtInterrupt?: number;
  /** Deletes and warnings in the order they happened. */
  timeline?: string[];
  failUpdate?: string[];
  /** By logical id, the physical id a custom resource's update answers. */
  movesTo?: Record<string, string>;
  options?: Record<string, unknown>;
  /** Answer a read of a resource: the rollback asks whether a deferred old copy is still there. */
  readable?: boolean;
}

function awsFailure(
  name: string,
  resourceType: string,
  logicalId: string,
  physicalId: string
): ProvisioningError {
  const cause = Object.assign(new Error(`${name}: refused`), { name });
  return new ProvisioningError(`${name}: refused`, resourceType, logicalId, physicalId, cause);
}

export async function replay(world: World): Promise<RollbackReplayResult> {
  const provider = {
    create: vi.fn(async (logicalId: string) => ({
      physicalId: logicalId === 'X' ? 'x-fresh-3' : `${logicalId}-created`,
      attributes: {},
    })),
    update: vi.fn(async (logicalId: string, physicalId: string, resourceType: string) => {
      if (world.failUpdate?.includes(logicalId) === true) {
        throw awsFailure('ValidationException', resourceType, logicalId, physicalId);
      }
      (world.updated ??= []).push(logicalId);
      world.timeline?.push(`updated ${logicalId}`);
      if (resourceType !== CR && world.movesTo?.[logicalId] === undefined) {
        return { physicalId, wasReplaced: false, attributes: {} };
      }
      return {
        physicalId: world.movesTo?.[logicalId] ?? `${logicalId}-moved`,
        wasReplaced: true,
        attributes: {},
        oldPhysicalIdLeftForCleanup: true,
      };
    }),
    delete: vi.fn(async (logicalId: string, physicalId: string, resourceType: string) => {
      if (
        (world.failCleanup === true && logicalId !== 'X') ||
        world.failDelete?.includes(`${logicalId}:${physicalId}`) === true
      ) {
        throw awsFailure('AccessDenied', resourceType, logicalId, physicalId);
      }
      world.deleted.push(`${logicalId}:${physicalId}`);
      world.timeline?.push(`deleted ${logicalId}:${physicalId}`);
    }),
    getAttribute: vi.fn(),
    ...(world.readable === true && {
      readCurrentState: vi.fn(async (id: string) => ({ Id: id })),
      replacedSurvivorIdentity: vi.fn(async () => ({ kind: 'owned', identity: 'us-east-1|1' })),
    }),
  };
  const ctx = {
    region: 'us-east-1',
    logger: {
      debug: vi.fn(),
      info: (m: unknown) => {
        world.timeline?.push(`info ${String(m)}`);
      },
      warn: (m: unknown) => {
        world.warns.push(String(m));
        world.timeline?.push(`warn ${String(m)}`);
      },
      error: vi.fn(),
    },
    providerRegistry: {
      getProvider: () => provider,
      getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
    },
    supersededResources: [],
  } as unknown as RollbackExecutorContext;
  const { rows } = world;
  return replayRollback(world.ops, world.state, 'S', ctx, {
    ...world.options,
    revisionMoves: new Map(),
    isInterrupted: () => {
      // A Ctrl-C stays set once it lands.
      if (world.interruptFired === true) return true;
      const fires =
        (world.interruptAfterFirstDelete === true && world.deleted.length > 0) ||
        (world.interruptOnDelete !== undefined && world.deleted.includes(world.interruptOnDelete)) ||
        (world.interruptOnUpdate !== undefined &&
          world.updated?.includes(world.interruptOnUpdate) === true) ||
        (world.interruptAtCleanup === true && new Error().stack?.includes('runCleanups') === true);
      if (fires) {
        world.interruptFired = true;
        world.deletedAtInterrupt = world.deleted.length;
      }
      return fires;
    },
    listedCopies: () => rows,
    onSuperseded: (e: SupersededResourceRecord) => {
      const others = rows.filter((r) => !namesSameResource(r.state, e.state));
      rows.splice(0, rows.length, ...others, e);
    },
    onSupersededSettled: (e: SupersededResourceRecord) => {
      const kept = rows.filter((r) => !namesSameResource(r.state, e.state));
      const settled = kept.length < rows.length;
      rows.splice(0, rows.length, ...kept);
      return settled;
    },
  } as never);
}

/** X's re-create splits from its new copy's delete: Dest reads X's new copy and is journaled. */
export function splitWorld(): World {
  return {
    state: {
      X: topic('x-new-2', 'new'),
      Reader: reader('reader-old', 'x-new-2', CR),
      Dest: reader('dest-1', 'x-new-2', 'AWS::SSM::Parameter'),
    },
    ops: [
      xOp(),
      {
        logicalId: 'Dest',
        changeType: 'UPDATE',
        resourceType: 'AWS::SSM::Parameter',
        provisionedBy: 'sdk',
        physicalId: 'dest-1',
        properties: { Target: 'x-new-2' },
        previousState: reader('dest-1', 'x-old-1', 'AWS::SSM::Parameter'),
      } as unknown as CompletedOperation,
    ],
    rows: [],
    deleted: [],
    warns: [],
  };
}

/** X reverses in one step: R's revert ran first and queued the copy it moved off, which reads X. */
export function oneStepWorld(): World {
  return {
    state: { X: topic('x-new-2', 'new'), R: reader('r-fwd', 'x-new-2', CR) },
    ops: [
      xOp(),
      {
        logicalId: 'R',
        changeType: 'UPDATE',
        resourceType: CR,
        provisionedBy: 'sdk',
        physicalId: 'r-fwd',
        properties: reader('r-fwd', 'x-new-2', CR).properties,
        previousState: reader('r-fwd', 'none', CR, []),
      } as unknown as CompletedOperation,
    ],
    rows: [],
    deleted: [],
    warns: [],
  };
}

/** A created X: R's revert ran first and queued the copy it moved off, which reads X. */
export function createdWorld(): World {
  return {
    state: { X: topic('x-c', 'new'), R: reader('r-fwd', 'x-c', CR) },
    ops: [
      {
        logicalId: 'X',
        changeType: 'CREATE',
        resourceType: T,
        provisionedBy: 'sdk',
        physicalId: 'x-c',
        properties: { Tag: 'new' },
      } as unknown as CompletedOperation,
      {
        logicalId: 'R',
        changeType: 'UPDATE',
        resourceType: CR,
        provisionedBy: 'sdk',
        physicalId: 'r-fwd',
        properties: reader('r-fwd', 'x-c', CR).properties,
        previousState: reader('r-fwd', 'none', CR, []),
      } as unknown as CompletedOperation,
    ],
    rows: [],
    deleted: [],
    warns: [],
  };
}

/** As oneStepWorld, plus a created C that reads X: C's delete waits too, and goes before X's. */
export function cascadeWorld(): World {
  const world = oneStepWorld();
  world.state.C = reader('c-1', 'x-new-2', 'AWS::SSM::Parameter');
  world.state.R = { ...world.state.R!, dependencies: ['X', 'C'], properties: { ...world.state.R!.properties, Other: 'c-1' } };
  world.ops.unshift({
    logicalId: 'C',
    changeType: 'CREATE',
    resourceType: 'AWS::SSM::Parameter',
    provisionedBy: 'sdk',
    physicalId: 'c-1',
    properties: { Target: 'x-new-2' },
  } as unknown as CompletedOperation);
  world.ops[2] = { ...world.ops[2]!, properties: world.state.R.properties } as CompletedOperation;
  return world;
}

export const listed = (world: World): string[] =>
  world.rows.map((r) => `${r.logicalId}:${r.state.physicalId}`).sort();

/** R -> C -> X: R's moved-off copy reads only a created C, which reads X's new copy. */
export function chainWorld(): World {
  const world = cascadeWorld();
  world.state.R = reader('r-fwd', 'c-1', CR, ['C']);
  world.ops[2] = { ...world.ops[2]!, properties: world.state.R.properties } as CompletedOperation;
  return world;
}

