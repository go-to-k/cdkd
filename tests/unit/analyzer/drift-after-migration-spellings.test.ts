import { describe, it, expect } from 'vite-plus/test';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import { ownArnsOf } from '../../../src/cli/commands/drift/compare-changes.js';
import { ELBv2Provider } from '../../../src/provisioning/providers/elbv2-provider.js';

const ACCOUNT = '000000000000';

describe('an event source mapping on a function alias', () => {
  const type = 'AWS::Lambda::EventSourceMapping';
  const fn = (name: string, region = 'us-east-1', account = ACCOUNT): string =>
    `arn:aws:lambda:${region}:${account}:function:${name}`;
  const ownArns = ownArnsOf({
    physicalId: '74c4cdb7',
    attributes: {
      EventSourceMappingArn: `arn:aws:lambda:us-east-1:${ACCOUNT}:event-source-mapping:74c4cdb7`,
    },
  });
  const drift = (sent: string, read: string) =>
    [true, false].flatMap((unionWalkObjects) =>
      calculateResourceDrift({ FunctionName: sent }, { FunctionName: read }, {
        resourceType: type,
        unionWalkObjects,
        ownArns,
      })
    );

  it.each([
    ['f:live', fn('f:live')],
    ['f', fn('f')],
    [fn('f:live'), fn('f:live')],
  ])('declared %s, read as its ARN: no drift', (sent, read) => {
    expect(drift(sent, read)).toEqual([]);
  });

  it.each([
    ['another alias', 'f:live', fn('f:other')],
    ['the unqualified function', 'f:live', fn('f')],
    ['an alias for the function', 'f', fn('f:live')],
    ['another function', 'f:live', fn('g:live')],
    ['another account', 'f:live', fn('f:live', 'us-east-1', '111111111111')],
    ['another Region', 'f:live', fn('f:live', 'us-west-2')],
  ])('reports %s', (_name, sent, read) => {
    expect(drift(sent, read)).not.toEqual([]);
  });
});

describe('the declared targets of a target group', () => {
  const type = 'AWS::ElasticLoadBalancingV2::TargetGroup';
  type Target = Record<string, unknown>;
  const drift = (sent: Target[], read: Target[], port: unknown = 80) => {
    const provider = new ELBv2Provider();
    const [baseline, aws] = [
      { Port: port, Targets: sent },
      { Port: 80, Targets: read },
    ].map((bag) => provider.canonicalizeDriftProperties(type, bag));
    return calculateResourceDrift(baseline!, aws!, { resourceType: type }).filter((change) =>
      change.path.startsWith('Targets')
    );
  };

  it.each<[string, Target[], Target[], unknown?]>([
    ['the port of the group', [{ Id: 'i-1', Port: 80 }], [{ Id: 'i-1' }]],
    ['the port of the group as text', [{ Id: 'i-1', Port: '80' }], [{ Id: 'i-1' }], '80'],
    ['a zone of all', [{ Id: '10.1.0.1', AvailabilityZone: 'all' }], [{ Id: '10.1.0.1' }]],
    [
      'targets in another order',
      [{ Id: '10.0.0.30' }, { Id: '10.0.0.10', Port: 80 }, { Id: '10.0.0.10', Port: 82 }],
      [{ Id: '10.0.0.10', Port: 82 }, { Id: '10.0.0.10' }, { Id: '10.0.0.30' }],
    ],
  ])('%s is no drift', (_name, sent, read, port) => {
    expect(drift(sent, read, port)).toEqual([]);
  });

  it.each<[string, Target[], Target[]]>([
    ['another port', [{ Id: 'i-1', Port: 80 }], [{ Id: 'i-1', Port: 81 }]],
    ['a port moved to the group port', [{ Id: 'i-1', Port: 81 }], [{ Id: 'i-1' }]],
    ['a target deregistered', [{ Id: 'i-1' }, { Id: 'i-2' }], [{ Id: 'i-2' }]],
    ['a target registered outside cdkd', [{ Id: 'i-1' }], [{ Id: 'i-0' }, { Id: 'i-1' }]],
    [
      'another zone',
      [{ Id: '10.1.0.1', AvailabilityZone: 'us-east-1a' }],
      [{ Id: '10.1.0.1', AvailabilityZone: 'us-east-1b' }],
    ],
    ['one of two ports gone', [{ Id: 'i-1' }, { Id: 'i-1', Port: 81 }], [{ Id: 'i-1' }]],
  ])('reports %s', (_name, sent, read) => {
    expect(drift(sent, read)).not.toEqual([]);
  });

  it('leaves a list it cannot read, and other types, alone', () => {
    const provider = new ELBv2Provider();
    const odd = { Port: 80, Targets: [{ Id: { Ref: 'X' }, Port: 80 }] };
    expect(provider.canonicalizeDriftProperties(type, odd)).toBe(odd);
    const listener = { Port: 80, Targets: [{ Id: 'i', Port: 80 }] };
    expect(
      provider.canonicalizeDriftProperties('AWS::ElasticLoadBalancingV2::Listener', listener)
    ).toBe(listener);
  });
});
