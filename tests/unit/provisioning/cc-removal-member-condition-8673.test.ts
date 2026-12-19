/**
 * A refusal conditioned on a sibling's member (`onlyWhileMemberDeclared`,
 * go-to-k/cdkd#8673): a Lambda function's `Runtime` removal is refused on
 * Cloud Control only while the desired `Code` declares inline `ZipFile`, as
 * CloudFormation fails that update alone. Generated over every such row, at
 * plan time and on the rollback keep, which share `refusalAppliesBeside`.
 */
import { describe, expect, it } from 'vite-plus/test';
import {
  CC_TOP_LEVEL_REMOVALS,
  findCcTopLevelRemovalRefusals,
  refusalAppliesBeside,
} from '../../../src/provisioning/cc-top-level-removals.js';
import { TOP_LEVEL_PROPERTIES } from '../../../src/provisioning/top-level-required.generated.js';
import { keptRemovalWarning } from '../../../src/deployment/rollback-executor/replay-cc-removal-keep.js';
import type { ResourceChange, ResourceState } from '../../../src/types/state.js';

const conditioned = [...CC_TOP_LEVEL_REMOVALS].flatMap(([type, props]) =>
  Object.entries(props).flatMap(([property, measurement]) =>
    measurement.onlyWhileMemberDeclared ? [{ type, property, measurement }] : []
  )
);

const find = (
  type: string,
  property: string,
  recordedHolder: unknown,
  desiredHolder: unknown,
  holderKey: string,
  route = true
) => {
  const changes: ResourceChange['propertyChanges'] = [
    { path: property, oldValue: 'x', newValue: undefined, requiresReplacement: false },
  ];
  if (desiredHolder !== recordedHolder) {
    changes.push({
      path: holderKey,
      oldValue: recordedHolder,
      newValue: desiredHolder,
      requiresReplacement: false,
    });
  }
  return findCcTopLevelRemovalRefusals({
    stateResources: {
      R: {
        physicalId: 'p',
        resourceType: type,
        properties: { [property]: 'x', [holderKey]: recordedHolder },
        attributes: {},
        dependencies: [],
      } as ResourceState,
    },
    changes: new Map([
      ['R', { logicalId: 'R', changeType: 'UPDATE', resourceType: type, propertyChanges: changes }],
    ]),
    routesToCloudControl: () => route,
  });
};

describe('refusals conditioned on a sibling member (#8673)', () => {
  it('carries the Lambda Runtime row on the Cloud Control route', () => {
    const row = CC_TOP_LEVEL_REMOVALS.get('AWS::Lambda::Function')?.['Runtime'];
    expect(row?.verdict).toBe('refuse-cfn-fails');
    expect(row?.onlyViaCloudControl).toBe(true);
    expect(row?.onlyWhileMemberDeclared).toEqual({ property: 'Code', member: 'ZipFile' });
    expect(row?.cause).toContain('Using the ZipFile attribute requires a runtime to be specified');
    expect(row?.nextStep).toContain('keep Runtime');
    expect(conditioned.length).toBeGreaterThanOrEqual(1);
  });

  it.each(conditioned)('names a real top-level holder for $type.$property', ({ type, property, measurement }) => {
    const { property: holder } = measurement.onlyWhileMemberDeclared!;
    expect(holder).not.toBe(property);
    expect(TOP_LEVEL_PROPERTIES.get(type)).toContain(holder);
  });

  it.each(conditioned)('refuses $type.$property only while the desired holder declares the member', ({ type, property, measurement }) => {
    const { property: holder, member } = measurement.onlyWhileMemberDeclared!;
    const withMember = { [member]: 'inline', Other: 'o' };
    const without = { Other: 'o' };
    const refused = (recorded: unknown, desired: unknown, route = true): string[] =>
      find(type, property, recorded, desired, holder, route).map((r) => r.property);
    // Unchanged holder: the record decides.
    expect(refused(withMember, withMember)).toEqual([property]);
    expect(refused(without, without)).toEqual([]);
    // The same deploy changes the holder: the desired side decides.
    expect(refused(without, withMember)).toEqual([property]);
    expect(refused(withMember, without)).toEqual([]);
    // A null member is no declaration, nor is a holder of another shape.
    for (const shape of [{ [member]: null }, [withMember], 'inline', null, undefined]) {
      expect(refused(shape, shape)).toEqual([]);
    }
    // SDK route: the refusal is Cloud Control's alone.
    expect(refused(withMember, withMember, false)).toEqual([]);
  });

  it.each(conditioned)('judges the rollback keep of $type.$property against the restored holder', ({ measurement }) => {
    const { property: holder, member } = measurement.onlyWhileMemberDeclared!;
    const applies = (restored: unknown): boolean =>
      refusalAppliesBeside(measurement, () => true, (key) =>
        key === holder ? [{ [member]: 'old' }, restored] : [undefined, undefined]
      );
    expect(applies({ [member]: 'inline' })).toBe(true);
    expect(applies({ S3Bucket: 'b' })).toBe(false);
    expect(applies(undefined)).toBe(false);
  });

  it('names the condition in the rollback keep warning of a conditioned row', () => {
    expect(keptRemovalWarning('F', 'AWS::Lambda::Function', 'Runtime')).toContain(
      'a Cloud Control deploy of a template without Runtime is refused while Code declares ZipFile.'
    );
    expect(keptRemovalWarning('J', 'AWS::Glue::Job', 'WorkerType')).toContain(
      'a Cloud Control deploy of a template without WorkerType is refused while it declares NumberOfWorkers.'
    );
  });
});
