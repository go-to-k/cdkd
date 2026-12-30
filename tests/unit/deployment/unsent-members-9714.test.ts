/** Shapes the class test does not generate: deeper members, composite names, plain lists, secrets. */
import { describe, expect, it, vi } from 'vite-plus/test';
import { installExpectedBaseline } from '../../../src/deployment/deploy-engine/observed-capture-expected.js';
import { withNewerUnsentMembers, withUnsentAsDeclared } from '../../../src/deployment/unsent-members.js';
import { withRefreshedObservedBaseline } from '../../../src/deployment/rollback-executor/replay-observed-refresh.js';
import { baselineAfterRevert } from '../../../src/deployment/rollback-executor/replay-revert-unapplied.js';
import type { ResourceState } from '../../../src/types/state.js';

type Bag = Record<string, unknown>;
const logger = { debug: vi.fn(), warn: vi.fn() };
const provider = {} as never;

async function baselineOf(
  type: string,
  key: string,
  v: { from: unknown; to: unknown; earlier?: unknown; live: unknown; unfinished?: unknown; isAddedByUnfinished?: true; leftOut?: string[]; mayRepeat?: string[]; extra?: Partial<ResourceState> }
): Promise<unknown> {
  const record = (declared: unknown, baseline?: unknown): ResourceState => ({
    physicalId: 'p', resourceType: type, provisionedBy: 'sdk', properties: declared === undefined ? {} : { [key]: declared },
    attributes: {}, dependencies: [], ...(baseline !== undefined && { observedProperties: { [key]: baseline } }),
  });
  const target = record(v.to);
  const isAfter = v.unfinished !== undefined || v.isAddedByUnfinished === true;
  const prior = { ...record(v.from, isAfter ? undefined : v.earlier), ...v.extra };
  await installExpectedBaseline(
    { logger, providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) } as never },
    'R', target, { [key]: structuredClone(v.live) }, { R: target }, prior, undefined, [],
    isAfter ? { record: record(v.unfinished, v.earlier), later: [prior.properties!], mayRepeat: v.mayRepeat ?? [] } : undefined,
    undefined, v.leftOut
  );
  return target.observedProperties![key];
}

const index = (IndexName: string, ReadCapacityUnits: number, more: Bag = {}): Bag => ({
  IndexName, ProvisionedThroughput: { ReadCapacityUnits, WriteCapacityUnits: 1 }, ...more,
});
const setting = (ResourcePath: string, HttpMethod: string, ThrottlingRateLimit: number): Bag => ({
  ResourcePath, HttpMethod, ThrottlingRateLimit,
});

