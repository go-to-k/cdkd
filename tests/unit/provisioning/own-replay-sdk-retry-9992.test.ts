import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

/** A call as the real SDK client put it on the wire. */
interface Wire {
  client: string;
  /** The query protocol's `Action`, the JSON target's operation, or `<method> <path>`. */
  action: string;
  params: Record<string, unknown>;
}
interface Answer {
  status?: number;
  body?: string;
  headers?: Record<string, string>;
}

const h = vi.hoisted(() => {
  const state = {
    service: (() => ({})) as (wire: Wire) => Answer,
    calls: [] as string[],
  };
  const requestHandler = (client: string) => ({
    metadata: { handlerProtocol: 'http/1.1' },
    destroy: () => undefined,
    updateHttpClientConfig: () => undefined,
    httpHandlerConfigs: () => ({}),
    handle: async (request: {
      method: string;
      path: string;
      headers: Record<string, string>;
      body?: unknown;
    }) => {
      const text =
        typeof request.body === 'string'
          ? request.body
          : request.body instanceof Uint8Array
            ? new TextDecoder().decode(request.body)
            : '';
      const target = request.headers['x-amz-target'];
      const json = text.startsWith('{') ? (JSON.parse(text) as Record<string, unknown>) : undefined;
      const params = json ?? { ...Object.fromEntries(new URLSearchParams(text)), text };
      const action =
        target?.split('.').at(-1) ??
        ((params as Record<string, unknown>)['Action'] as string | undefined) ??
        `${request.method} ${request.path}`;
      state.calls.push(action);
      const { status = 200, body = '', headers = {} } = state.service({ client, action, params });
      return { response: { statusCode: status, headers, body: new TextEncoder().encode(body) } };
    },
  });
  /** The real client, with only the network replaced. */
  const offline = <T extends new (config: object) => object>(client: string, Real: T): T =>
    class extends (Real as new (config: object) => object) {
      constructor(config: object = {}) {
        super({
          region: 'us-east-1',
          ...config,
          credentials: { accessKeyId: 'a', secretAccessKey: 'b' },
          requestHandler: requestHandler(client),
        });
      }
    } as unknown as T;
  return { state, offline };
});

vi.mock('@aws-sdk/client-appconfig', async (original) => {
  const real = await original<typeof import('@aws-sdk/client-appconfig')>();
  return { ...real, AppConfigClient: h.offline('appconfig', real.AppConfigClient) };
});
vi.mock('@aws-sdk/client-rds', async (original) => {
  const real = await original<typeof import('@aws-sdk/client-rds')>();
  return { ...real, RDSClient: h.offline('rds', real.RDSClient) };
});
vi.mock('@aws-sdk/client-ec2', async (original) => {
  const real = await original<typeof import('@aws-sdk/client-ec2')>();
  return { ...real, EC2Client: h.offline('ec2', real.EC2Client) };
});
vi.mock('@aws-sdk/client-iam', async (original) => {
  const real = await original<typeof import('@aws-sdk/client-iam')>();
  return { ...real, IAMClient: h.offline('iam', real.IAMClient) };
});
vi.mock('@aws-sdk/client-neptune', async (original) => {
  const real = await original<typeof import('@aws-sdk/client-neptune')>();
  return { ...real, NeptuneClient: h.offline('neptune', real.NeptuneClient) };
});
vi.mock('@aws-sdk/client-ssm', async (original) => {
  const real = await original<typeof import('@aws-sdk/client-ssm')>();
  return { ...real, SSMClient: h.offline('ssm', real.SSMClient) };
});
vi.mock('@aws-sdk/client-route-53', async (original) => {
  const real = await original<typeof import('@aws-sdk/client-route-53')>();
  return { ...real, Route53Client: h.offline('route53', real.Route53Client) };
});
vi.mock('@aws-sdk/client-sts', async (original) => {
  const real = await original<typeof import('@aws-sdk/client-sts')>();
  return { ...real, STSClient: h.offline('sts', real.STSClient) };
});
vi.mock('@aws-sdk/client-codedeploy', async (original) => {
  const real = await original<typeof import('@aws-sdk/client-codedeploy')>();
  return { ...real, CodeDeployClient: h.offline('codedeploy', real.CodeDeployClient) };
});
vi.mock('@aws-sdk/client-lambda', async (original) => {
  const real = await original<typeof import('@aws-sdk/client-lambda')>();
  return { ...real, LambdaClient: h.offline('lambda', real.LambdaClient) };
});

