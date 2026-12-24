import { describe, expect, it } from 'vite-plus/test';
import { replacementGeneratedNameMoves } from '../../../src/deployment/replacement-name-holder.js';
import {
  fallbackNamePathFor,
  fallbackNamePropertyFor,
  fallbackNameRuleTypes,
  generatedNameFor,
  hasLegacySdkLogicalIdName,
  stackInstanceNameSuffix,
  withNameGeneration,
  withStackScope,
} from '../../../src/provisioning/resource-name.js';

const ID = '3f2c1d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
const v13 = { stackName: 'App', stackInstanceId: ID, nameGenerations: new Map<string, number>() };
const legacy = { stackName: 'App', stackInstanceId: undefined, nameGenerations: undefined };

// Every type whose SDK provider names a legacy stack's resource by its logical id; each was read to
// send `<declared name> ?? generatedNameFor(type, logicalId)` (go-to-k/cdkd#9133).
const AUDITED = [
  'AWS::CodeBuild::Project',
  'AWS::EC2::SecurityGroup',
  'AWS::CloudTrail::Trail',
  'AWS::Glue::Job',
  'AWS::Glue::Crawler',
  'AWS::Glue::Connection',
  'AWS::Glue::Trigger',
  'AWS::KinesisFirehose::DeliveryStream',
];
const POPULATION = fallbackNameRuleTypes().filter(hasLegacySdkLogicalIdName);
// The nested-name type answers through its own derived entry, not this arm.
const TOP_LEVEL = POPULATION.filter((type) => (fallbackNamePathFor(type)?.length ?? 0) <= 1);

const ask = (
  type: string,
  logicalId: string,
  scope: typeof v13 | typeof legacy,
  input: { physicalId?: string; createdVia?: 'sdk' | 'cc-api'; desired?: Record<string, unknown> } = {}
) =>
  withStackScope(scope, () =>
    withNameGeneration({ logicalId, generation: 1 }, () =>
      replacementGeneratedNameMoves({
        oldResourceType: type,
        newResourceType: type,
        oldVia: 'cc-api',
        createdVia: input.createdVia ?? 'sdk',
        desiredProperties: input.desired ?? {},
        physicalId: input.physicalId ?? 'held-by-cloud-control',
        logicalId,
      })
    )
  );

describe('a recreate onto the SDK provider knows the generated name of a type with a legacy logical-id arm (go-to-k/cdkd#9133)', () => {
  it('the population is exactly the audited types', () => {
    expect([...POPULATION].sort()).toEqual([...AUDITED].sort());
  });

  it.each(TOP_LEVEL)('%s: moves to the name its SDK provider sends', (type) => {
    const expected = withStackScope(v13, () =>
      withNameGeneration({ logicalId: 'Res', generation: 1 }, () => generatedNameFor(type, 'Res'))
    );
    expect(expected).toContain(stackInstanceNameSuffix(ID, 'Res', 1));
    expect(ask(type, 'Res', v13)).toEqual({
      property: fallbackNamePropertyFor(type),
      desiredName: expected,
      heldName: undefined,
      heldProperty: undefined,
      physicalId: 'held-by-cloud-control',
      generated: true,
    });
  });

  it.each(TOP_LEVEL)('%s: answers nothing on a legacy stack', (type) => {
    expect(ask(type, 'Res', legacy)).toBeUndefined();
  });

  it.each(TOP_LEVEL)('%s: answers nothing when the template declares the name', (type) => {
    const property = fallbackNamePropertyFor(type)!;
    expect(ask(type, 'Res', v13, { desired: { [property]: 'mine' } })).toBeUndefined();
  });

  it.each(TOP_LEVEL)('%s: a declared empty name counts as declared (the provider sends it)', (type) => {
    const property = fallbackNamePropertyFor(type)!;
    expect(ask(type, 'Res', v13, { desired: { [property]: '' } })).toBeUndefined();
  });

  it('a job whose old id already names the next generation does not move', () => {
    const held = withStackScope(v13, () =>
      withNameGeneration({ logicalId: 'Job', generation: 1 }, () =>
        generatedNameFor('AWS::Glue::Job', 'Job')
      )
    );
    expect(ask('AWS::Glue::Job', 'Job', v13, { physicalId: held })).toBeUndefined();
  });

  it('a create on Cloud Control keeps answering through its own arm', () => {
    const answer = ask('AWS::Glue::Job', 'Job', v13, { createdVia: 'cc-api' });
    expect(answer?.desiredName).toContain(stackInstanceNameSuffix(ID, 'Job', 1));
  });

  it.each([
    ['ON_DEMAND', 'sdk', false],
    ['SCHEDULED', 'sdk', false],
    ['EVENT', 'sdk', false],
    ['CONDITIONAL', 'sdk', true],
    ['ON_DEMAND', 'cc-api', false],
    ['CONDITIONAL', 'cc-api', true],
  ] as const)(
    'a Glue trigger of type %s in a workflow, created via %s, moves: %s (one start trigger per workflow)',
    (type, createdVia, moves) => {
      const answer = ask('AWS::Glue::Trigger', 'Trig', v13, {
        createdVia,
        desired: { WorkflowName: 'wf', Type: type },
      });
      expect(answer !== undefined).toBe(moves);
    }
  );

  it('a start trigger outside a workflow moves', () => {
    expect(ask('AWS::Glue::Trigger', 'Trig', v13, { desired: { Type: 'ON_DEMAND' } })).toBeDefined();
  });
});
