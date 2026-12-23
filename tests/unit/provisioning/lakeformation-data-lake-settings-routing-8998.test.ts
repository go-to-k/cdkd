import { describe, expect, it } from 'vite-plus/test';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import * as classes from '../../../src/provisioning/provider-classes.js';
import { registerAllProviders } from '../../../src/provisioning/register-providers.js';
import { IntrinsicFunctionResolver } from '../../../src/deployment/intrinsic-function-resolver.js';
import { validateRecreateTargets } from '../../../src/deployment/recreate-targets.js';
import { replacesDeleteFirst } from '../../../src/deployment/delete-first-replacement-types.js';
import { AttributeFetcher } from '../../../src/analyzer/orphan-rewriter/attribute-fetcher.js';
import type { StackState } from '../../../src/types/state.js';

const TYPE = 'AWS::LakeFormation::DataLakeSettings';
const REPLACE = { MutationType: 'REPLACE' };
const registry = new ProviderRegistry();
registerAllProviders(registry, classes);

describe('AWS::LakeFormation::DataLakeSettings routing (#8998)', () => {
  it.each([
    ['the CDK default, no MutationType', {}, undefined, undefined, 'sdk'],
    ['APPEND', { MutationType: 'APPEND' }, undefined, undefined, 'sdk'],
    ['REPLACE', REPLACE, undefined, undefined, 'cc-api'],
    ['a member newer than the schema snapshot', { NewerMember: 1 }, undefined, undefined, 'sdk'],
    ['REPLACE recorded on Cloud Control', REPLACE, REPLACE, 'cc-api', 'cc-api'],
    ['REPLACE to APPEND stays where the record is', {}, REPLACE, 'cc-api', 'cc-api'],
    ['APPEND to REPLACE stays on the provider that refuses it', REPLACE, {}, 'sdk', 'sdk'],
    ['the same with only Parameters', REPLACE, { Parameters: { A: 'b' } }, 'sdk', 'sdk'],
    ['REPLACE where the logical id was another type', REPLACE, { RoleName: 'r' }, undefined, 'cc-api'],
  ] as const)('%s', (_name, properties, previousProperties, provisionedBy, expected) => {
    const decision = registry.getProviderFor({
      resourceType: TYPE,
      properties,
      previousProperties,
      provisionedBy,
      quiet: true,
    });
    expect(decision.provisionedBy).toBe(expected);
  });

  it('--recreate-via-cc-api refuses APPEND, which Cloud Control could not create again', () => {
    const blocked = (properties: Record<string, unknown>) =>
      validateRecreateTargets({
        template: { Resources: { R: { Type: TYPE, Properties: properties } } },
        state: {
          version: 18,
          stackName: 'S',
          resources: {
            R: { resourceType: TYPE, physicalId: '1|main', properties: {}, provisionedBy: 'sdk' },
          },
          outputs: {},
          lastModified: 0,
        } as unknown as StackState,
        recreateViaCcApi: ['R'],
        allowUnsupportedProperties: new Set(),
        forceStatefulRecreation: false,
      }).blockedNoCcRoute.map((target) => target.reason);
    expect(blocked({})).toEqual(['Cloud Control only accepts it with MutationType REPLACE']);
    expect(blocked(REPLACE)).toEqual([]);
  });

  it('Fn::GetAtt serves the CloudFormation attributes, never the ownership record', async () => {
    const context = {
      template: { Resources: { R: { Type: TYPE, Properties: {} } } },
      resources: {
        R: {
          physicalId: '123456789012|main',
          resourceType: TYPE,
          properties: {},
          attributes: { UniqueId: 'main', 'cdkd:AddedSettings': '{"all":{"Admins":["x"]}}' },
          dependencies: [],
        },
      },
    } as never;
    const get = (name: string) =>
      new IntrinsicFunctionResolver().resolve({ 'Fn::GetAtt': ['R', name] }, context);
    expect(await get('UniqueId')).toBe('main');
    const read = await get('cdkd:AddedSettings').catch((error: Error) => error.message);
    expect(String(read)).not.toContain('Admins');
  });

  it('state orphan --force does not splice the ownership record into another resource', async () => {
    const orphan = {
      physicalId: '1|main',
      resourceType: TYPE,
      properties: {},
      attributes: { UniqueId: 'main', 'cdkd:AddedSettings': '{"all":{}}' },
    };
    const none = { getProviderFor: () => ({ provider: {} }) } as never;
    const fetcher = new AttributeFetcher({ R: orphan } as never, none, { force: true });
    expect(await fetcher.getAtt('R', 'UniqueId')).toMatchObject({ ok: true, value: 'main' });
    expect(await fetcher.getAtt('R', 'cdkd:AddedSettings')).toMatchObject({ ok: false });
  });

  it('a replacement deletes first, or the old copy would take out what the new one declares', () => {
    expect(replacesDeleteFirst(TYPE, TYPE)).toBe(true);
  });
});
