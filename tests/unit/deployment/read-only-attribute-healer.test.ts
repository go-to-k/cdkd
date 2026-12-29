/**
 * Issue [go-to-k/cdkd#3456](https://github.com/go-to-k/cdkd/issues/3456): the
 * read-only stale-attribute healer `cdkd diff` supplies — the read itself
 * (`readRecordAttributes`) and the factory's eligibility, memo, region binding
 * and never-throw contract. The diff wiring is pinned in
 * `tests/unit/cli/diff-recursive-stale-attribute-heal.test.ts` and
 * `tests/unit/cli/diff-stale-attribute-heal-3456.test.ts`.
 */

import { describe, it, expect, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});
// go-to-k/cdkd#6490: a normalizer's account and partition come from the shared
// per-credential lookup, answered here for the region it is asked in.
vi.mock('../../../src/deployment/intrinsic-function-resolver.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/deployment/intrinsic-function-resolver.js')>()),
  getAccountInfo: vi.fn(async (region?: string) => ({
    accountId: '123456789012',
    region: region ?? 'us-east-1',
    partition: 'aws',
  })),
}));

import { getLogger } from '../../../src/utils/logger.js';
import {
  createReadOnlyAttributeHealerFactory,
  readRecordAttributes,
} from '../../../src/deployment/read-only-attribute-healer.js';
import { SECRET_MASK } from '../../../src/deployment/secret-redaction.js';
import type { ResourceImportResult, ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';

const record = (overrides: Partial<ResourceState> = {}): ResourceState => ({
  physicalId: '/app/p',
  resourceType: 'AWS::SSM::Parameter',
  properties: { Name: '/app/p', Type: 'String', Value: 'v' },
  attributes: { Type: 'String' },
  ...overrides,
});

function providerAnswering(
  answer: (knownPhysicalId: string | undefined) => ResourceImportResult | null
): ResourceProvider & { import: ReturnType<typeof vi.fn> } {
  return {
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    import: vi.fn(async (input: { knownPhysicalId?: string }) => answer(input.knownPhysicalId)),
  } as unknown as ResourceProvider & { import: ReturnType<typeof vi.fn> };
}

const passThrough = <T>(_region: string, fn: () => Promise<T>): Promise<T> => fn();

/** `inRegion` that records the region it was entered with. */
function recordingInRegion(): {
  regions: string[];
  inRegion: <T>(region: string, fn: () => Promise<T>) => Promise<T>;
} {
  const regions: string[] = [];
  return {
    regions,
    inRegion: (region, fn) => {
      regions.push(region);
      return fn();
    },
  };
}

describe('readRecordAttributes (go-to-k/cdkd#3456)', () => {
  const read = (provider: ResourceProvider, resource = record()) =>
    readRecordAttributes({
      provider,
      logicalId: 'Param',
      resource,
      stackName: 'S',
      region: 'eu-west-1',
    });

  it("asks import() by the record's physical id, in the stack's region", async () => {
    const provider = providerAnswering((id) => ({ physicalId: id!, attributes: { Arn: 'arn:x' } }));
    await expect(read(provider)).resolves.toEqual({ kind: 'read', attributes: { Arn: 'arn:x' } });
    expect(provider.import).toHaveBeenCalledWith({
      logicalId: 'Param',
      resourceType: 'AWS::SSM::Parameter',
      stackName: 'S',
      region: 'eu-west-1',
      properties: { Name: '/app/p', Type: 'String', Value: 'v' },
      knownPhysicalId: '/app/p',
    });
  });

  it('drops empty values, and a masked one into withheldKeys', async () => {
    const provider = providerAnswering((id) => ({
      physicalId: id!,
      attributes: { Arn: 'arn:x', Empty: '', Nothing: null, Hidden: SECRET_MASK },
    }));
    await expect(read(provider)).resolves.toEqual({
      kind: 'read',
      attributes: { Arn: 'arn:x' },
      withheldKeys: ['Hidden'],
    });
  });

  it('reports not-found for a null answer, not-attempted for a provider with no import()', async () => {
    await expect(read(providerAnswering(() => null))).resolves.toEqual({ kind: 'not-found' });
    const noImport = { create: vi.fn(), update: vi.fn(), delete: vi.fn() } as unknown as ResourceProvider;
    await expect(read(noImport)).resolves.toEqual({ kind: 'not-attempted' });
  });

  // go-to-k/cdkd#3211: the provider here echoes whatever id it is asked about,
  // so without the guard each of these reads back as `read` for a record that
  // names no resource.
  for (const [label, physicalId] of [
    ['an empty', ''],
    ['a whitespace-only', '  '],
    ['an absent', undefined],
    ['a non-string', 5],
  ] as Array<[string, unknown]>) {
    it(`does not call import() for ${label} physical id (go-to-k/cdkd#3211)`, async () => {
      const provider = providerAnswering((id) => ({
        physicalId: id as string,
        attributes: { Arn: 'arn:x' },
      }));
      await expect(
        read(provider, record({ physicalId: physicalId as string }))
      ).resolves.toEqual({ kind: 'not-attempted' });
      expect(provider.import).not.toHaveBeenCalled();
    });
  }

  it('refuses an answer for a DIFFERENT physical id', async () => {
    const provider = providerAnswering(() => ({ physicalId: '/other', attributes: { Arn: 'arn:other' } }));
    await expect(read(provider)).rejects.toThrow(
      'the provider answered for a different resource (/other) than the one asked about (/app/p)'
    );
  });
});

describe('readRecordAttributes addresses a cc-api record on the route it took (go-to-k/cdkd#5654)', () => {
  const ARN = 'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service';
  const CC_ID = `${ARN}|my-cluster`;
  const ecsRecord = (physicalId: string, provisionedBy: 'cc-api' | 'sdk' = 'cc-api') =>
    ({
      physicalId,
      resourceType: 'AWS::ECS::Service',
      properties: { Cluster: 'my-cluster' },
      attributes: {},
      dependencies: [],
      provisionedBy,
    }) as unknown as ResourceState;
  const readEcs = (provider: ResourceProvider, resource: ResourceState) =>
    readRecordAttributes({ provider, logicalId: 'Svc', resource, stackName: 'S', region: 'us-east-1' });
  const echo = () => providerAnswering((id) => ({ physicalId: id!, attributes: { Name: 'my-service' } }));

  it('an SDK provider is asked by the SDK form of a cc-api record id', async () => {
    const provider = echo();
    await expect(readEcs(provider, ecsRecord(CC_ID))).resolves.toEqual({
      kind: 'read',
      attributes: { Name: 'my-service' },
    });
    expect(provider.import.mock.calls[0]![0].knownPhysicalId).toBe(ARN);
  });

  it('the Cloud Control provider is asked by the recorded composite', async () => {
    const provider = Object.assign(Object.create(CloudControlProvider.prototype), {
      import: vi.fn(async (input: { knownPhysicalId?: string }) => ({
        physicalId: input.knownPhysicalId!,
        attributes: { ServiceName: 'my-service' },
      })),
    }) as ResourceProvider & { import: ReturnType<typeof vi.fn> };
    await readEcs(provider, ecsRecord(CC_ID));
    expect(provider.import.mock.calls[0]![0].knownPhysicalId).toBe(CC_ID);
  });

  it('an sdk record is never rewritten', async () => {
    const provider = echo();
    await readEcs(provider, ecsRecord(ARN, 'sdk'));
    expect(provider.import.mock.calls[0]![0].knownPhysicalId).toBe(ARN);
  });

  it('rejects, with no read, a cc-api id the normalizer refuses', async () => {
    const provider = echo();
    await expect(
      readEcs(provider, ecsRecord('arn:aws:ecs:us-east-1:123456789012:cluster/my-cluster|my-service'))
    ).rejects.toThrow(/Svc \(AWS::ECS::Service\) cannot move from Cloud Control/);
    expect(provider.import).not.toHaveBeenCalled();
  });

  it("hands a normalizer the record's properties and the region the read is in (go-to-k/cdkd#6490)", async () => {
    const id = '20803c2a-0b8f-4df4-a600-11eda6efc69b';
    const provider = echo();
    const acl = {
      physicalId: `my-acl|${id}|REGIONAL`,
      resourceType: 'AWS::WAFv2::WebACL',
      properties: { Name: 'my-acl', Scope: 'REGIONAL' },
      attributes: {},
      dependencies: [],
      provisionedBy: 'cc-api',
    } as unknown as ResourceState;
    await readRecordAttributes({ provider, logicalId: 'Acl', resource: acl, stackName: 'S', region: 'eu-west-1' });
    expect(provider.import.mock.calls[0]![0].knownPhysicalId).toBe(
      `arn:aws:wafv2:eu-west-1:123456789012:regional/webacl/my-acl/${id}`
    );
    // The record's own Scope is what the id is checked against.
    const mismatched = { ...acl, properties: { Scope: 'CLOUDFRONT' } } as unknown as ResourceState;
    await expect(
      readRecordAttributes({ provider: echo(), logicalId: 'Acl', resource: mismatched, stackName: 'S', region: 'us-east-1' })
    ).rejects.toThrow(/Acl \(AWS::WAFv2::WebACL\) cannot move from Cloud Control/);
  });

  it('refuses the attributes of a repository the recorded name reaches but Cloud Control did not record (go-to-k/cdkd#6490)', async () => {
    const ccId = 'b4019a38-d7a8-4176-96f0-f53991fd3c5a';
    const repo = {
      physicalId: ccId,
      resourceType: 'AWS::CodeCommit::Repository',
      properties: { RepositoryName: 'my-repo' },
      attributes: {},
      dependencies: [],
      provisionedBy: 'cc-api',
    } as unknown as ResourceState;
    const read = (repositoryId: string) =>
      readRecordAttributes({
        provider: providerAnswering((id) => ({ physicalId: id!, attributes: { RepositoryId: repositoryId } })),
        logicalId: 'Repo',
        resource: repo,
        stackName: 'S',
        region: 'us-east-1',
      });
    await expect(read(ccId)).resolves.toEqual({ kind: 'read', attributes: { RepositoryId: ccId } });
    await expect(read('d26c8cf1-5737-4ea9-8820-394b84eb5bc7')).rejects.toThrow(
      /Repo \(AWS::CodeCommit::Repository\) cannot move .*RepositoryId Cloud Control recorded/
    );
  });

  it('checks the RepositoryId even when the repository is NAMED like it (go-to-k/cdkd#6490)', async () => {
    const ccId = 'b4019a38-d7a8-4176-96f0-f53991fd3c5a';
    const repo = {
      physicalId: ccId,
      resourceType: 'AWS::CodeCommit::Repository',
      // The name equals the Cloud Control id, so the normalized id does not change.
      properties: { RepositoryName: ccId },
      attributes: {},
      dependencies: [],
      provisionedBy: 'cc-api',
    } as unknown as ResourceState;
    const provider = providerAnswering((id) => ({
      physicalId: id!,
      attributes: { RepositoryId: 'd26c8cf1-5737-4ea9-8820-394b84eb5bc7' },
    }));
    await expect(
      readRecordAttributes({ provider, logicalId: 'Repo', resource: repo, stackName: 'S', region: 'us-east-1' })
    ).rejects.toThrow(/Repo \(AWS::CodeCommit::Repository\) cannot move .*RepositoryId Cloud Control recorded/);
    expect(provider.import.mock.calls[0]![0].knownPhysicalId).toBe(ccId);
  });

  it('a factory healer turns a failed account lookup into a failed outcome, never a throw', async () => {
    const { getAccountInfo } = await import('../../../src/deployment/intrinsic-function-resolver.js');
    vi.mocked(getAccountInfo).mockRejectedValueOnce(new Error('STS is unreachable'));
    const provider = echo();
    const { inRegion } = recordingInRegion();
    const heal = createReadOnlyAttributeHealerFactory({ getProvider: () => provider, inRegion })(
      'S',
      'us-east-1'
    );
    const acl = {
      physicalId: 'my-acl|20803c2a-0b8f-4df4-a600-11eda6efc69b|REGIONAL',
      resourceType: 'AWS::WAFv2::WebACL',
      properties: { Scope: 'REGIONAL' },
      attributes: {},
      dependencies: [],
      provisionedBy: 'cc-api',
    } as unknown as ResourceState;
    await expect(heal('Acl', acl)).resolves.toMatchObject({ kind: 'failed' });
    expect(provider.import).not.toHaveBeenCalled();
  });
});

describe('createReadOnlyAttributeHealerFactory (go-to-k/cdkd#3456)', () => {
  it('routes the read through getProvider and inRegion, both given the STACK region', async () => {
    const provider = providerAnswering((id) => ({ physicalId: id!, attributes: { Arn: 'arn:x' } }));
    const getProvider = vi.fn(() => provider);
    const { regions, inRegion } = recordingInRegion();
    const heal = createReadOnlyAttributeHealerFactory({ getProvider, inRegion })('S', 'eu-west-1');
    const resource = record();
    await expect(heal('Param', resource)).resolves.toEqual({
      kind: 'read',
      attributes: { Arn: 'arn:x' },
    });
    expect(regions).toEqual(['eu-west-1']);
    expect(getProvider).toHaveBeenCalledWith(resource, 'eu-west-1');
  });

  it.each(['AWS::CloudFormation::Stack', 'AWS::CloudFormation::CustomResource', 'Custom::Thing'])(
    'never reads %s: its attributes are not an AWS read-back',
    async (resourceType) => {
      const getProvider = vi.fn();
      const { regions, inRegion } = recordingInRegion();
      const heal = createReadOnlyAttributeHealerFactory({ getProvider, inRegion })('S', 'us-east-1');
      await expect(heal('R', record({ resourceType }))).resolves.toEqual({ kind: 'not-attempted' });
      expect(getProvider).not.toHaveBeenCalled();
      expect(regions).toEqual([]);
    }
  );

  it('reads a record once per run, across healers and concurrent asks', async () => {
    const provider = providerAnswering((id) => ({ physicalId: id!, attributes: { Arn: 'arn:x' } }));
    const factory = createReadOnlyAttributeHealerFactory({
      getProvider: () => provider,
      inRegion: passThrough,
    });
    // Two healers for ONE node, as the per-stack diff and a nested child's
    // parameters build them.
    const [a, b] = await Promise.all([
      factory('S', 'us-east-1')('Param', record()),
      factory('S', 'us-east-1')('Param', record()),
    ]);
    expect(a).toBe(b);
    expect(provider.import).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['another stack', 'S2', 'us-east-1', 'Param', '/app/p'],
    ['another region', 'S', 'eu-west-1', 'Param', '/app/p'],
    ['another logical id', 'S', 'us-east-1', 'Other', '/app/p'],
    ['another physical id', 'S', 'us-east-1', 'Param', '/app/q'],
  ])('reads again for %s', async (_label, stackName, region, logicalId, physicalId) => {
    const provider = providerAnswering((id) => ({ physicalId: id!, attributes: { Arn: 'arn:x' } }));
    const factory = createReadOnlyAttributeHealerFactory({
      getProvider: () => provider,
      inRegion: passThrough,
    });
    await factory('S', 'us-east-1')('Param', record());
    await factory(stackName, region)(logicalId, record({ physicalId }));
    expect(provider.import).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['a `:` join', ['a:b', 'c'], ['a', 'b:c']],
    ['a NUL join', ['a\u0000b', 'c'], ['a', 'b\u0000c']],
    ['a `,` join', ['a,b', 'c'], ['a', 'b,c']],
  ])(
    'keeps two records apart whose parts would collide under %s',
    async (_label, [stackA, regionA], [stackB, regionB]) => {
      // Each answer names the region it was read in, so a shared memo entry
      // would hand the second record the FIRST record's read.
      const provider = providerAnswering((id) => ({ physicalId: id!, attributes: { Arn: 'arn:x' } }));
      const answers: string[] = [];
      const factory = createReadOnlyAttributeHealerFactory({
        getProvider: () => provider,
        inRegion: (region, fn) => {
          answers.push(region);
          return fn();
        },
      });
      await factory(stackA!, regionA!)('Param', record());
      await factory(stackB!, regionB!)('Param', record());
      expect(provider.import).toHaveBeenCalledTimes(2);
      expect(answers).toEqual([regionA, regionB]);
    }
  );

  it('never throws: a synchronous getProvider throw becomes a failed outcome', async () => {
    const error = new Error('No provider for AWS::Nope::Nope');
    const heal = createReadOnlyAttributeHealerFactory({
      getProvider: () => {
        throw error;
      },
      inRegion: passThrough,
    })('S', 'us-east-1');
    await expect(heal('Param', record())).resolves.toEqual({ kind: 'failed', error });
  });

  it('never throws: a synchronous inRegion throw becomes a failed outcome', async () => {
    const error = new Error('runWithStackAwsClients requires AwsClients configured with a region');
    const heal = createReadOnlyAttributeHealerFactory({
      getProvider: vi.fn(),
      inRegion: () => {
        throw error;
      },
    })('S', 'us-east-1');
    await expect(heal('Param', record())).resolves.toEqual({ kind: 'failed', error });
  });

  it('never throws: a rejected read and a mismatched answer become failed outcomes', async () => {
    const denied = Object.assign(new Error('denied'), { name: 'AccessDeniedException' });
    const rejecting = providerAnswering(() => {
      throw denied;
    });
    const heal = createReadOnlyAttributeHealerFactory({
      getProvider: () => rejecting,
      inRegion: passThrough,
    })('S', 'us-east-1');
    await expect(heal('Param', record())).resolves.toEqual({ kind: 'failed', error: denied });

    const mismatched = providerAnswering(() => ({ physicalId: '/other', attributes: { Arn: 'arn:o' } }));
    const heal2 = createReadOnlyAttributeHealerFactory({
      getProvider: () => mismatched,
      inRegion: passThrough,
    })('S', 'us-east-1');
    await expect(heal2('Param', record())).resolves.toMatchObject({ kind: 'failed' });
  });

  it('never throws: a record with a non-string resourceType becomes a failed outcome', async () => {
    const getProvider = vi.fn();
    const heal = createReadOnlyAttributeHealerFactory({ getProvider, inRegion: passThrough })(
      'S',
      'us-east-1'
    );
    // A hand-edited state row: the record is an unchecked cast.
    const torn = record({ resourceType: 42 as unknown as string });
    let outcome: Promise<unknown> | undefined;
    expect(() => {
      outcome = heal('Param', torn);
    }).not.toThrow();
    await expect(outcome).resolves.toMatchObject({ kind: 'failed' });
    expect(getProvider).not.toHaveBeenCalled();
  });

  it('memoizes a REJECTED read: a second ask with the same key issues no second import()', async () => {
    const denied = Object.assign(new Error('denied'), { name: 'AccessDeniedException' });
    const provider = providerAnswering(() => {
      throw denied;
    });
    const factory = createReadOnlyAttributeHealerFactory({
      getProvider: () => provider,
      inRegion: passThrough,
    });
    const first = await factory('S', 'us-east-1')('Param', record());
    const second = await factory('S', 'us-east-1')('Param', record());
    expect(first).toEqual({ kind: 'failed', error: denied });
    expect(second).toBe(first);
    expect(provider.import).toHaveBeenCalledTimes(1);
  });

  it('a throwing debug log does not turn a completed read into failed', async () => {
    const provider = providerAnswering((id) => ({ physicalId: id!, attributes: { Arn: 'arn:x' } }));
    const heal = createReadOnlyAttributeHealerFactory({ getProvider: () => provider, inRegion: passThrough })(
      'S',
      'us-east-1'
    );
    vi.mocked(getLogger().debug).mockImplementationOnce(() => {
      throw new Error('log sink closed');
    });
    await expect(heal('Param', record())).resolves.toEqual({ kind: 'read', attributes: { Arn: 'arn:x' } });
  });

  it('merges nothing into the record it was handed', async () => {
    const provider = providerAnswering((id) => ({ physicalId: id!, attributes: { Arn: 'arn:x' } }));
    const resource = record();
    const before = structuredClone(resource);
    await createReadOnlyAttributeHealerFactory({ getProvider: () => provider, inRegion: passThrough })(
      'S',
      'us-east-1'
    )('Param', resource);
    expect(resource).toEqual(before);
  });
});