describe('members of a changed property', () => {
  it('a member of an object in an entry of a list', async () => {
    expect(
      await baselineOf('AWS::DynamoDB::Table', 'GlobalSecondaryIndexes', {
        from: [index('a', 1), index('b', 1)],
        to: [index('a', 1), index('b', 2)],
        earlier: [index('b', 1), index('a', 1)],
        live: [index('b', 2), index('a', 3)],
      })
    ).toEqual([index('b', 2), index('a', 1)]);
  });

  it('beside a copy of a top-level value the same deploy changes', async () => {
    const template = (SmsMessage: string, DefaultEmailOption: string, EmailMessage: string): Bag => ({ SmsMessage, DefaultEmailOption, EmailMessage });
    const { EmailMessage: _one, ...from } = template('sms 1', 'CONFIRM_WITH_CODE', '');
    const { EmailMessage: _two, ...to } = template('sms 1', 'CONFIRM_WITH_LINK', '');
    const of = (live: Bag) =>
      baselineOf('AWS::Cognito::UserPool', 'VerificationMessageTemplate', {
        from, to, earlier: template('sms 1', 'CONFIRM_WITH_CODE', 'old'), live,
      });
    const written = template('sms 1', 'CONFIRM_WITH_LINK', 'new');
    expect(await of(written)).toEqual(written);
    expect(await of({ ...written, SmsMessage: 'by hand' })).toEqual(written);
  });
  it('entries only two members together tell apart', async () => {
    const from = [setting('/x', 'GET', 1), setting('/x', 'POST', 1), setting('/y', 'GET', 1)];
    expect(
      await baselineOf('AWS::ApiGateway::Stage', 'MethodSettings', {
        from,
        to: [from[0], from[1], setting('/y', 'GET', 2)],
        earlier: from,
        live: [setting('/x', 'GET', 1), setting('/x', 'POST', 7), setting('/y', 'GET', 2)],
      })
    ).toEqual([from[0], from[1], setting('/y', 'GET', 2)]);
  });

  it('a list of texts: an added and a removed item', async () => {
    const at = { from: ['a', 'b'], to: ['a', 'b', 'c'], earlier: ['a', 'b'] };
    const of = (live: string[]) => baselineOf('AWS::EC2::VPCEndpoint', 'SubnetIds', { ...at, live });
    expect(await of(['a', 'b', 'c', 'hand'])).toEqual(['a', 'b', 'c']);
    expect(await of(['a', 'c'])).toEqual(['a', 'b', 'c']);
  });

  it('a security group rule edited by hand', async () => {
    const rule = (port: number, CidrIp = '10.0.0.0/8', Description = 'd'): Bag => ({
      IpProtocol: 'tcp', FromPort: port, ToPort: port, CidrIp, Description,
    });
    const of = (live: Bag, was = rule(1)) =>
      baselineOf('AWS::EC2::SecurityGroup', 'SecurityGroupIngress', {
        from: [rule(1), rule(2)], to: [rule(1), rule(3)], earlier: [was, rule(2)], live: [live, rule(3)],
      });
    expect(await of(rule(1, '0.0.0.0/0'))).toEqual([rule(1), rule(3)]);
    expect(await of(rule(1, '10.0.0.0/8', 'hand'))).toEqual([rule(1), rule(3)]);
    // The one accepted is gone too, so drift reports the open one.
    expect(await of(rule(1, '0.0.0.0/0'), rule(1, '192.168.0.0/16'))).toEqual([rule(3)]);
    // EC2 spells the rule its own way.
    expect(await of(rule(1, '10.0.0.1/8'), rule(1, '10.0.0.1/8'))).toEqual([rule(1, '10.0.0.1/8'), rule(3)]);
  });

  it('a security group rule revoked by hand', async () => {
    const rule = (port: number): Bag => ({ IpProtocol: 'tcp', FromPort: port, ToPort: port, CidrIp: '10.0.0.0/8' });
    expect(
      await baselineOf('AWS::EC2::SecurityGroup', 'SecurityGroupIngress', {
        from: [rule(1), rule(2)], to: [rule(1), rule(2), rule(3)], earlier: [rule(1), rule(2)], live: [rule(1), rule(3)],
      })
    ).toEqual([rule(1), rule(2), rule(3)]);
  });

  it('the document of an inline policy edited by hand', async () => {
    const policy = (PolicyName: string, Action: string): Bag => ({
      PolicyName, PolicyDocument: { Version: '2012-10-17', Statement: [{ Effect: 'Allow', Action, Resource: '*' }] },
    });
    expect(
      await baselineOf('AWS::IAM::Role', 'Policies', {
        from: [policy('a', 's3:Get*'), policy('b', 's3:Get*')],
        to: [policy('a', 's3:List*'), policy('b', 's3:Get*')],
        earlier: [policy('a', 's3:Get*'), policy('b', 's3:Get*')],
        live: [policy('a', 's3:List*'), policy('b', '*')],
      })
    ).toEqual([policy('a', 's3:List*'), policy('b', 's3:Get*')]);
  });

  it('the comparison with the template is in its order', async () => {
    const key = 'MetricsConfigurations';
    const settled = await withUnsentAsDeclared(
      { [key]: [metric('a', '2'), metric('z', 'hand')] },
      {
        resourceType: 'AWS::S3::Bucket', key,
        before: [{ [key]: [metric('z', '1'), metric('a', '1')] }],
        after: { [key]: [metric('z', '1'), metric('a', '2')] },
      }
    );
    expect(settled).toEqual({ [key]: [metric('z', '1'), metric('a', '2')] });
    const of = async (from: Bag[], read: Bag[]) =>
      (await withUnsentAsDeclared(
        { [key]: read },
        { resourceType: 'AWS::S3::Bucket', key, before: [{ [key]: from }], after: { [key]: [metric('z', '1'), metric('a', '2')] } }
      ))[key];
    const shown = [metric('a', '2'), metric('z', '1')];
    expect(await of([metric('z', '1'), metric('a', '1')], shown)).toEqual([metric('z', '1'), metric('a', '2')]);
    // The write sent the order.
    expect(await of([metric('a', '1'), metric('z', '1')], shown)).toEqual(shown);
  });

  it('the comparison with the template keeps AWS\'s place of an entry just added', async () => {
    const Layers = ['A', 'B', 'X'];
    const settled = await withUnsentAsDeclared(
      { Layers },
      { resourceType: 'AWS::Lambda::Function', key: 'Layers', before: [{ Layers: ['A', 'B'] }], after: { Layers: ['X', 'A', 'B'] } }
    );
    expect(settled).toEqual({ Layers });
  });

  it('a statement added by hand to an inline policy no write sent', async () => {
    const statement = (Action: string): Bag => ({ Effect: 'Allow', Action, Resource: '*' });
    const policy = (PolicyName: string, ...actions: string[]): Bag => ({
      PolicyName, PolicyDocument: { Version: '2012-10-17', Statement: actions.map(statement) },
    });
    expect(
      await baselineOf('AWS::IAM::Role', 'Policies', {
        from: [policy('a', 's3:Get*'), policy('b', 's3:Get*')],
        to: [policy('a', 's3:List*'), policy('b', 's3:Get*')],
        earlier: [policy('a', 's3:Get*'), policy('b', 's3:Get*')],
        live: [policy('a', 's3:List*'), policy('b', 's3:Get*', '*')],
      })
    ).toEqual([policy('a', 's3:List*'), policy('b', 's3:Get*')]);
  });

  it('an item just sent that AWS spells its own way is no addition', async () => {
    const live = ['a', 'arn:aws:x:::c'];
    expect(
      await baselineOf('AWS::EC2::VPCEndpoint', 'SubnetIds', { from: ['a'], to: ['a', 'c'], earlier: ['a'], live })
    ).toEqual(live);
    expect(
      await baselineOf('AWS::EC2::VPCEndpoint', 'SubnetIds', {
        from: ['a'], to: ['a', 'c'], earlier: ['a'], live: ['a', 'c', 'hand'],
      })
    ).toEqual(['a', 'c']);
  });

  it('a member the template does not have, of an object, can be moved by AWS', async () => {
    const live = { ThrottlingBurstLimit: 2, ThrottlingRateLimit: 5, LoggingLevel: 'INFO' };
    const of = (now: Bag) =>
      baselineOf('AWS::ApiGatewayV2::Stage', 'DefaultRouteSettings', {
        from: { ThrottlingBurstLimit: 1, ThrottlingRateLimit: 5 },
        to: { ThrottlingBurstLimit: 2, ThrottlingRateLimit: 5 },
        earlier: { ThrottlingBurstLimit: 1, ThrottlingRateLimit: 5, LoggingLevel: 'OFF' },
        live: now,
      });
    expect(await of(live)).toEqual(live);
    expect(await of({ ...live, ThrottlingRateLimit: 9 })).toEqual(live);
  });

  it('a member the template removed stays as AWS holds it', async () => {
    const at = { from: { a: '1', gone: 'g' }, to: { a: '2' }, earlier: { a: '1', gone: 'g' } };
    const of = (live: Bag) => baselineOf('AWS::ApiGateway::Stage', 'Variables', { ...at, live });
    expect(await of({ a: '2', gone: 'g' })).toEqual({ a: '2', gone: 'g' });
    expect(await of({ a: '2', gone: 'g', x: 'hand' })).toEqual({ a: '2', gone: 'g' });
  });

  it('a member an unfinished deploy sent is compared with the template', async () => {
    const at = { from: { a: '1', b: 'red' }, to: { a: '2', b: 'red' }, earlier: { a: '1', b: 'old' } };
    const of = (b: string) =>
      baselineOf('AWS::ApiGateway::Stage', 'Variables', { ...at, unfinished: { a: '1', b: 'old' }, live: { a: '2', b } });
    expect(await of('hand')).toEqual({ a: '2', b: 'red' });
    expect(await of('red')).toEqual({ a: '2', b: 'red' });
  });

  it('a property an unfinished deploy added', async () => {
    const baseline = await baselineOf('AWS::ApiGateway::Stage', 'Variables', {
      from: { color: 'blue', size: 's' }, to: { color: 'blue', size: 'm' }, unfinished: undefined,
      isAddedByUnfinished: true, live: { color: 'red', size: 'm' },
    });
    expect(baseline).toEqual({ color: 'blue', size: 'm' });
  });

  it('a value that only starts like the declared one', async () => {
    expect(
      await baselineOf('AWS::ApiGateway::Stage', 'Variables', {
        from: { a: '1', b: 'blue' }, to: { a: '2', b: 'blue' }, unfinished: { a: '1', b: 'green' },
        earlier: { a: '1', b: 'green' }, live: { a: '2', b: 'blue2' },
      })
    ).toEqual({ a: '2', b: 'blue' });
  });

  it('of an unsettled key, the earlier baseline says nothing', async () => {
    const at = {
      from: { a: '1', b: 'red' }, to: { a: '2', b: 'red' }, earlier: { a: '1', b: 'accepted' }, live: { a: '2', b: 'hand' },
    };
    const of = (extra?: Partial<ResourceState>) =>
      baselineOf('AWS::ApiGateway::Stage', 'Variables', { ...at, ...(extra && { extra }) });
    expect(await of()).toEqual({ a: '2', b: 'accepted' });
    expect(await of({ unsettledProperties: ['Variables'] })).toEqual({ a: '2', b: 'red' });
  });
});

