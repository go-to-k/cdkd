import { describe, it, expect, vi } from 'vite-plus/test';
import {
  planOrphanAdoption,
  templateStillDeclares,
} from '../../../src/deployment/orphan-adoption.js';
import { explicitNamePropertyFor } from '../../../src/provisioning/resource-name.js';
import type { CloudFormationTemplate, ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState, StackOrphanRecord } from '../../../src/types/state.js';

function record(overrides: Partial<StackOrphanRecord> = {}): StackOrphanRecord {
  const state: ResourceState = {
    physicalId: 'cdkd-sandbox-KeptRole',
    resourceType: 'AWS::IAM::Role',
    properties: { Path: '/svc/' },
    attributes: { Arn: 'arn:aws:iam::111122223333:role/cdkd-sandbox-KeptRole' },
    deletionPolicy: 'Retain',
    ...(overrides.state ?? {}),
  };
  return { logicalId: 'KeptRole', orphanedAt: 1, ...overrides, state };
}

const declaringTemplate: CloudFormationTemplate = {
  Resources: { KeptRole: { Type: 'AWS::IAM::Role', Properties: { Path: '/svc/' } } },
} as CloudFormationTemplate;

function run(params: {
  records?: StackOrphanRecord[];
  managed?: string[];
  template?: CloudFormationTemplate;
  importImpl?: ResourceProvider['import'];
  claims?: string[];
}) {
  const importFn =
    params.importImpl ??
    (vi.fn(async () => ({ physicalId: 'cdkd-sandbox-KeptRole' })) as ResourceProvider['import']);
  const readSiblingClaims = vi.fn(async () => new Set(params.claims ?? []));
  return {
    readSiblingClaims,
    importFn,
    promise: planOrphanAdoption({
      records: params.records ?? [record()],
      managedLogicalIds: new Set(params.managed ?? []),
      template: params.template ?? declaringTemplate,
      stackName: 'MyStack',
      region: 'us-east-1',
      getProvider: () => ({ import: importFn }) as unknown as ResourceProvider,
      // Keep the real lookup: it drives both the explicit-name guard and the allow-list gate, and
      // a stub hides the gate.
      nameProperties: (t) => {
        const real = explicitNamePropertyFor(t);
        return real === undefined ? [] : [real];
      },
      readSiblingClaims,
      logger: { debug: vi.fn() },
    }),
  };
}