import { withRetry } from '../../../src/deployment/retry.js';
import { withStackRecords } from '../../../src/deployment/stack-records-scope.js';
import {
  buildCodeDeployAliasClients,
  shiftAliasThroughCodeDeploy,
} from '../../../src/provisioning/cloud-control/codedeploy-alias-update.js';
import { resetEnvironmentReplayForTests } from '../../../src/provisioning/providers/appconfig-environment-own-replay.js';
import { AppConfigEnvironmentProvider } from '../../../src/provisioning/providers/appconfig-environment-provider.js';
import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';
import { IAMInstanceProfileProvider } from '../../../src/provisioning/providers/iam-instance-profile-provider.js';
import { IAMUserGroupProvider } from '../../../src/provisioning/providers/iam-user-group-provider.js';
import { NeptuneProvider } from '../../../src/provisioning/providers/neptune-provider.js';
import { RDSDBProxyTargetGroupProvider } from '../../../src/provisioning/providers/rds-dbproxy-targetgroup-provider.js';
import { applyAssociatedRoles } from '../../../src/provisioning/providers/rds/associated-roles.js';
import { associateVpc } from '../../../src/provisioning/providers/route53/zone-config.js';
import { RDSProvider } from '../../../src/provisioning/providers/rds-provider.js';
import { Route53Provider } from '../../../src/provisioning/providers/route53-provider.js';
import { AwsClients, getAwsClients, setAwsClients } from '../../../src/utils/aws-clients.js';

const xml = (body: string): Answer => ({ body, headers: { 'content-type': 'text/xml' } });
const json = (value: object): Answer => ({
  body: JSON.stringify(value),
  headers: { 'content-type': 'application/json' },
});
const queryError = (code: string, message: string, status = 400): Answer => ({
  status,
  ...xml(
    `<ErrorResponse><Error><Type>Sender</Type><Code>${code}</Code><Message>${message}</Message></Error></ErrorResponse>`
  ),
});
const ec2Error = (code: string, message: string, status = 400): Answer => ({
  status,
  ...xml(
    `<Response><Errors><Error><Code>${code}</Code><Message>${message}</Message></Error></Errors></Response>`
  ),
});
const jsonError = (code: string, message: string, status = 400): Answer => ({
  status,
  body: JSON.stringify({ __type: code, message }),
  headers: { 'content-type': 'application/json', 'x-amzn-errortype': code },
});

/** `action` does its work, answers a 500, and refuses the repeat with `refusal`. */
const lostOnce = (
  action: string,
  refusal: Answer,
  others: (wire: Wire, landed: boolean) => Answer,
  lands = true
): void => {
  let sends = 0;
  let landed = false;
  h.state.service = (wire) => {
    if (wire.action !== action) return others(wire, landed);
    sends++;
    if (sends > 1) return refusal;
    landed = lands;
    return wire.client === 'ec2' ? ec2Error('InternalError', 'x', 500) : { status: 500 };
  };
};
const sent = (action: string): number => h.state.calls.filter((c) => c === action).length;