const metric = (Id: string, Prefix: string): Bag => ({ Id, Prefix });
describe('what AWS answers its own way', () => {
  it('a map AWS gives other keys', async () => {
    const entry = (IdentityProvider: string, AmbiguousRoleResolution: string): Bag => ({
      IdentityProvider, Type: 'Token', AmbiguousRoleResolution,
    });
    const [g, f] = ['accounts.google.com', 'graph.facebook.com'];
    const at = {
      from: { g: entry(g, 'Deny'), f: entry(f, 'Deny') },
      to: { g: entry(g, 'Deny'), f: entry(f, 'AuthenticatedRole') },
      earlier: { [g]: entry(g, 'Deny'), [f]: entry(f, 'Deny') },
    };
    const of = (live: Bag) => baselineOf('AWS::Cognito::IdentityPoolRoleAttachment', 'RoleMappings', { ...at, live });
    const quiet = { [g]: entry(g, 'Deny'), [f]: entry(f, 'AuthenticatedRole') };
    expect(await of(quiet)).toEqual(quiet);
    expect(await of({ ...quiet, [g]: entry(g, 'AuthenticatedRole') })).toEqual({
      g: entry(g, 'Deny'), f: entry(f, 'AuthenticatedRole'),
    });
  });

  it('members AWS derives from the value sent', async () => {
    const live = { MetadataURL: 'b', IDPSignout: 'true', SSORedirectBindingURI: 'sso-b', jwks_uri: 'new' };
    const details = { MetadataURL: 'a', IDPSignout: 'true' };
    const at = {
      from: details, to: { ...details, MetadataURL: 'b' }, earlier: { ...details, SSORedirectBindingURI: 'sso-a' },
    };
    const of = (now: Bag) => baselineOf('AWS::Cognito::UserPoolIdentityProvider', 'ProviderDetails', { ...at, live: now });
    expect(await of(live)).toEqual(live);
    expect(await of({ ...live, IDPSignout: 'false' })).toEqual(live);
  });

  it('a list in an order of its own', async () => {
    expect(
      await baselineOf('AWS::S3::Bucket', 'MetricsConfigurations', {
        from: [metric('z', '1'), metric('a', '1')], to: [metric('z', '1'), metric('a', '2')],
        earlier: [metric('a', '1'), metric('z', '1')], live: [metric('a', '2'), metric('z', 'hand')],
      })
    ).toEqual([metric('a', '2'), metric('z', '1')]);
  });

  it('a changed entry the read does not show yet, beside a change by hand', async () => {
    expect(
      await baselineOf('AWS::S3::Bucket', 'MetricsConfigurations', {
        from: [metric('x', '1'), metric('y', 'old/')], to: [metric('x', '1'), metric('y', 'new/')],
        earlier: [metric('x', '1'), metric('y', 'old/')], live: [metric('x', 'hand/')],
      })
    ).toEqual([metric('x', '1')]);
  });

  it('an entry AWS held under that name and does not show yet hides nothing', async () => {
    const [a, b, c] = ['a', 'b', 'c'].map((name) => metric(name, 'p')) as [Bag, Bag, Bag];
    expect(
      await baselineOf('AWS::S3::Bucket', 'MetricsConfigurations', {
        from: [a, b, c], to: [a, metric('b', 'q'), c], earlier: [a, b, c], live: [c, metric('d', 'hand')],
      })
    ).toEqual([a, c]);
  });

  it('a map entry whose free name ends like a tag list', async () => {
    const mapping = (AmbiguousRoleResolution: string): Bag => ({ Type: 'Token', AmbiguousRoleResolution });
    const at = (g: string, myTags: string): Bag => ({ g: mapping(g), myTags: mapping(myTags) });
    expect(
      await baselineOf('AWS::Cognito::IdentityPoolRoleAttachment', 'RoleMappings', {
        from: at('Deny', 'Deny'), to: at('AuthenticatedRole', 'Deny'), earlier: at('Deny', 'Deny'),
        live: at('AuthenticatedRole', 'AuthenticatedRole'),
      })
    ).toEqual(at('AuthenticatedRole', 'Deny'));
  });

  it('a value accepted before an unfinished deploy, when this deploy sends another property', async () => {
    const variables = (color: string, size: string): Bag => ({ color, size });
    expect(
      await baselineOf('AWS::ApiGateway::Stage', 'Variables', {
        unfinished: variables('blue', '1'), from: variables('blue', '2'), to: variables('blue', '2'),
        earlier: variables('green', '1'), live: variables('red', '2'),
      })
    ).toEqual(variables('green', '2'));
  });

  it('an entry an unfinished deploy changed is put back as the template has it', async () => {
    const now = [metric('a', 'q'), metric('b', 'p')];
    expect(
      await baselineOf('AWS::S3::Bucket', 'MetricsConfigurations', {
        unfinished: [metric('a', 'p'), metric('b', 'p')], from: now, to: now,
        earlier: [metric('a', 'p'), metric('b', 'p')], live: [metric('b', 'p')],
      })
    ).toEqual(now);
  });

  it('a security group rule just sent that EC2 spells its own way, or accepted before', async () => {
    const rule = (port: number, Description = 'd', CidrIp = '10.0.0.0/8'): Bag => ({
      IpProtocol: 'tcp', FromPort: port, ToPort: port, CidrIp, Description,
    });
    const key = 'SecurityGroupIngress';
    const live = [rule(1), rule(2, 'd', 'another spelling')];
    expect(
      await baselineOf('AWS::EC2::SecurityGroup', key, { from: [rule(1)], to: [rule(1), rule(2)], earlier: [rule(1)], live })
    ).toEqual(live);
    expect(
      await baselineOf('AWS::EC2::SecurityGroup', key, {
        from: [rule(1), rule(2)], to: [rule(1), rule(3)], earlier: [rule(1), rule(2), rule(4)],
        live: [rule(1), rule(3), rule(4, 'hand')],
      })
    ).toEqual([rule(1), rule(3), rule(4)]);
    const { baseline } = await baselineAfterRevert({
      logicalId: 'R', earlier: { [key]: [rule(3)] }, proof: { [key]: [rule(1), rule(3)] },
      reverted: [{ [key]: [rule(1), rule(2)] }], converged: new Set(),
      record: {
        physicalId: 'p', resourceType: 'AWS::EC2::SecurityGroup', provisionedBy: 'sdk',
        properties: { [key]: [rule(1), rule(3)] }, attributes: {}, dependencies: [],
        observedProperties: { [key]: [rule(3)] },
      },
      read: { [key]: [rule(3)] }, provider, logger,
    });
    expect(baseline).toEqual({ [key]: [rule(3)] });
  });

  it('an entry put back stands where the earlier baseline had it', async () => {
    const of = (declared: string[], earlier: string[]) => {
      const as = (names: string[], a: string): Bag[] => names.map((name) => metric(name, name === 'a' ? a : 'p'));
      return baselineOf('AWS::S3::Bucket', 'MetricsConfigurations', {
        from: as(declared, '1'), to: as(declared, '2'), earlier: as(earlier, '1'),
        live: as(earlier.filter((name) => name !== declared.at(-2)), '2'),
      });
    };
    expect(((await of(['z', 'a'], ['a', 'z'])) as Bag[]).map((one) => one['Id'])).toEqual(['a', 'z']);
    const added = await baselineOf('AWS::S3::Bucket', 'MetricsConfigurations', {
      from: [metric('a', 'p'), metric('b', 'p')], to: ['a', 'aa', 'b'].map((name) => metric(name, 'p')),
      earlier: [metric('a', 'p'), metric('b', 'p')], live: [metric('a', 'p'), metric('aa', 'p')],
    });
    expect((added as Bag[]).map((one) => one['Id'])).toEqual(['a', 'aa', 'b']);
    expect(((await of(['z', 'm', 'a'], ['a', 'm', 'z'])) as Bag[]).map((one) => one['Id'])).toEqual(['a', 'm', 'z']);
  });

  it('an entry the earlier baseline lacks, which may be unread there, is never dropped', async () => {
    expect(
      await baselineOf('AWS::S3::Bucket', 'MetricsConfigurations', {
        from: [metric('x', '1'), metric('y', '1')], to: [metric('x', '1'), metric('y', '2')],
        earlier: [metric('y', '1')], live: [metric('x', 'hand/'), metric('y', '2')],
      })
    ).toEqual([metric('x', '1'), metric('y', '2')]);
  });

  it('a variable whose name ends like a tag list', async () => {
    expect(
      await baselineOf('AWS::ApiGateway::Stage', 'Variables', {
        from: { size: 's' }, to: { size: 'm' }, earlier: { size: 's' }, live: { size: 'm', myTags: 'x' },
      })
    ).toEqual({ size: 'm' });
  });

  it('a changed entry under another name', async () => {
    const key = (KmsKeyId: string, Region: string): Bag => ({ KmsKeyId, Region });
    const live = [key('alias/a', 'x'), key('arn:b', 'y')];
    expect(
      await baselineOf('AWS::Test::Thing', 'Keys', {
        from: [key('alias/a', 'x'), key('alias/b', 'x')], to: [key('alias/a', 'x'), key('alias/b', 'y')],
        earlier: [key('alias/a', 'x'), key('arn:b', 'x')], live,
      })
    ).toEqual(live);
  });
});

