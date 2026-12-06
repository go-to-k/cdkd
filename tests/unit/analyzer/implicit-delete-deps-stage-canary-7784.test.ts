import { describe, it, expect, vi } from 'vite-plus/test';
import {
  computeImplicitDeleteEdges,
  type DeleteOrderingResource,
} from '../../../src/analyzer/implicit-delete-deps.js';
import { buildDeleteGraph } from '../../../src/cli/commands/destroy-runner/under-lock-steps.js';
import type { StackState } from '../../../src/types/state.js';

/**
 * go-to-k/cdkd#7784: a stage whose template dropped CanarySetting.DeploymentId
 * keeps its live canary (#7776), so only its OBSERVED side names the canary's
 * deployment. A destroy deleted that deployment beside the stage, and API
 * Gateway refused it ("Active stages with canary settings pointing to this
 * deployment must be moved or deleted"; measured, us-east-1). The stage now
 * goes first.
 */
const api = (id = 'api-1') => ({ RestApiId: id });

function stack(
  stageProps: Record<string, unknown>,
  stageObserved: Record<string, unknown> | undefined,
  extra: Record<string, DeleteOrderingResource> = {}
): Record<string, DeleteOrderingResource> {
  return {
    Api: { resourceType: 'AWS::ApiGateway::RestApi', physicalId: 'api-1' },
    D1: { resourceType: 'AWS::ApiGateway::Deployment', physicalId: 'dep-1', properties: api(), dependencies: ['Api'] },
    D2: { resourceType: 'AWS::ApiGateway::Deployment', physicalId: 'dep-2', properties: api(), dependencies: ['Api'] },
    Stage: {
      resourceType: 'AWS::ApiGateway::Stage',
      physicalId: 'live',
      properties: { ...api(), DeploymentId: 'dep-1', ...stageProps },
      ...(stageObserved !== undefined && { observedProperties: stageObserved }),
      dependencies: ['Api', 'D1'],
    },
    ...extra,
  };
}

const canaryEdges = (resources: Record<string, DeleteOrderingResource>) =>
  computeImplicitDeleteEdges(resources).filter((e) => e.before === 'Stage' || e.before === 'Other');

describe('computeImplicitDeleteEdges: stage before its canary deployment (#7784)', () => {
  it('orders the stage before a deployment only its observed canary names', () => {
    expect(
      canaryEdges(
        stack({ CanarySetting: { PercentTraffic: 10 } }, { CanarySetting: { DeploymentId: 'dep-2', PercentTraffic: 10 } })
      )
    ).toEqual([{ before: 'Stage', after: 'D2' }]);
  });

  it('also from a declared canary DeploymentId (a record with no observed side)', () => {
    expect(canaryEdges(stack({ CanarySetting: { DeploymentId: 'dep-2' } }, undefined))).toEqual([
      { before: 'Stage', after: 'D2' },
    ]);
  });

  it('adds nothing for another REST API, an unknown deployment, no canary, or one already ordered', () => {
    const otherApi = {
      Other: {
        resourceType: 'AWS::ApiGateway::Stage',
        physicalId: 's2',
        properties: { RestApiId: 'api-2' },
        observedProperties: { CanarySetting: { DeploymentId: 'dep-2' } },
      },
    };
    expect(canaryEdges(stack({}, { CanarySetting: { DeploymentId: 'dep-9' } }, otherApi))).toEqual([]);
    expect(canaryEdges(stack({}, {}))).toEqual([]);
    // dep-1 is the stage's recorded dependency already.
    expect(canaryEdges(stack({}, { CanarySetting: { DeploymentId: 'dep-1' } }))).toEqual([]);
  });

  it('skips an edge that would close a cycle', () => {
    const resources = stack({}, { CanarySetting: { DeploymentId: 'dep-2' } });
    resources['D2'] = { ...resources['D2']!, dependencies: ['Api', 'Stage'] };
    expect(canaryEdges(resources)).toEqual([]);
  });

  it('cdkd destroy builds the edge from a state record (the measured repro: first destroy refused)', () => {
    const resources = stack(
      { CanarySetting: { PercentTraffic: 10 } },
      { CanarySetting: { DeploymentId: 'dep-2', PercentTraffic: 10 } }
    );
    const state = {
      version: 18,
      stackName: 'S',
      region: 'us-east-1',
      resources: Object.fromEntries(
        Object.entries(resources).map(([id, r]) => [id, { properties: {}, ...r }])
      ),
      outputs: {},
      lastModified: 0,
    } as unknown as StackState;
    const logger = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const { executionLevels } = buildDeleteGraph(state, logger as never);
    const level = (id: string) => executionLevels.findIndex((l) => l.includes(id));
    // Creation-order levels, walked backwards by destroy: the stage sits above D2.
    expect(level('D2')).toBeGreaterThanOrEqual(0);
    expect(level('Stage')).toBeGreaterThan(level('D2'));
  });

  it('only between resources in the delete set (a kept stage orders nothing)', () => {
    const resources = stack({}, { CanarySetting: { DeploymentId: 'dep-2' } });
    const { Stage, ...deleting } = resources;
    expect(Stage).toBeDefined();
    expect(computeImplicitDeleteEdges(deleting, resources).filter((e) => e.after === 'D2')).toEqual([]);
  });
});
