import { expect, it, vi } from 'vite-plus/test';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { installExpectedBaseline } from '../../../src/deployment/deploy-engine/observed-capture-expected.js';
import { buildReadCurrentStateContext } from '../../../src/deployment/read-current-state-context.js';
import { loadProviderRegistries } from '../_provider-registries.js';

/**
 * go-to-k/cdkd#8969, over generated updates with the real providers and nothing changed outside
 * cdkd: a resource drift finds clean has AWS's values stored as they are, and no deploy adds a
 * report. AWS answers a property in any of its spellings, and may fill in a default later.
 */

type Bag = Record<string, any>;
const inl = (n: string) => ({ PolicyName: n, PolicyDocument: { Version: '2012-10-17', Statement: [{ Effect: 'Allow', Action: '*', Resource: '*' }] } });
const r = (p: number, c = '10.0.0.0/8') => ({ IpProtocol: 'tcp', FromPort: p, ToPort: p, CidrIp: c });
// key, declared, forms AWS may answer for it with nobody touching it
const K: Record<string, [string, unknown, unknown[]][]> = {
  'AWS::Lambda::Function': [
    ['Environment', { Variables: { A: '1', B: '2' } }, [{ Variables: { A: '1', B: '2' } }, { Variables: { B: '2', A: '1' } }]],
    ['Timeout', '30', [30, '30']],
    ['Layers', ['a', 'b'], [['a', 'b']]],
    ['Tags', [{ Key: 'a', Value: '1' }], [[{ Key: 'a', Value: '1' }], [{ Key: 'aws:x', Value: 'y' }, { Key: 'a', Value: '1' }], { a: '1' }]],
    ['TracingConfig', undefined, [undefined, { Mode: 'PassThrough' }]],
    ['VpcConfig', { SubnetIds: ['s1', 's2'], SecurityGroupIds: ['g'] }, [{ SubnetIds: ['s1', 's2'], SecurityGroupIds: ['g'] }, { SubnetIds: ['s2', 's1'], SecurityGroupIds: ['g'] }]],
    ['Grown', { X: 1 }, [{ X: 1 }, { X: 1, Default: 'std' }]],
  ],
  'AWS::S3::Bucket': [
    ['LifecycleConfiguration', { Rules: [{ Status: 'Enabled', ExpirationInDays: 1 }] }, [{ Rules: [{ Id: 'g1', Status: 'Enabled', ExpirationInDays: 1 }] }, { Rules: [{ Id: 'g2', Status: 'Enabled', ExpirationInDays: 1 }] }]],
    ['VersioningConfiguration', { Status: 'Enabled' }, [{ Status: 'Enabled' }]],
    ['PublicAccessBlockConfiguration', undefined, [undefined, { BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true }]],
    ['OwnershipControls', undefined, [undefined, { Rules: [{ ObjectOwnership: 'BucketOwnerEnforced' }] }]],
    ['BucketEncryption', undefined, [undefined, { ServerSideEncryptionConfiguration: [{ ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } }] }]],
  ],
  'AWS::IAM::Role': [
    ['ManagedPolicyArns', ['arn:aws:iam::aws:policy/A', 'arn:aws:iam::aws:policy/B'], [['arn:aws:iam::aws:policy/A', 'arn:aws:iam::aws:policy/B'], ['arn:aws:iam::aws:policy/B', 'arn:aws:iam::aws:policy/A']]],
    ['Policies', undefined, [undefined, []]],
    ['AssumeRolePolicyDocument', { Statement: [{ Effect: 'Allow', Action: 'sts:AssumeRole', Principal: { Service: 'l' } }] }, [{ Version: '2008-10-17', Statement: [{ Effect: 'Allow', Action: 'sts:AssumeRole', Principal: { Service: 'l' } }] }, { Statement: [{ Effect: 'Allow', Action: ['sts:AssumeRole'], Principal: { Service: ['l'] } }], Version: '2008-10-17' }]],
    ['MaxSessionDuration', undefined, [undefined, 3600]],
    ['Path', undefined, [undefined, '/']],
  ],
  'AWS::EC2::SecurityGroup': [
    ['SecurityGroupIngress', [r(22), r(80)], [[r(22), r(80)], [r(80), r(22)], [{ ...r(22), Description: '' }, r(80)]]],
    ['SecurityGroupEgress', undefined, [undefined, [], [{ IpProtocol: '-1', CidrIp: '0.0.0.0/0' }], [{ IpProtocol: '-1', CidrIp: '0.0.0.0/0' }, { IpProtocol: '-1', CidrIpv6: '::/0' }]]],
    ['Tags', [{ Key: 'b', Value: '1' }, { Key: 'a', Value: '2' }], [[{ Key: 'b', Value: '1' }, { Key: 'a', Value: '2' }], [{ Key: 'a', Value: '2' }, { Key: 'b', Value: '1' }]]],
  ],
  'AWS::RDS::DBInstance': [
    ['PubliclyAccessible', undefined, [undefined, false]],
    ['AllocatedStorage', '20', ['20', 20]],
    ['EngineVersion', '15', ['15.4', '15.5', '15']],
    ['AvailabilityZone', undefined, [undefined, 'a', 'b']],
    ['VPCSecurityGroups', ['g1', 'g2'], [['g1', 'g2'], ['g2', 'g1']]],
  ],
  'AWS::CodeBuild::Project': [
    ['Environment', { Type: 'L', Image: 'i', ComputeType: 'c' }, [{ Type: 'L', Image: 'i', ComputeType: 'c' }, { Type: 'L', Image: 'i', ComputeType: 'c', PrivilegedMode: false }]],
    ['Artifacts', { Type: 'NO_ARTIFACTS' }, [{ Type: 'NO_ARTIFACTS' }]],
    ['TimeoutInMinutes', undefined, [undefined, 60]],
  ],
};