it('a rollback never drops an entry the newer baseline lacks: it may be unread there', async () => {
  const merged = await withNewerUnsentMembers(
    { MetricsConfigurations: [metric('a', '1'), metric('b', '1')] },
    () => ({ MetricsConfigurations: [metric('b', '2')] }),
    {
      resourceType: 'AWS::S3::Bucket',
      before: [{ MetricsConfigurations: [metric('a', '1'), metric('b', '2')] }],
      after: { MetricsConfigurations: [metric('a', '1'), metric('b', '1')] },
    },
    () => false
  );
  expect(merged).toEqual({ MetricsConfigurations: [metric('a', '1'), metric('b', '1')] });
});

describe('beside a secret', () => {
  const secret = '{{resolve:secretsmanager:s:SecretString:p}}';
  it('no earlier text returns to the baseline: it can be the secret of before a rotation', async () => {
    const baseline = await baselineOf('AWS::ApiGateway::Stage', 'Variables', {
      from: { a: '1', b: 'red', s: secret },
      to: { a: '2', b: 'red', s: 'new-secret' },
      earlier: { a: '1', b: 'old-secret', s: secret, x: 'old-secret' },
      live: { a: '2', b: 'hand', s: 'new-secret', x: 'hand' },
    });
    expect(baseline).toEqual({ a: '2', b: 'red', s: 'new-secret', x: 'hand' });
  });

  it('a key the update left out is decided as a whole', async () => {
    const arn = (name: string): string => `arn:aws:elasticloadbalancing:us-east-1:1:targetgroup/${name}/1`;
    const actions = (ClientSecret: string, group: string, Issuer = 'https://idp.example.com'): Bag[] => [
      { Type: 'authenticate-oidc', Order: 1, AuthenticateOidcConfig: { Issuer, ClientSecret } },
      { Type: 'forward', Order: 2, TargetGroupArn: arn(group) },
    ];
    const stored = actions(secret, 'app');
    const baseline = await baselineOf('AWS::ElasticLoadBalancingV2::ListenerRule', 'Actions', {
      from: stored, to: actions('resolved', 'app'), earlier: stored, leftOut: ['Actions'],
      live: actions('resolved', 'hand', 'https://idp.example.com.attacker.test'),
    });
    expect(baseline).toMatchObject([
      { AuthenticateOidcConfig: { Issuer: 'https://idp.example.com' } }, { TargetGroupArn: arn('app') },
    ]);
    // An unfinished deploy changed another member.
    const at = (ClientSecret: string, SessionTimeout: number, Scope = 'openid'): Bag[] => [
      { Type: 'authenticate-oidc', Order: 1, AuthenticateOidcConfig: { ClientSecret, SessionTimeout, Scope } },
    ];
    const after = await baselineOf('AWS::ElasticLoadBalancingV2::ListenerRule', 'Actions', {
      unfinished: at(secret, 1), from: at(secret, 2), to: at('resolved', 2), earlier: at(secret, 1), leftOut: ['Actions'],
      live: at('resolved', 2, 'openid profile email'),
    });
    expect(after).toMatchObject([{ AuthenticateOidcConfig: { Scope: 'openid' } }]);
  });

  it.each([
    ['arn:aws:sns:us-east-1:1:a', 'arn:aws:sns:us-east-1:1:b', false],
    ['https://idp.example.com', 'https://idp.example.com.other.test', false],
    ['blue', 'blue2', false],
    ['', 'hand', false],
    ['queue', 'https://sqs.us-east-1.amazonaws.com/1/queue', true],
    ['bucket', 'bucket.s3.amazonaws.com', true],
    ['alias/a', 'arn:aws:kms:us-east-1:1:key/1', true],
    ['example.com', 'example.com.', true],
    ['15', '15.5', true],
  ])('%s, held as %s, is taken for the same: %s', async (declared, live, isSame) => {
    const thing = (a: string, b: string): Bag => ({ a, b, s: secret });
    const baseline = await baselineOf('AWS::Test::Thing', 'Config', {
      from: thing('1', declared), to: thing('2', declared), earlier: thing('1', declared), live: thing('2', live),
    });
    expect((baseline as Bag)['b']).toBe(isSame ? live : declared);
  });

  it('no text of a secret or a mask is put back', async () => {
    const of = (from: Bag, to: Bag, earlier: Bag, live: Bag) =>
      baselineOf('AWS::ApiGateway::Stage', 'Variables', { from, to, earlier, live });
    // An undeclared member whose earlier value is hidden stays as read.
    expect(await of({ a: '1' }, { a: '2' }, { a: '1', x: secret }, { a: '2', x: 'now' })).toEqual({ a: '2', x: 'now' });
    // The declared secret itself is left to redaction.
    expect(
      await of({ a: '1', s: secret }, { a: '2', s: secret }, { a: '1', s: secret }, { a: '2', s: 'now' })
    ).toEqual({ a: '2', s: 'now' });
  });

  it('an added member is still reported', async () => {
    const baseline = await baselineOf('AWS::ApiGateway::Stage', 'Variables', {
      from: { a: '1', s: secret }, to: { a: '2', s: 'p' }, earlier: { a: '1', s: secret },
      live: { a: '2', s: 'p', x: 'hand' },
    });
    expect(baseline).toEqual({ a: '2', s: 'p' });
  });
});