describe('a create step whose answer the SDK lost and sent again (go-to-k/cdkd#9992)', () => {
  let previous: AwsClients;
  beforeEach(() => {
    vi.stubEnv('AWS_REGION', 'us-east-1');
    vi.stubEnv('CDKD_NO_WAIT', '');
    previous = getAwsClients();
    setAwsClients(new AwsClients({ region: 'us-east-1' }));
    h.state.calls.length = 0;
    resetEnvironmentReplayForTests();
  });
  afterEach(() => {
    vi.useRealTimers();
    setAwsClients(previous);
    vi.unstubAllEnvs();
  });

  describe('AppConfig environment', () => {
    const TYPE = 'AWS::AppConfig::Environment';
    const view = {
      live: () => [
        ['App', { resourceType: 'AWS::AppConfig::Application', physicalId: 'app1', properties: {} }],
      ],
      writtenFreshThisRun: () => true,
    };
    it.each([
      ['a 500', (): never | Answer => ({ status: 500 })],
      [
        'a dropped connection',
        (): never => {
          throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
        },
      ],
    ])('takes what a send that ended in %s made', async (_, lose) => {
      let made = false;
      h.state.service = ({ action }) => {
        if (action === 'POST /applications/app1/environments') {
          if (made) {
            return jsonError(
              'BadRequestException',
              'Environment with name prod already exists with id env1 in application app1'
            );
          }
          made = true;
          return lose();
        }
        if (action === 'GET /applications/app1/environments') {
          return json({ Items: [{ ApplicationId: 'app1', Id: 'env1', Name: 'prod' }] });
        }
        if (action.startsWith('GET /tags/')) return json({ Tags: {} });
        if (action.endsWith('/deployments')) return json({ Items: [] });
        if (action === 'GetCallerIdentity') {
          return xml(
            '<GetCallerIdentityResponse><GetCallerIdentityResult><Account>123456789012</Account></GetCallerIdentityResult></GetCallerIdentityResponse>'
          );
        }
        throw new Error(`unexpected ${action}`);
      };
      const provider = new AppConfigEnvironmentProvider();

      const result = await withStackRecords(view as never, () =>
        withRetry(
          () => provider.create('Env', TYPE, { ApplicationId: 'app1', Name: 'prod' }),
          'Env',
          { sleep: async () => undefined }
        )
      );

      expect(result.physicalId).toBe('app1|env1');
      expect(sent('POST /applications/app1/environments')).toBe(2);
    });
  });

  describe('DB proxy targets', () => {
    const TYPE = 'AWS::RDS::DBProxyTargetGroup';
    const props = (id: string): Record<string, unknown> => ({
      DBProxyName: 'proxy',
      TargetGroupName: 'default',
      DBInstanceIdentifiers: [id],
    });
    const others = ({ action }: Wire): Answer =>
      action === 'DescribeDBProxyTargets'
        ? xml(
            '<R><DescribeDBProxyTargetsResult><Targets><member><RdsResourceId>new</RdsResourceId><Type>RDS_INSTANCE</Type><TargetHealth><State>AVAILABLE</State></TargetHealth></member></Targets></DescribeDBProxyTargetsResult></R>'
          )
        : xml('<R/>');
    const swap = (): Promise<unknown> =>
      new RDSDBProxyTargetGroupProvider().update('Tg', 'arn:tg', TYPE, props('new'), props('old'));

    it('finishes the swap when the register landed', async () => {
      lostOnce(
        'RegisterDBProxyTargets',
        queryError('DBProxyTargetAlreadyRegisteredFault', 'already registered'),
        others
      );
      await swap();
      expect(sent('DeregisterDBProxyTargets')).toBe(1);
      expect(sent('RegisterDBProxyTargets')).toBe(2);
    });

    it('finishes the swap when the first register did nothing', async () => {
      lostOnce('RegisterDBProxyTargets', xml('<R/>'), others);
      await swap();
      expect(sent('RegisterDBProxyTargets')).toBe(2);
    });

    it('fails on a target that was registered before', async () => {
      h.state.service = (wire) =>
        wire.action === 'RegisterDBProxyTargets'
          ? queryError('DBProxyTargetAlreadyRegisteredFault', 'already registered')
          : others(wire);
      await expect(swap()).rejects.toThrow(/register/);
    });
  });

  describe('internet gateway', () => {
    const attached = (landed: boolean) => (wire: Wire): Answer =>
      wire.action === 'DescribeInternetGateways'
        ? xml(
            `<R><internetGatewaySet><item><attachmentSet>${
              landed ? '<item><vpcId>vpc-1</vpcId><state>available</state></item>' : ''
            }</attachmentSet></item></internetGatewaySet></R>`
          )
        : xml('<R/>');
    const attach = (): Promise<void> =>
      new EC2Provider().attachVpcGateway('igw', 'igw-1', 'vpc-1', 'Att');

    it.each([
      ['landed', ec2Error('Resource.AlreadyAssociated', 'igw-1 is already attached'), true],
      ['did nothing', xml('<R/>'), false],
    ])('re-attaches it when the first attach %s', async (_, second, lands) => {
      lostOnce('AttachInternetGateway', second, (wire, landed) => attached(landed)(wire), lands);
      await attach();
      expect(sent('AttachInternetGateway')).toBe(2);
    });

    it('fails when another gateway holds the VPC', async () => {
      h.state.service = (wire) =>
        wire.action === 'AttachInternetGateway'
          ? ec2Error('InvalidParameterValue', 'vpc-1 already has an internet gateway attached')
          : attached(false)(wire);
      await expect(attach()).rejects.toThrow(/already has/);
    });
  });

  describe('inline security group rules', () => {
    it.each([
      ['ingress', 'AuthorizeSecurityGroupIngress', 'SecurityGroupIngress'],
      ['egress', 'AuthorizeSecurityGroupEgress', 'SecurityGroupEgress'],
    ])('keeps the group whose %s rules landed', async (_, action, property) => {
      lostOnce(
        action,
        ec2Error('InvalidPermission.Duplicate', 'the specified rule already exists'),
        (wire) =>
          wire.action === 'CreateSecurityGroup'
            ? xml('<R><groupId>sg-1</groupId></R>')
            : xml('<R/>')
      );
      const made = await new EC2Provider().create('Sg', 'AWS::EC2::SecurityGroup', {
        GroupDescription: 'd',
        GroupName: 'g',
        VpcId: 'vpc-1',
        [property]: [{ IpProtocol: 'tcp', FromPort: 1, ToPort: 2, CidrIp: '10.0.0.0/8' }],
      });
      expect(made.physicalId).toBe('sg-1');
      expect(sent(action)).toBe(2);
      expect(sent('DeleteSecurityGroup')).toBe(0);
    });
  });

  describe('IAM', () => {
    const exists = queryError('EntityAlreadyExists', 'Login Profile already exists', 409);

    it('keeps the user whose login profile landed', async () => {
      lostOnce('CreateLoginProfile', exists, ({ action }) =>
        action === 'CreateUser'
          ? xml(
              '<R><CreateUserResult><User><UserName>u</UserName><UserId>AID</UserId></User></CreateUserResult></R>'
            )
          : xml('<R/>')
      );
      const made = await new IAMUserGroupProvider().create('U', 'AWS::IAM::User', {
        UserName: 'u',
        LoginProfile: { Password: 'p' },
      });
      expect(made.physicalId).toBe('u');
      expect(sent('CreateLoginProfile')).toBe(2);
      expect(sent('DeleteUser')).toBe(0);
    });

    it.each([
      ['accepts the profile this update made', () => new Date(), true],
      ['leaves a profile a person made earlier', () => new Date(Date.now() - 60_000), false],
    ])('%s', async (_, createdAt, accepted) => {
      lostOnce('CreateLoginProfile', exists, ({ action }) =>
        action === 'GetLoginProfile'
          ? xml(
              `<R><GetLoginProfileResult><LoginProfile><UserName>u</UserName><CreateDate>${createdAt().toISOString()}</CreateDate></LoginProfile></GetLoginProfileResult></R>`
            )
          : action === 'GetUser'
            ? xml('<R><GetUserResult><User><UserName>u</UserName></User></GetUserResult></R>')
            : xml('<R/>')
      );
      const update = new IAMUserGroupProvider().update(
        'U',
        'u',
        'AWS::IAM::User',
        { UserName: 'u', LoginProfile: { Password: 'p' } },
        { UserName: 'u' }
      );
      if (accepted) await update;
      else await expect(update).rejects.toThrow(/already exists|EntityAlreadyExists/);
      expect(sent('CreateLoginProfile')).toBe(2);
      expect(sent('UpdateLoginProfile')).toBe(0);
    });

    it('keeps the instance profile whose role landed', async () => {
      lostOnce(
        'AddRoleToInstanceProfile',
        queryError('LimitExceeded', 'Cannot exceed quota for InstanceSessionsPerInstanceProfile', 409),
        ({ action }) =>
          action === 'CreateInstanceProfile'
            ? xml(
                '<R><CreateInstanceProfileResult><InstanceProfile><InstanceProfileName>ip</InstanceProfileName><InstanceProfileId>AIP</InstanceProfileId><Roles/></InstanceProfile></CreateInstanceProfileResult></R>'
              )
            : xml('<R/>')
      );
      // The SDK takes this refusal for a throttle and waits between its retries.
      vi.useFakeTimers({ toFake: ['setTimeout'] });
      const made = new IAMInstanceProfileProvider().create('Ip', 'AWS::IAM::InstanceProfile', {
        InstanceProfileName: 'ip',
        Roles: ['role'],
      });
      let done = false;
      void made.finally(() => (done = true)).catch(() => undefined);
      while (!done) await vi.advanceTimersByTimeAsync(20_000);
      await made;
      expect(sent('AddRoleToInstanceProfile')).toBeGreaterThan(2);
      expect(sent('DeleteInstanceProfile')).toBe(0);
    });
  });

  it.each([
    ['cluster', 'AddRoleToDBCluster', 'DBClusterRoleAlreadyExists'],
    ['instance', 'AddRoleToDBInstance', 'DBInstanceRoleAlreadyExists'],
  ] as const)('accepts the role a DB %s holds since the first send', async (target, action, code) => {
    vi.stubEnv('CDKD_NO_WAIT', 'true');
    lostOnce(action, queryError(code, 'role already associated'), (wire) =>
      xml(
        wire.action === 'DescribeDBClusters'
          ? '<R><DescribeDBClustersResult><DBClusters><DBCluster><Status>available</Status></DBCluster></DBClusters></DescribeDBClustersResult></R>'
          : '<R><DescribeDBInstancesResult><DBInstances><DBInstance><DBInstanceStatus>available</DBInstanceStatus></DBInstance></DBInstances></DescribeDBInstancesResult></R>'
      )
    );
    const role = { RoleArn: 'arn:aws:iam::123456789012:role/r', FeatureName: 's3Import' };
    await applyAssociatedRoles.call(
      new RDSProvider(),
      target,
      'Db',
      'db',
      [role],
      [],
      undefined,
      undefined
    );
    expect(sent(action)).toBe(2);
  });

  it('accepts the role a Neptune cluster holds since the first send', async () => {
    vi.stubEnv('CDKD_NO_WAIT', 'true');
    lostOnce(
      'AddRoleToDBCluster',
      queryError('DBClusterRoleAlreadyExists', 'role already associated'),
      () =>
        xml(
          '<R><DescribeDBClustersResult><DBClusters><DBCluster><Status>available</Status></DBCluster></DBClusters></DescribeDBClustersResult></R>'
        )
    );
    const role = { RoleArn: 'arn:aws:iam::123456789012:role/r' };
    const neptune = new NeptuneProvider();
    await neptune.applyClusterRoles('Db', 'db', [role], [], undefined, undefined);
    expect(sent('AddRoleToDBCluster')).toBe(2);
  });

  it.each([
    ['gives an instance its first', 'AssociateIamInstanceProfile', false, 'IncorrectState'],
    [
      'replaces the',
      'ReplaceIamInstanceProfileAssociation',
      true,
      'InvalidAssociationID.NotFound',
    ],
  ])('%s instance profile once', async (_, action, held, refusal) => {
    const association = (id: string, name: string): Answer =>
      xml(
        `<R><iamInstanceProfileAssociationSet><item><associationId>${id}</associationId><state>associated</state><iamInstanceProfile><arn>arn:aws:iam::123456789012:instance-profile/${name}</arn></iamInstanceProfile></item></iamInstanceProfileAssociationSet></R>`
      );
    lostOnce(action, ec2Error(refusal, 'refused'), (_wire, landed) =>
      landed ? association('b', 'new') : held ? association('a', 'old') : xml('<R/>')
    );
    await new EC2Provider().applyInstanceProfileChange('I', 'i-1', { kind: 'set', name: 'new' });
    expect(sent(action)).toBe(2);
  });

  describe('SSM association of an instance', () => {
    const create = (noneBefore: boolean): Promise<string | undefined> =>
      new EC2Provider().createInstanceSsmAssociation(
        'I',
        'i-1',
        { DocumentName: 'Doc', Parameters: {}, parameterKeys: [] } as never,
        (text) => text,
        noneBefore
      );
    const list = (...names: string[]) => (): Answer =>
      json({
        Associations: names.map((Name, i) => ({
          Name,
          InstanceId: 'i-1',
          AssociationId: `assoc-${i}`,
        })),
      });
    const exists = jsonError('AssociationAlreadyExists', 'exists');

    it('takes the one that landed', async () => {
      lostOnce('CreateAssociation', exists, list('Other', 'Doc'));
      await expect(create(true)).resolves.toBe('assoc-1');
    });
    it.each([
      ['the instance may have had one before', false, ['Doc']],
      ['two carry the document', true, ['Doc', 'Doc']],
      ['none carries the document', true, ['Other']],
    ])('fails when %s', async (_, noneBefore, names) => {
      lostOnce('CreateAssociation', exists, list(...names));
      await expect(create(noneBefore)).rejects.toMatchObject({ name: 'AssociationAlreadyExists' });
    });
  });

  describe('Route 53 hosted zone', () => {
    const LOGS = 'arn:aws:logs:us-east-1:123456789012:log-group:/aws/route53/z';
    it.each([
      ['accepts the query logging config that landed', LOGS, true],
      ['fails on the old config its delete left', `${LOGS}-old`, false],
    ])('%s', async (_, live, accepted) => {
      lostOnce(
        'POST /2013-04-01/queryloggingconfig',
        queryError('QueryLoggingConfigAlreadyExists', 'exists', 409),
        (_wire, landed) =>
          landed
            ? xml(
                `<ListQueryLoggingConfigsResponse><QueryLoggingConfigs><QueryLoggingConfig><Id>q</Id><HostedZoneId>Z1</HostedZoneId><CloudWatchLogsLogGroupArn>${live}</CloudWatchLogsLogGroupArn></QueryLoggingConfig></QueryLoggingConfigs></ListQueryLoggingConfigsResponse>`
              )
            : xml('<ListQueryLoggingConfigsResponse><QueryLoggingConfigs/></ListQueryLoggingConfigsResponse>')
      );
      const bag = (arn: string): Record<string, unknown> => ({
        QueryLoggingConfig: { CloudWatchLogsLogGroupArn: arn },
      });
      const applied = new Route53Provider().applyQueryLoggingConfig(
        'Z1',
        bag(LOGS),
        'Zone',
        bag(`${LOGS}-old`)
      );
      if (accepted) await applied;
      else await expect(applied).rejects.toThrow(/query logging/);
    });

    it.each([
      ['accepts the VPC the zone holds', 'vpc-2', true],
      ['fails on a VPC another zone of the domain holds', 'vpc-3', false],
    ])('%s', async (_, held, accepted) => {
      lostOnce(
        'POST /2013-04-01/hostedzone/Z1/associatevpc',
        queryError('ConflictingDomainExists', 'conflict'),
        () =>
          xml(
            `<GetHostedZoneResponse><HostedZone><Id>Z1</Id><Name>a.</Name><CallerReference>c</CallerReference></HostedZone><VPCs><VPC><VPCRegion>us-east-1</VPCRegion><VPCId>${held}</VPCId></VPC></VPCs></GetHostedZoneResponse>`
          )
      );
      const applied = associateVpc(new Route53Provider(), 'Z1', {
        VPCId: 'vpc-2',
        VPCRegion: 'us-east-1',
      });
      if (accepted) await expect(applied).resolves.toBeUndefined();
      else await expect(applied).rejects.toMatchObject({ name: 'ConflictingDomainExists' });
    });
  });

  describe('CodeDeploy deployment of a Lambda alias', () => {
    const shift = async (): Promise<unknown> => {
      const clients = await buildCodeDeployAliasClients(async () => 'us-east-1');
      const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
      const bag = (version: string): Record<string, unknown> => ({
        FunctionName: 'fn',
        Name: 'live',
        FunctionVersion: version,
      });
      return shiftAliasThroughCodeDeploy(
        {
          logger: log as never,
          sleep: async () => undefined,
          startedAliasDeployments: new Map(),
          codeDeployAliasClients: async () => clients,
        },
        {
          logicalId: 'Alias',
          physicalId: 'arn:aws:lambda:us-east-1:123456789012:function:fn:live',
          resourceType: 'AWS::Lambda::Alias',
          properties: bag('2'),
          previousProperties: bag('1'),
          context: {
            updatePolicy: {
              CodeDeployLambdaAliasUpdate: { ApplicationName: 'app', DeploymentGroupName: 'group' },
            },
          },
          mask: (text: string) => text,
        }
      );
    };
    it.each([
      ['takes the deployment that landed', (content: string) => content, true],
      ['fails when another deployment runs', () => 'other', false],
    ])('%s', async (_, runs, accepted) => {
      let content = '';
      const limit = jsonError('DeploymentLimitExceededException', 'one at a time');
      lostOnce('CreateDeployment', limit, ({ action }, landed) => {
        switch (action) {
          case 'ListDeployments':
            return json({ deployments: landed ? ['d-1'] : [] });
          case 'GetDeployment':
            return json({
              deploymentInfo: {
                status: 'Succeeded',
                revision: {
                  revisionType: 'AppSpecContent',
                  appSpecContent: { content: runs(content) },
                },
              },
            });
          case 'GetDeploymentGroup':
            return json({ deploymentGroupInfo: {} });
          default:
            return action.startsWith('GET ') ? json({ FunctionVersion: '1' }) : json({});
        }
      });
      const { service } = h.state;
      h.state.service = (wire) => {
        if (wire.action === 'CreateDeployment') {
          content = (wire.params['revision'] as { appSpecContent: { content: string } })
            .appSpecContent.content;
        }
        return service(wire);
      };
      const shifted = shift();
      if (accepted) await expect(shifted).resolves.toBe('shifted');
      else await expect(shifted).rejects.toThrow(/did not start the deployment/);
      expect(sent('CreateDeployment')).toBe(2);
    });
  });
});
