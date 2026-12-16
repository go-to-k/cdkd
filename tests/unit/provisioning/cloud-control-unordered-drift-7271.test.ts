/**
 * go-to-k/cdkd#7271: a Cloud Control-routed `AWS::ElasticLoadBalancingV2::ListenerRule`
 * whose two conditions AWS reads back in the other order after a
 * `drift --revert` reported Conditions drift forever, and a second revert
 * "not applied by AWS". The registry schema marks `Conditions`
 * `insertionOrder: false`; the Cloud Control provider now answers every such
 * list from the committed snapshot.
 */
import { describe, it, expect } from 'vite-plus/test';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import { canonicalizeUnorderedArraysAtPaths } from '../../../src/analyzer/drift-normalize.js';
import { sentDiffPaths } from '../../../src/cli/commands/drift/revert-verify.js';

const RULE = 'AWS::ElasticLoadBalancingV2::ListenerRule';
const provider = new CloudControlProvider();

const pathPattern = {
  Field: 'path-pattern',
  PathPatternConfig: { Values: ['/b'] },
  Values: ['/b'],
};
const httpHeader = {
  Field: 'http-header',
  HttpHeaderConfig: { HttpHeaderName: 'x-h', Values: ['yes'] },
};
/** The model the deploy-time read recorded (the order the rule was created in). */
const recorded = {
  ListenerArn: 'arn:aws:elasticloadbalancing:us-east-1:123456789012:listener/app/a/1/2',
  Priority: 20,
  Conditions: [pathPattern, httpHeader],
  Actions: [{ Type: 'fixed-response', Order: 1, FixedResponseConfig: { StatusCode: '200' } }],
};
/** The model AWS reads back after the Cloud Control update (measured: stable over reads). */
const live = { ...recorded, Conditions: [httpHeader, pathPattern] };

const drift = (state: Record<string, unknown>, aws: Record<string, unknown>) =>
  calculateResourceDrift(state, aws, {
    unorderedPaths: provider.getDriftUnorderedPaths(RULE),
    resourceType: RULE,
  });

describe('Cloud Control drift: ListenerRule Conditions are a set (go-to-k/cdkd#7271)', () => {
  it('declares Conditions and the lists inside a condition unordered', () => {
    expect(provider.getDriftUnorderedPaths(RULE)).toEqual(
      expect.arrayContaining([
        'Conditions[]',
        'Conditions.PathPatternConfig.Values[]',
        'Conditions.HttpHeaderConfig.Values[]',
      ])
    );
  });

  it('reads the reordered conditions as no drift, on either baseline side', () => {
    expect(drift(recorded, live)).toEqual([]);
    expect(drift(live, recorded)).toEqual([]);
  });

  it('still reports a changed condition value and a priority change', () => {
    const changed = {
      ...live,
      Conditions: [{ ...httpHeader, HttpHeaderConfig: { HttpHeaderName: 'x-h', Values: ['no'] } }, pathPattern],
    };
    expect(drift(recorded, changed).map((d) => d.path)).toEqual(['Conditions']);
    expect(drift(recorded, { ...live, Priority: 25 }).map((d) => d.path)).toEqual(['Priority']);
  });

  it('reports the live elements as the AWS side drift --accept records', () => {
    const removed = { ...live, Conditions: [httpHeader] };
    const [change] = drift(recorded, removed);
    expect(change?.path).toBe('Conditions');
    expect(change?.awsValue).toEqual([httpHeader]);
  });

  it("drift --revert's re-read of the sent Conditions finds them applied", () => {
    const sent = { Conditions: recorded.Conditions };
    expect(sentDiffPaths(sent, live, ['Conditions'], provider, RULE, recorded)).toEqual([]);
    // A real difference in what was sent is still "not applied".
    const other = { ...live, Conditions: [httpHeader] };
    expect(sentDiffPaths(sent, other, ['Conditions'], provider, RULE, recorded)).toEqual(['Conditions']);
  });

  it('keeps a list its schema leaves ordered positional', () => {
    // `AWS::ECS::TaskDefinition` marks a container's Command `insertionOrder: true`.
    const ecs = 'AWS::ECS::TaskDefinition';
    const paths = provider.getDriftUnorderedPaths(ecs);
    expect(paths).not.toContain('ContainerDefinitions.Command[]');
    const at = (command: string[]) => ({ ContainerDefinitions: [{ Name: 'c', Command: command }] });
    expect(
      calculateResourceDrift(at(['sh', '-c']), at(['-c', 'sh']), { unorderedPaths: paths, resourceType: ecs })
    ).not.toEqual([]);
  });

  it('declares nothing for a type whose schema has no unordered list', () => {
    expect(provider.getDriftUnorderedPaths('AWS::Not::AType')).toEqual([]);
  });
});

describe('canonicalizeUnorderedArraysAtPaths: numbers (go-to-k/cdkd#7271)', () => {
  it('sorts a homogeneous finite-number list by its text at a declared path', () => {
    // go-to-k/cdkd#8430: by text, as its string twin `["10", "2", "33"]` sorts.
    expect(canonicalizeUnorderedArraysAtPaths({ Gids: [33, 2, 10] }, ['Gids[]'])).toEqual({ Gids: [10, 2, 33] });
    expect(canonicalizeUnorderedArraysAtPaths({ Gids: ['33', '2', '10'] }, ['Gids[]'])).toEqual({
      Gids: ['10', '2', '33'],
    });
  });

  it('leaves a mixed or non-finite list, and an undeclared one, in order', () => {
    expect(canonicalizeUnorderedArraysAtPaths({ Gids: [2, '1'] }, ['Gids[]'])).toEqual({ Gids: [2, '1'] });
    expect(canonicalizeUnorderedArraysAtPaths({ Gids: [2, Number.NaN, 1] }, ['Gids[]'])).toEqual({
      Gids: [2, Number.NaN, 1],
    });
    expect(canonicalizeUnorderedArraysAtPaths({ Gids: [2, 1] }, ['Other[]'])).toEqual({ Gids: [2, 1] });
  });
});