const registry = loadProviderRegistries().realAws;
const sibling = { physicalId: 'p', resourceType: 'AWS::IAM::Policy', properties: { ...inl('p'), Roles: ['r-1'] }, attributes: {}, dependencies: [] };

it.each(Object.entries(K))('an ordinary deploy adds no report: %s', async (type, keys) => {
  let seed = 7;
  const pick = (count: number): number => (seed = (seed * 48271) % 2147483647) % count;
  const { provider } = registry.getProviderFor({ resourceType: type } as never);
  const logger = { debug: vi.fn(), warn: vi.fn() };
  const rec = (properties: Bag, observedProperties?: Bag): any =>
    structuredClone({ physicalId: 'r-1', resourceType: type, properties, attributes: {}, dependencies: [], ...(observedProperties && { observedProperties }) });
  let clean = 0;
  for (let i = 0; i < 400; i++) {
    const before: Bag = { Description: 'a' };
    const after: Bag = { Description: 'b' };
    const earlier: Bag = { Description: 'a' };
    const read: Bag = { Description: 'b' };
    const set = (bag: Bag, key: string, value: unknown): void => {
      if (value !== undefined) bag[key] = structuredClone(value);
    };
    const sent: string[] = [];
    for (const [key, declared, forms] of keys) {
      const change = declared === undefined ? 'none' : (['added', 'removed', 'none', 'none', 'none', 'edited'] as const)[pick(6)];
      const edited = change === 'edited' && Array.isArray(declared);
      let was = pick(forms.length);
      const now = pick(forms.length);
      // An undeclared value may appear, but nobody removes one.
      if (declared === undefined && was > now) was = now;
      if (edited) { const [, ...rest] = declared; set(before, key, rest); set(earlier, key, rest); }
      else if (change !== 'added') { set(before, key, declared); set(earlier, key, forms[was]); }
      if (change !== 'removed') { set(after, key, declared); set(read, key, forms[now]); }
      if (edited || change === 'added' || change === 'removed') sent.push(key);
    }
    const siblings: Bag = {};
    if (type === 'AWS::IAM::Role' && pick(2) === 1) {
      siblings['P'] = sibling;
      read['Policies'] = [inl('p')];
      if (pick(2) === 1) earlier['Policies'] = [inl('p')];
    }
    const drift = async (baseline: Bag): Promise<string[]> => {
      const resource = rec(after, baseline);
      const changes = await computeDriftChanges({
        resource, logicalId: 'R', provider, comparisonBaseline: resource.observedProperties, aws: structuredClone(read),
        resolvePrincipalUniqueId: async () => undefined,
        readContext: buildReadCurrentStateContext({ resources: { ...siblings, R: resource } } as never, 'R'),
      });
      return changes.map((c) => c.path);
    };
    const target = rec(after);
    await installExpectedBaseline(
      { logger, providerRegistry: { getProviderFor: () => ({ provider }) } as never },
      'R', target, structuredClone(read), { ...siblings, R: target }, rec(before, earlier)
    );
    // The earlier baseline, with what this update sent as AWS took it.
    const asBefore = { ...earlier, Description: 'b' } as Bag;
    for (const key of sent) if (Object.hasOwn(read, key)) asBefore[key] = read[key]; else delete asBefore[key];
    const reported = await drift(asBefore);
    const now = await drift(target.observedProperties);
    expect(now.filter((path) => !reported.includes(path)), JSON.stringify({ before, after, earlier, read })).toEqual([]);
    if (reported.length > 0) continue;
    clean++;
    expect(target.observedProperties).toEqual(read);
  }
  expect(clean).toBeGreaterThan(50);
  expect(logger.warn).not.toHaveBeenCalled();
});
