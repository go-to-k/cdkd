/**
 * go-to-k/cdkd#8609: the arms of the deploy's resolved create-only verdict
 * the population test cannot pin by its shapes alone.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  createOnlyPathMove,
  resolvedCreateOnlyMove,
} from '../../../src/analyzer/diff-calculator/resolved-create-only-move.js';
import { ReplacementRulesRegistry } from '../../../src/analyzer/replacement-rules.js';
import { CREATE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/create-only-snapshot.generated.js';
import { withSpecReplacementPaths } from '../../../src/provisioning/create-only-properties.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { raiseResolvedCreateOnlyReplacements } from '../../../src/deployment/deploy-engine/update/create-only-moves.js';
import type { PropertyChange, ResourceChange } from '../../../src/types/state.js';

vi.mock('../../../src/provisioning/create-only-properties.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/provisioning/create-only-properties.js')>();
  const { CREATE_ONLY_PATHS_SNAPSHOT: snapshot } = await import(
    '../../../src/provisioning/create-only-snapshot.generated.js'
  );
  return {
    ...actual,
    getCreateOnlyPropertyPaths: vi.fn(async (type: string) =>
      actual.withSpecReplacementPaths(type, snapshot.get(type) ?? [])
    ),
  };
});

const rules = new ReplacementRulesRegistry();
const pathsOf = (type: string) =>
  withSpecReplacementPaths(type, CREATE_ONLY_PATHS_SNAPSHOT.get(type) ?? []);
const verdict = (
  type: string,
  key: string,
  current: unknown,
  desired: unknown,
  updatePolicy?: unknown
) =>
  resolvedCreateOnlyMove({
    rules,
    resourceType: type,
    key,
    current,
    desired,
    siblings: { oldProperties: { [key]: current }, newProperties: { [key]: desired } },
    createOnlyPaths: pathsOf(type),
    updatePolicy,
  });

describe('resolvedCreateOnlyMove (go-to-k/cdkd#8609)', () => {
  it('a moved dynamic reference cannot be compared: uncomparable, never a replacement', () => {
    expect(
      verdict('AWS::SNS::Topic', 'TopicName', '{{resolve:ssm:/a}}', '{{resolve:ssm:/b}}')
    ).toEqual({ verdict: 'uncomparable', paths: ['TopicName'] });
    // The same move without the reference replaces.
    expect(verdict('AWS::SNS::Topic', 'TopicName', 'a', 'b').verdict).toBe('replace');
  });

  it('UpdatePolicy UseOnlineResharding keeps NumNodeGroups in place (#7100); without it, it replaces', () => {
    const type = 'AWS::ElastiCache::ReplicationGroup';
    expect(verdict(type, 'NumNodeGroups', 1, 2, { UseOnlineResharding: true })).toEqual({
      verdict: 'keep',
    });
    expect(verdict(type, 'NumNodeGroups', 1, 2).verdict).toBe('replace');
  });

  it('UpdatePolicy EnableVersionUpgrade keeps ElasticsearchVersion in place (#7130); without it, it replaces', () => {
    const type = 'AWS::Elasticsearch::Domain';
    expect(
      verdict(type, 'ElasticsearchVersion', '7.9', '7.10', { EnableVersionUpgrade: true })
    ).toEqual({ verdict: 'keep' });
    expect(verdict(type, 'ElasticsearchVersion', '7.9', '7.10').verdict).toBe('replace');
  });

  it('a registry-classified property whose move a mask hides is uncomparable', () => {
    const type = 'AWS::Batch::ComputeEnvironment';
    expect(rules.isClassified(type, 'ComputeResources')).toBe(true);
    expect(
      verdict(
        type,
        'ComputeResources',
        { SpotIamFleetRole: '***', MaxvCpus: 4 },
        { SpotIamFleetRole: 'arn:aws:iam::123456789012:role/b', MaxvCpus: 4 }
      )
    ).toEqual({ verdict: 'uncomparable', paths: ['ComputeResources'] });
    // The rule decides a comparable move.
    expect(
      verdict(
        type,
        'ComputeResources',
        { SpotIamFleetRole: 'arn:aws:iam::123456789012:role/a', MaxvCpus: 4 },
        { SpotIamFleetRole: 'arn:aws:iam::123456789012:role/b', MaxvCpus: 4 }
      )
    ).toEqual({ verdict: 'replace', paths: ['ComputeResources'] });
  });

  it('an item added under a `*` path is a move', () => {
    const path = ['K', 'Items', '*', 'Arn'];
    expect(createOnlyPathMove(path, { Items: [{ Arn: 'a' }] }, { Items: [{ Arn: 'a' }, { Arn: 'b' }] })).toBe(
      'moved'
    );
    expect(createOnlyPathMove(path, { Items: [{ Arn: 'a' }] }, { Items: [{ Arn: 'a' }] })).toBe(
      'unmoved'
    );
  });
});

describe('raiseResolvedCreateOnlyReplacements (go-to-k/cdkd#8609)', () => {
  const engine = () =>
    ({
      diffCalculator: new DiffCalculator(),
      logger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
      replacementRun: {
        replacedFromInPlaceRow: new Set<string>(),
        numberSpellings: { respellings: new Map(), readers: new Set() },
      },
    }) as never;
  const run = (propertyChanges: PropertyChange[], approve = vi.fn().mockResolvedValue(true)) => {
    const change: ResourceChange = {
      logicalId: 'R',
      changeType: 'UPDATE',
      resourceType: 'AWS::SNS::Topic',
      propertyChanges,
    };
    const e = engine();
    return {
      change,
      approve,
      e,
      done: raiseResolvedCreateOnlyReplacements({
        stackName: 'S',
        engine: e,
        logicalId: 'R',
        resourceType: 'AWS::SNS::Topic',
        template: undefined,
        current: { TopicName: 'a', FifoTopic: false },
        desired: { TopicName: 'b', FifoTopic: true },
        change,
        templateProperties: { TopicName: { Ref: 'X' }, FifoTopic: { Ref: 'Y' } },
        judged: () => false,
        approve,
        declinedError: () => new Error('declined'),
      }),
    };
  };

  it('a resource another change already replaces is left alone: no question, no mark', async () => {
    const planned: PropertyChange = {
      path: 'DisplayName',
      oldValue: 'x',
      newValue: 'y',
      requiresReplacement: true,
    };
    const { change, approve, e, done } = run([planned]);
    await done;
    expect(approve).not.toHaveBeenCalled();
    expect(change.propertyChanges).toEqual([planned]);
    expect((e as { replacementRun: { replacedFromInPlaceRow: Set<string> } }).replacementRun.replacedFromInPlaceRow.size).toBe(0);
  });

  it('asks ONE late question naming every moved create-only key, and marks the readers for re-pointing', async () => {
    const { change, approve, e, done } = run([]);
    await done;
    expect(approve).toHaveBeenCalledTimes(1);
    expect((approve.mock.calls[0]![0] as PropertyChange[]).map((pc) => pc.path).sort()).toEqual([
      'FifoTopic',
      'TopicName',
    ]);
    expect(change.propertyChanges?.every((pc) => pc.requiresReplacement)).toBe(true);
    expect([...(e as { replacementRun: { replacedFromInPlaceRow: Set<string> } }).replacementRun.replacedFromInPlaceRow]).toEqual(['R']);
  });
});