describe('planOrphanAdoption (#2934)', () => {
  it('adopts the RECORDED state, with attributes merged rather than replaced', async () => {
    const { promise } = run({
      importImpl: vi.fn(async () => ({
        physicalId: 'cdkd-sandbox-KeptRole',
        // No `Arn` here on purpose: the readback is narrower than the record, so the attribute
        // merge is observable.
        attributes: { RoleId: 'AROAEXAMPLE' },
      })) as ResourceProvider['import'],
    });
    const plan = await promise;

    expect(Object.keys(plan.adopted)).toEqual(['KeptRole']);
    expect(plan.adopted['KeptRole']?.properties).toEqual({ Path: '/svc/' });
    expect(plan.adopted['KeptRole']?.attributes).toEqual({
      Arn: 'arn:aws:iam::111122223333:role/cdkd-sandbox-KeptRole',
      RoleId: 'AROAEXAMPLE',
    });
    expect(plan.remaining).toEqual([]);
    expect(plan.refusals).toEqual([]);
  });

  it('drops the record when the resource is gone from AWS', async () => {
    const { promise } = run({
      importImpl: vi.fn(async () => null) as ResourceProvider['import'],
    });
    const plan = await promise;

    expect(plan.adopted).toEqual({});
    expect(plan.remaining).toEqual([]);
    expect(plan.notices).toEqual([]);
  });

  it('KEEPS the record when the existence check THROWS', async () => {
    const { promise } = run({
      importImpl: vi.fn(async () => {
        throw new Error('Rate exceeded');
      }) as ResourceProvider['import'],
    });
    const plan = await promise;

    expect(plan.remaining).toHaveLength(1);
    expect(plan.adopted).toEqual({});
  });

  it('checks existence even when the template no longer declares the resource', async () => {
    const importFn = vi.fn(async () => null) as ResourceProvider['import'];
    const { promise } = run({
      template: { Resources: {} } as CloudFormationTemplate,
      importImpl: importFn,
    });
    const plan = await promise;

    expect(importFn).toHaveBeenCalledTimes(1);
    expect(plan.remaining).toEqual([]);
  });

  it('keeps and ANNOUNCES a record the template no longer declares', async () => {
    const { promise } = run({ template: { Resources: {} } as CloudFormationTemplate });
    const plan = await promise;

    expect(plan.adopted).toEqual({});
    expect(plan.remaining).toHaveLength(1);
    expect(plan.notices).toHaveLength(1);
    expect(plan.notices[0]).toContain('cdkd-sandbox-KeptRole');
    expect(plan.refusals).toEqual([]);
  });

  it('refuses when another stack already records the same physical id', async () => {
    const { promise } = run({ claims: ['cdkd-sandbox-KeptRole'] });
    const plan = await promise;

    expect(plan.adopted).toEqual({});
    expect(plan.refusals).toHaveLength(1);
    expect(plan.refusals[0]).toContain('another cdkd stack');
    expect(plan.remaining).toHaveLength(1);
  });

  it('keeps and announces when the provider implements no import()', async () => {
    const plan = await planOrphanAdoption({
      records: [record()],
      managedLogicalIds: new Set<string>(),
      template: declaringTemplate,
      stackName: 'MyStack',
      region: 'us-east-1',
      getProvider: () => ({}) as unknown as ResourceProvider,
      nameProperties: () => ['RoleName'],
      readSiblingClaims: async () => new Set<string>(),
      logger: { debug: vi.fn() },
    });

    expect(plan.adopted).toEqual({});
    expect(plan.remaining).toHaveLength(1);
    expect(plan.notices).toHaveLength(1);
    expect(plan.refusals).toEqual([]);
  });

  it('adds no AWS calls and reads no siblings when there are no records', async () => {
    const { promise, readSiblingClaims, importFn } = run({ records: [] });
    const plan = await promise;

    expect(importFn).not.toHaveBeenCalled();
    expect(readSiblingClaims).not.toHaveBeenCalled();
    expect(plan).toEqual({ adopted: {}, remaining: [], refusals: [], notices: [], warnings: [] });
  });

  it('drops a record whose logical id state already MANAGES, before any AWS call', async () => {
    const { promise, importFn } = run({ managed: ['KeptRole'] });
    const plan = await promise;

    expect(plan.adopted).toEqual({});
    expect(plan.remaining).toEqual([]);
    expect(importFn).not.toHaveBeenCalled();
  });

  it('keeps and announces when the provider lookup THROWS', async () => {
    const plan = await planOrphanAdoption({
      records: [record()],
      managedLogicalIds: new Set<string>(),
      template: declaringTemplate,
      stackName: 'MyStack',
      region: 'us-east-1',
      getProvider: () => {
        throw new Error('Unsupported resource type');
      },
      nameProperties: () => ['RoleName'],
      readSiblingClaims: async () => new Set<string>(),
      logger: { debug: vi.fn() },
    });

    expect(plan.adopted).toEqual({});
    expect(plan.remaining).toHaveLength(1);
    expect(plan.notices).toHaveLength(1);
    expect(plan.notices[0]).toContain('cannot route');
    expect(plan.refusals).toEqual([]);
  });

  it('ANNOUNCES a failed existence check rather than only logging it', async () => {
    const { promise } = run({
      importImpl: vi.fn(async () => {
        throw new Error('Rate exceeded');
      }) as ResourceProvider['import'],
    });
    const plan = await promise;

    expect(plan.notices).toHaveLength(1);
    expect(plan.notices[0]).toContain('could not confirm');
  });

  it('leaves recorded attributes untouched when the readback reports none', async () => {
    const { promise } = run({
      importImpl: vi.fn(async () => ({
        physicalId: 'cdkd-sandbox-KeptRole',
      })) as ResourceProvider['import'],
    });
    const plan = await promise;

    expect(plan.adopted['KeptRole']?.attributes).toEqual({
      Arn: 'arn:aws:iam::111122223333:role/cdkd-sandbox-KeptRole',
    });
  });

  it('reads sibling claims ONCE across several records', async () => {
    const { promise, readSiblingClaims } = run({
      records: [record(), record({ logicalId: 'Second' })],
      template: {
        Resources: {
          KeptRole: { Type: 'AWS::IAM::Role', Properties: {} },
          Second: { Type: 'AWS::IAM::Role', Properties: {} },
        },
      } as unknown as CloudFormationTemplate,
    });
    await promise;

    expect(readSiblingClaims).toHaveBeenCalledTimes(1);
  });

  it('drops a MASKED readback attribute instead of letting it overwrite a recorded one', async () => {
    const { promise } = run({
      importImpl: vi.fn(async () => ({
        physicalId: 'cdkd-sandbox-KeptRole',
        attributes: { Arn: '***', RoleId: '***', Extra: 'real' },
      })) as ResourceProvider['import'],
    });
    const plan = await promise;

    expect(plan.adopted['KeptRole']?.attributes).toEqual({
      Arn: 'arn:aws:iam::111122223333:role/cdkd-sandbox-KeptRole',
      Extra: 'real',
    });
    expect(plan.adopted['KeptRole']?.attributes).not.toHaveProperty('RoleId');
  });

  it('drops a key whose mask is NESTED, not only a top-level one', async () => {
    const { promise } = run({
      importImpl: vi.fn(async () => ({
        physicalId: 'cdkd-sandbox-KeptRole',
        // Don't add a partially masked container: masking is all-or-nothing per top-level key.
        attributes: {
          Tags: [{ Key: '***', Value: '***' }],
          Endpoint: { Address: '***', Port: '***' },
          Clean: { Nested: 'real' },
        },
      })) as ResourceProvider['import'],
    });
    const plan = await promise;

    const attrs = plan.adopted['KeptRole']?.attributes;
    expect(attrs).not.toHaveProperty('Tags');
    expect(attrs).not.toHaveProperty('Endpoint');
    expect(attrs?.['Clean']).toEqual({ Nested: 'real' });
  });

  it('an EMPTY readback container is not a mask, and is not treated as one', async () => {
    const { promise } = run({
      importImpl: vi.fn(async () => ({
        physicalId: 'cdkd-sandbox-KeptRole',
        attributes: { Empty: {}, EmptyList: [] },
      })) as ResourceProvider['import'],
    });
    const plan = await promise;

    expect(plan.adopted['KeptRole']?.attributes?.['Empty']).toEqual({});
    expect(plan.adopted['KeptRole']?.attributes?.['EmptyList']).toEqual([]);
  });

  it('a MASKED recorded attribute is KEPT — a readback never heals a redaction', async () => {
    const { promise } = run({
      records: [
        record({
          state: {
            physicalId: 'cdkd-sandbox-KeptRole',
            resourceType: 'AWS::IAM::Role',
            properties: { Path: '/svc/' },
            attributes: { Arn: '***' },
            deletionPolicy: 'Retain',
            provisionedBy: 'cc-api',
          },
        }),
      ],
      importImpl: vi.fn(async () => ({
        physicalId: 'cdkd-sandbox-KeptRole',
        attributes: { Arn: 'arn:aws:iam::111122223333:role/cdkd-sandbox-KeptRole' },
      })) as ResourceProvider['import'],
    });
    const plan = await promise;

    expect(plan.adopted['KeptRole']?.attributes?.['Arn']).toBe('***');
  });


  it('refuses AWS::Lambda::LayerVersion even though cdkd DOES name it', async () => {
    const { promise } = run({
      records: [
        record({
          state: {
            physicalId: 'arn:aws:lambda:us-east-1:111122223333:layer:utils:4',
            resourceType: 'AWS::Lambda::LayerVersion',
            properties: {},
            deletionPolicy: 'Retain',
          },
        }),
      ],
      template: {
        Resources: { KeptRole: { Type: 'AWS::Lambda::LayerVersion', Properties: {} } },
      } as unknown as CloudFormationTemplate,
      // Return the RECORDED id, or the physical-id mismatch refusal fires first and the case
      // passes on the wrong arm.
      importImpl: vi.fn(async () => ({
        physicalId: 'arn:aws:lambda:us-east-1:111122223333:layer:utils:4',
      })) as ResourceProvider['import'],
    });
    const plan = await promise;

    expect(plan.adopted).toEqual({});
    expect(plan.notices[0]).toContain('cannot update one in place');
  });

  it('adopts AWS::Lambda::CapacityProvider, which cdkd names since issue #3174', async () => {
    const { promise } = run({
      records: [
        record({
          logicalId: 'KeptProvider',
          state: {
            physicalId: 'MyStack-Provider',
            resourceType: 'AWS::Lambda::CapacityProvider',
            properties: {},
            deletionPolicy: 'Retain',
          },
        }),
      ],
      template: {
        Resources: { KeptProvider: { Type: 'AWS::Lambda::CapacityProvider', Properties: {} } },
      } as unknown as CloudFormationTemplate,
      importImpl: vi.fn(async () => ({
        physicalId: 'MyStack-Provider',
      })) as ResourceProvider['import'],
    });
    const plan = await promise;

    expect(Object.keys(plan.adopted)).toEqual(['KeptProvider']);
    expect(plan.adopted['KeptProvider']?.physicalId).toBe('MyStack-Provider');
    expect(plan.remaining).toEqual([]);
    expect(plan.refusals).toEqual([]);
  });

  it('refuses a type cdkd names NOWHERE — the allow-list gate alone', async () => {
    const { promise } = run({
      records: [
        record({
          state: {
            physicalId: 'fs-0123456789abcdef0',
            resourceType: 'AWS::EFS::FileSystem',
            properties: {},
            deletionPolicy: 'Retain',
          },
        }),
      ],
      template: {
        Resources: { KeptRole: { Type: 'AWS::EFS::FileSystem', Properties: {} } },
      } as unknown as CloudFormationTemplate,
      importImpl: vi.fn(async () => ({
        physicalId: 'fs-0123456789abcdef0',
      })) as ResourceProvider['import'],
    });
    const plan = await promise;

    // The type must be in neither name table nor the refusal set, so only the allow-list gate can
    // refuse it.
    expect(plan.adopted).toEqual({});
    expect(plan.remaining).toHaveLength(1);
    expect(plan.notices[0]).toContain('does not derive that');
  });

  it('never adopts a type cdkd does not name', async () => {
    const { promise } = run({
      records: [
        record({
          state: {
            physicalId: 'arn:aws:ecs:us-east-1:111122223333:task-definition/svc:7',
            resourceType: 'AWS::ECS::TaskDefinition',
            properties: {},
            deletionPolicy: 'Retain',
          },
        }),
      ],
      template: {
        Resources: { KeptRole: { Type: 'AWS::ECS::TaskDefinition', Properties: {} } },
      } as unknown as CloudFormationTemplate,
      // Return the recorded id, or the physical-id mismatch refusal fires first and hides the
      // exclusion arm.
      importImpl: vi.fn(async () => ({
        physicalId: 'arn:aws:ecs:us-east-1:111122223333:task-definition/svc:7',
      })) as ResourceProvider['import'],
    });
    const plan = await promise;

    expect(plan.adopted).toEqual({});
    expect(plan.remaining).toHaveLength(1);
    // Assert this arm's own sentence: the shared prefix matches both arms and would miss a dropped
    // ADOPTION_REFUSED_TYPES entry.
    expect(plan.notices[0]).toContain('cannot update one in place');
  });

  it('an excluded type whose resource is GONE still drops its record', async () => {
    const { promise } = run({
      records: [
        record({
          state: {
            physicalId: 'arn:aws:ecs:us-east-1:111122223333:task-definition/svc:7',
            resourceType: 'AWS::ECS::TaskDefinition',
            properties: {},
            deletionPolicy: 'Retain',
          },
        }),
      ],
      importImpl: vi.fn(async () => null) as ResourceProvider['import'],
    });
    const plan = await promise;

    expect(plan.remaining).toEqual([]);
    expect(plan.notices).toEqual([]);
  });

  it('an excluded type ALREADY in state drops its record too', async () => {
    const { promise, importFn } = run({
      records: [
        record({
          state: {
            physicalId: 'arn:aws:ecs:us-east-1:111122223333:task-definition/svc:7',
            resourceType: 'AWS::ECS::TaskDefinition',
            properties: {},
            deletionPolicy: 'Retain',
          },
        }),
      ],
      managed: ['KeptRole'],
    });
    const plan = await promise;

    expect(plan.remaining).toEqual([]);
    expect(importFn).not.toHaveBeenCalled();
  });

  it('a recorded attribute wins over an unmasked readback one', async () => {
    const { promise } = run({
      importImpl: vi.fn(async () => ({
        physicalId: 'cdkd-sandbox-KeptRole',
        attributes: { Arn: 'arn:aws:iam::999988887777:role/someone-else' },
      })) as ResourceProvider['import'],
    });
    const plan = await promise;

    expect(plan.adopted['KeptRole']?.attributes?.['Arn']).toBe(
      'arn:aws:iam::111122223333:role/cdkd-sandbox-KeptRole'
    );
  });

  it('refuses when the provider answers for a DIFFERENT physical id', async () => {
    const { promise } = run({
      importImpl: vi.fn(async () => ({
        physicalId: 'some-other-role',
      })) as ResourceProvider['import'],
    });
    const plan = await promise;

    expect(plan.adopted).toEqual({});
    expect(plan.remaining).toHaveLength(1);
    expect(plan.notices[0]).toContain('some-other-role');
  });

  it('does not read siblings when the cheaper checks already declined', async () => {
    const { promise, readSiblingClaims } = run({
      template: { Resources: {} } as CloudFormationTemplate,
    });
    await promise;
    expect(readSiblingClaims).not.toHaveBeenCalled();
  });
});

