import { describe, it, expect, vi } from 'vite-plus/test';
import {
  computeImplicitDeleteEdges,
  type DeleteOrderingResource,
} from '../../../src/analyzer/implicit-delete-deps.js';
import { buildDeleteGraph } from '../../../src/cli/commands/destroy-runner/under-lock-steps.js';
import type { StackState } from '../../../src/types/state.js';

/**
 * go-to-k/cdkd#7784: a stage whose template dropped CanarySetting.DeploymentId
 * keeps its live canary (#7776). The deploy that also removes the canary's
 * deployment fails in cleanup, so the stage's record never re-captures an
 * observed side: NO recorded value names that deployment. A destroy deleted it
 * beside the stage, and API Gateway refused it ("Active stages with canary
 * settings pointing to this deployment must be moved or deleted"; measured,
 * us-east-1). A stage holding any canary now goes before every deployment of
 * its REST API.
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
  it('orders a stage whose canary names no deployment (the record #7784 leaves) before every deployment of its API', () => {
    // D1 is the stage's recorded dependency already, so only D2 is new.
    expect(canaryEdges(stack({ CanarySetting: { PercentTraffic: 10 } }, undefined))).toEqual([
      { before: 'Stage', after: 'D2' },
    ]);
  });

  it('also from an observed-only canary (a block the template removed, kept by #7538)', () => {
    expect(canaryEdges(stack({}, { CanarySetting: { DeploymentId: 'dep-2', PercentTraffic: 10 } }))).toEqual([
      { before: 'Stage', after: 'D2' },
    ]);
  });

  it('adds nothing for a stage without a canary, or for another REST API', () => {
    expect(canaryEdges(stack({}, {}))).toEqual([]);
    expect(canaryEdges(stack({}, undefined))).toEqual([]);
    const otherApi = {
      Other: {
        resourceType: 'AWS::ApiGateway::Stage',
        physicalId: 's2',
        properties: { RestApiId: 'api-2', CanarySetting: { PercentTraffic: 5 } },
      },
    };
    expect(canaryEdges(stack({}, {}, otherApi))).toEqual([]);
  });

  it('skips an edge that would close a cycle', () => {
    const resources = stack({ CanarySetting: { PercentTraffic: 10 } }, undefined);
    resources['D2'] = { ...resources['D2']!, dependencies: ['Api', 'Stage'] };
    expect(canaryEdges(resources)).toEqual([]);
  });

  it('cdkd destroy builds the edge from a state record (the measured repro: first destroy refused)', () => {
    // As the failed deploy leaves it: the declared block, no observed side.
    const resources = stack({ CanarySetting: { PercentTraffic: 10 } }, undefined);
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
    const { dagBuilder, graph } = buildDeleteGraph(state, logger as never);
    // Destroy walks event-driven over these edges (a level index would order
    // the two by accident): the stage directly depends on D2, so goes first.
    expect(dagBuilder.getDirectDependencies(graph, 'Stage')).toContain('D2');
  });

  it('only between resources in the delete set (a kept stage orders nothing)', () => {
    const resources = stack({ CanarySetting: { PercentTraffic: 10 } }, undefined);
    const { Stage, ...deleting } = resources;
    expect(Stage).toBeDefined();
    expect(computeImplicitDeleteEdges(deleting, resources).filter((e) => e.after === 'D2')).toEqual([]);
  });
});