describe('what the earlier baseline cannot say', () => {
  const at = { from: { a: '1', b: 'red' }, to: { a: '2', b: 'red' }, earlier: { a: '1', b: 'accepted' }, live: { a: '2', b: 'hand' } };
  const of = (more: Bag = {}) => baselineOf('AWS::ApiGateway::Stage', 'Variables', { ...at, ...more });

  it('one of the other route, or of a key an unfinished deploy may send again', async () => {
    expect(await of()).toEqual({ a: '2', b: 'accepted' });
    expect(await of({ extra: { provisionedBy: 'cc-api' } })).toEqual({ a: '2', b: 'red' });
    expect(await of({ unfinished: at.from })).toEqual({ a: '2', b: 'accepted' });
    expect(await of({ unfinished: at.from, mayRepeat: ['Variables'] })).toEqual({ a: '2', b: 'red' });
  });

  it('one of a key AWS may still be changing after a revert', async () => {
    const earlier = { Variables: at.earlier };
    const revert = async (converged: string[]): Promise<unknown> => {
      const { baseline } = await baselineAfterRevert({
        logicalId: 'R', earlier, proof: earlier, reverted: [{ Variables: at.from }], converged: new Set(converged),
        record: {
          physicalId: 'p', resourceType: 'AWS::ApiGateway::Stage', provisionedBy: 'sdk',
          properties: { Variables: at.to }, attributes: {}, dependencies: [], observedProperties: earlier,
        },
        read: { Variables: at.live }, provider, logger,
      });
      return baseline['Variables'];
    };
    expect(await revert([])).toEqual({ a: '2', b: 'accepted' });
    expect(await revert(['Variables'])).toEqual({ a: '2', b: 'red' });
  });
});

it('a rollback keeps a member accepted after the failed deploy', async () => {
  const record = (declared: Bag, observed: Bag): ResourceState => ({
    physicalId: 'p', resourceType: 'AWS::ApiGateway::Stage', provisionedBy: 'sdk', properties: { Variables: declared },
    attributes: {}, dependencies: [], observedProperties: { Variables: observed },
  });
  const restored = record({ a: '1', b: 'red' }, { a: '1', b: 'red' });
  const failed = record({ a: '2', b: 'red' }, { a: '2', b: 'accepted' });
  const next = await withRefreshedObservedBaseline(restored, {
    provider: { readCurrentState: async () => ({ Variables: { a: '1', b: 'accepted' } }) } as never,
    op: { logicalId: 'R', resourceType: failed.resourceType, properties: failed.properties },
    desiredProps: restored.properties, restored, stateResources: { R: failed }, secrets: new Map(),
    noEcho: { substituted: [] }, mask: (text: string) => text, logger: { ...logger, info: vi.fn(), error: vi.fn() },
    inScope: (fn: () => unknown) => fn(), capture: true, publicTokens: new Set(),
  } as never);
  expect(next.observedProperties).toEqual({ Variables: { a: '1', b: 'accepted' } });
});