describe('templateStillDeclares (#2934)', () => {
  const rec = record();

  it('true when the logical id and type match and no name is supplied', () => {
    expect(templateStillDeclares(declaringTemplate, rec, ['RoleName'])).toBe(true);
  });

  it('false when a bucket prefix fixes the name (go-to-k/cdkd#2762)', () => {
    const bucket = record({ logicalId: 'B', state: { resourceType: 'AWS::S3::Bucket' } } as never);
    const template = (properties: Record<string, unknown>): CloudFormationTemplate =>
      ({
        Resources: { B: { Type: 'AWS::S3::Bucket', Properties: properties } },
      }) as CloudFormationTemplate;
    expect(templateStillDeclares(template({}), bucket, ['BucketName'])).toBe(true);
    expect(templateStillDeclares(template({ BucketNamePrefix: 'p' }), bucket, ['BucketName'])).toBe(
      false
    );
  });

  it('false when the logical id is absent', () => {
    expect(templateStillDeclares({ Resources: {} } as CloudFormationTemplate, rec, [])).toBe(false);
  });

  it('false when the same logical id now carries a DIFFERENT type', () => {
    const template = {
      Resources: { KeptRole: { Type: 'AWS::IAM::User', Properties: {} } },
    } as unknown as CloudFormationTemplate;
    expect(templateStillDeclares(template, rec, [])).toBe(false);
  });

  it('false when the template supplies an explicit name', () => {
    const template = {
      Resources: { KeptRole: { Type: 'AWS::IAM::Role', Properties: { RoleName: 'chosen' } } },
    } as unknown as CloudFormationTemplate;
    expect(templateStillDeclares(template, rec, ['RoleName'])).toBe(false);
  });

  it('false when the name property carries an unresolved intrinsic', () => {
    const template = {
      Resources: {
        KeptRole: { Type: 'AWS::IAM::Role', Properties: { RoleName: { Ref: 'NameParam' } } },
      },
    } as unknown as CloudFormationTemplate;
    expect(templateStillDeclares(template, rec, ['RoleName'])).toBe(false);
  });
});
