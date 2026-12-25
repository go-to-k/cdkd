import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { NodeHttpHandler } from '@smithy/node-http-handler';

/**
 * Fake only the leaf SDK client classes: the real `AwsClients` is needed, as each client's built
 * region is under test.
 */

interface FakeClientConfig {
  region?: string;
  profile?: string;
  credentials?: { accessKeyId: string; secretAccessKey: string };
}

interface FakeClient {
  ctorConfig: FakeClientConfig;
}

interface FakeSend {
  region: string | undefined;
  /**
   * Tells which client bag answered; touching lazy `ambient.ssm` in an assertion would construct
   * it.
   */
  ctorRegion: string | undefined;
  command: string;
  input: unknown;
}

const {
  responses,
  profileRegion,
  ssmInstances,
  secretsInstances,
  ec2Instances,
  stsInstances,
  serviceDiscoveryInstances,
  ssmSends,
  secretSends,
  ec2Sends,
  serviceDiscoverySends,
  makeFakeClientClass,
} = vi.hoisted(() => {
  const responses = new Map<string, unknown>();
  const profileRegion: { value?: string } = {};

  const makeFakeClientClass = (
    instances: FakeClient[],
    sends: FakeSend[],
    serviceLabel: string
  ): unknown =>
    class {
      readonly ctorConfig: FakeClientConfig;
      readonly config: { region: () => Promise<string>; profile?: string };
      /** Memoized like the real SDK: a region-less client keeps the region it first resolved. */
      private resolved?: Promise<string>;

      constructor(ctorConfig: FakeClientConfig = {}) {
        this.ctorConfig = ctorConfig;
        this.config = {
          ...(ctorConfig.profile !== undefined && { profile: ctorConfig.profile }),
          region: () => this.resolveRegion(),
        };
        instances.push(this);
      }

      private resolveRegion(): Promise<string> {
        if (!this.resolved) {
          const region =
            this.ctorConfig.region || process.env['AWS_REGION'] || profileRegion.value;
          this.resolved = region
            ? Promise.resolve(region)
            : Promise.reject(new Error('Region is missing'));
        }
        return this.resolved;
      }

      async send(command: { input?: unknown; constructor: { name: string } }): Promise<unknown> {
        let region: string | undefined;
        try {
          region = await this.resolveRegion();
        } catch {
          region = undefined;
        }
        const name = command.constructor.name;
        sends.push({
          region,
          ctorRegion: this.ctorConfig.region,
          command: name,
          input: command.input,
        });
        const response = responses.get(`${String(region)}|${name}`);
        if (response === undefined) {
          throw new Error(`no ${serviceLabel} response primed for ${String(region)}|${name}`);
        }
        return response;
      }
      destroy(): void {}
    };

  return {
    responses,
    profileRegion,
    ssmInstances: [] as FakeClient[],
    secretsInstances: [] as FakeClient[],
    ec2Instances: [] as FakeClient[],
    stsInstances: [] as FakeClient[],
    serviceDiscoveryInstances: [] as FakeClient[],
    ssmSends: [] as FakeSend[],
    secretSends: [] as FakeSend[],
    ec2Sends: [] as FakeSend[],
    serviceDiscoverySends: [] as FakeSend[],
    makeFakeClientClass,
  };
});

vi.mock('@aws-sdk/client-ssm', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  return { ...actual, SSMClient: makeFakeClientClass(ssmInstances, ssmSends, 'ssm') };
});

vi.mock('@aws-sdk/client-secrets-manager', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  return {
    ...actual,
    SecretsManagerClient: makeFakeClientClass(secretsInstances, secretSends, 'secretsmanager'),
  };
});

vi.mock('@aws-sdk/client-ec2', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  return { ...actual, EC2Client: makeFakeClientClass(ec2Instances, ec2Sends, 'ec2') };
});

vi.mock('@aws-sdk/client-sts', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  return { ...actual, STSClient: makeFakeClientClass(stsInstances, [], 'sts') };
});

vi.mock('@aws-sdk/client-servicediscovery', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  return {
    ...actual,
    ServiceDiscoveryClient: makeFakeClientClass(
      serviceDiscoveryInstances,
      serviceDiscoverySends,
      'servicediscovery'
    ),
  };
});

import { AwsClients, setAwsClients, resetAwsClients } from '../../../src/utils/aws-clients.js';
import {
  IntrinsicFunctionResolver,
  resetAccountInfoCache,
  isClientSafeRegion,
  type ResolverContext,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import { resolveDynamicReferences } from '../../../src/deployment/intrinsic-resolver/dynamic-refs.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

const PLAIN_HANDLER = { requestHandler: expect.any(NodeHttpHandler), logger: expect.anything() };

const AMBIENT_REGION = 'us-east-1';
const STACK_REGION = 'ap-northeast-1';
const OTHER_REGION = 'eu-west-1';
const PROFILE = 'cdkd-lane-1957';

const emptyContext: ResolverContext = { template: { Resources: {} }, resources: {} };

function prime(region: string | undefined, command: string, response: unknown): void {
  responses.set(`${String(region)}|${command}`, response);
}

describe('IntrinsicFunctionResolver — region-scoped lookup clients (issue #1957)', () => {
  let savedRegion: string | undefined;
  let savedDefaultRegion: string | undefined;

  beforeEach(() => {
    savedRegion = process.env['AWS_REGION'];
    savedDefaultRegion = process.env['AWS_DEFAULT_REGION'];
    delete process.env['AWS_REGION'];
    delete process.env['AWS_DEFAULT_REGION'];
    responses.clear();
    delete profileRegion.value;
    for (const bag of [
      ssmInstances,
      secretsInstances,
      ec2Instances,
      stsInstances,
      serviceDiscoveryInstances,
    ]) {
      bag.length = 0;
    }
    for (const bag of [ssmSends, secretSends, ec2Sends, serviceDiscoverySends]) bag.length = 0;
    resetAccountInfoCache();
    for (const region of [AMBIENT_REGION, STACK_REGION, OTHER_REGION, 'us-west-2', 'undefined']) {
      prime(region === 'undefined' ? undefined : region, 'GetCallerIdentityCommand', {
        Account: '123456789012',
      });
    }
  });

  afterEach(() => {
    resetAwsClients();
    if (savedRegion === undefined) delete process.env['AWS_REGION'];
    else process.env['AWS_REGION'] = savedRegion;
    if (savedDefaultRegion === undefined) delete process.env['AWS_DEFAULT_REGION'];
    else process.env['AWS_DEFAULT_REGION'] = savedDefaultRegion;
  });

  function installAmbient(region: string | undefined): AwsClients {
    const ambient = new AwsClients({ ...(region && { region }), profile: PROFILE });
    setAwsClients(ambient);
    return ambient;
  }

  describe('{{resolve:ssm:...}}', () => {
    it('reads the RESOLVER region, not the ambient one, and carries the profile across', async () => {
      installAmbient(AMBIENT_REGION);
      prime(AMBIENT_REGION, 'GetParameterCommand', {
        Parameter: { Value: 'virginia-value', Type: 'String' },
      });
      prime(STACK_REGION, 'GetParameterCommand', {
        Parameter: { Value: 'tokyo-value', Type: 'String' },
      });

      const resolver = new IntrinsicFunctionResolver(STACK_REGION);
      const result = await resolveDynamicReferences(resolver,
        '{{resolve:ssm:/shared/db/password}}',
        emptyContext
      );

      expect(result).toBe('tokyo-value');
      expect(ssmSends).toHaveLength(1);
      expect(ssmSends[0]?.region).toBe(STACK_REGION);
      expect(ssmInstances).toHaveLength(1);
      expect(ssmInstances[0]?.ctorConfig).toEqual({ ...PLAIN_HANDLER, region: STACK_REGION, profile: PROFILE });
    });

    it('sends an ssm-secure lookup to the RESOLVER region, decrypting, with the profile', async () => {
      installAmbient(AMBIENT_REGION);
      prime(AMBIENT_REGION, 'GetParameterCommand', {
        Parameter: { Value: 'virginia-secure', Type: 'SecureString' },
      });
      prime(STACK_REGION, 'GetParameterCommand', {
        Parameter: { Value: 'tokyo-secure', Type: 'SecureString' },
      });

      const resolver = new IntrinsicFunctionResolver(STACK_REGION);
      const recordedSecretValues = new Map<string, string>();
      const expression = '{{resolve:ssm-secure:/shared/db/password}}';
      const result = await resolveDynamicReferences(resolver, expression, {
        ...emptyContext,
        recordedSecretValues,
      });

      expect(result).toBe('tokyo-secure');
      expect(recordedSecretValues.get('tokyo-secure')).toBe(expression);
      expect(ssmSends).toHaveLength(1);
      expect(ssmSends[0]?.region).toBe(STACK_REGION);
      expect(ssmInstances).toHaveLength(1);
      expect(ssmInstances[0]?.ctorConfig).toEqual({ ...PLAIN_HANDLER, region: STACK_REGION, profile: PROFILE });
      expect((ssmSends[0]?.input as { WithDecryption?: unknown }).WithDecryption).toBe(true);
    });

    it('classifies a region-B SecureString as secret even when region A holds a plain String namesake', async () => {
      installAmbient(AMBIENT_REGION);
      prime(AMBIENT_REGION, 'GetParameterCommand', {
        Parameter: { Value: 'public-config', Type: 'String' },
      });
      prime(STACK_REGION, 'GetParameterCommand', {
        Parameter: { Value: 'tokyo-secret', Type: 'SecureString' },
      });

      const recordedSecretValues = new Map<string, string>();
      const resolver = new IntrinsicFunctionResolver(STACK_REGION);
      const expression = '{{resolve:ssm:/shared/db/password}}';
      const result = await resolveDynamicReferences(resolver, expression, {
        ...emptyContext,
        recordedSecretValues,
      });

      expect(result).toBe('tokyo-secret');
      expect(recordedSecretValues.get('tokyo-secret')).toBe(expression);
      expect(recordedSecretValues.has('public-config')).toBe(false);
      expect(ssmSends.map((s) => s.region)).toEqual([STACK_REGION]);
    });

    it('resolves an AWS::SSM::Parameter::Value<> template default in the resolver region', async () => {
      installAmbient(AMBIENT_REGION);
      prime(AMBIENT_REGION, 'GetParameterCommand', { Parameter: { Value: 'ami-virginia', Type: 'String' } });
      prime(STACK_REGION, 'GetParameterCommand', { Parameter: { Value: 'ami-tokyo', Type: 'String' } });

      const template: CloudFormationTemplate = {
        Parameters: {
          ImageId: {
            Type: 'AWS::SSM::Parameter::Value<String>',
            Default: '/aws/service/ami-amazon-linux-latest/al2023-x86_64',
          },
        },
        Resources: {
          Instance: { Type: 'AWS::EC2::Instance', Properties: { ImageId: { Ref: 'ImageId' } } },
        },
      };
      const resolver = new IntrinsicFunctionResolver(STACK_REGION);
      const parameters = await resolver.resolveParameters(template);

      expect(parameters['ImageId']).toBe('ami-tokyo');
      expect(ssmInstances[0]?.ctorConfig).toEqual({ ...PLAIN_HANDLER, region: STACK_REGION, profile: PROFILE });
    });
  });

  describe('{{resolve:secretsmanager:...}}', () => {
    it('reads the RESOLVER region, not the ambient one', async () => {
      installAmbient(AMBIENT_REGION);
      prime(AMBIENT_REGION, 'GetSecretValueCommand', { SecretString: 'virginia-password' });
      prime(STACK_REGION, 'GetSecretValueCommand', { SecretString: 'tokyo-password' });

      const resolver = new IntrinsicFunctionResolver(STACK_REGION);
      const result = await resolveDynamicReferences(resolver,
        '{{resolve:secretsmanager:shared/db:SecretString}}',
        emptyContext
      );

      expect(result).toBe('tokyo-password');
      expect(secretSends.map((s) => s.region)).toEqual([STACK_REGION]);
      expect(secretsInstances).toHaveLength(1);
      expect(secretsInstances[0]?.ctorConfig).toEqual({ ...PLAIN_HANDLER, region: STACK_REGION, profile: PROFILE });
    });
  });

  describe('Fn::GetAtt EC2 attribute lookups', () => {
    it('describes an INSTANCE through a client in the resolver region', async () => {
      installAmbient(AMBIENT_REGION);
      prime(STACK_REGION, 'DescribeInstancesCommand', {
        Reservations: [{ Instances: [{ PrivateIpAddress: '10.1.2.3' }] }],
      });

      const resolver = new IntrinsicFunctionResolver(STACK_REGION);
      const result = await resolver.resolve(
        { 'Fn::GetAtt': ['MyInstance', 'PrivateIp'] },
        {
          template: { Resources: {} },
          resources: {
            MyInstance: {
              physicalId: 'i-0abc1957deadbeef',
              resourceType: 'AWS::EC2::Instance',
              properties: {},
            },
          },
        }
      );

      expect(result).toBe('10.1.2.3');
      expect(ec2Sends.map((s) => s.region)).toEqual([STACK_REGION]);
      expect(ec2Instances[0]?.ctorConfig).toEqual({ ...PLAIN_HANDLER, region: STACK_REGION, profile: PROFILE });
    });

    it('describes a LAUNCH TEMPLATE through a client in the resolver region', async () => {
      installAmbient(AMBIENT_REGION);
      prime(STACK_REGION, 'DescribeLaunchTemplatesCommand', {
        LaunchTemplates: [{ LatestVersionNumber: 7 }],
      });

      const resolver = new IntrinsicFunctionResolver(STACK_REGION);
      const result = await resolver.resolve(
        { 'Fn::GetAtt': ['MyLt', 'LatestVersionNumber'] },
        {
          template: { Resources: {} },
          resources: {
            MyLt: {
              physicalId: 'lt-0abc1957deadbeef',
              resourceType: 'AWS::EC2::LaunchTemplate',
              properties: {},
            },
          },
        }
      );

      expect(result).toBe('7');
      expect(ec2Sends.map((s) => s.region)).toEqual([STACK_REGION]);
      expect(ec2Instances[0]?.ctorConfig).toEqual({ ...PLAIN_HANDLER, region: STACK_REGION, profile: PROFILE });
    });
  });

  describe('the two lookups that used to build their own client (issue #1994)', () => {
    function getAtt(
      resolver: IntrinsicFunctionResolver,
      logicalId: string,
      resourceType: string,
      physicalId: string,
      attributeName: string
    ): Promise<unknown> {
      return resolver.resolve(
        { 'Fn::GetAtt': [logicalId, attributeName] },
        {
          template: { Resources: {} },
          resources: { [logicalId]: { physicalId, resourceType, properties: {} } },
        }
      );
    }

    const associatedVpc = {
      Vpcs: [
        {
          Ipv6CidrBlockAssociationSet: [
            { Ipv6CidrBlock: '2600:1f18::/56', Ipv6CidrBlockState: { State: 'associated' } },
          ],
        },
      ],
    };

    describe('AWS::EC2::VPC Ipv6CidrBlocks', () => {
      it('carries the credential configuration and reuses ONE client across lookups', async () => {
        installAmbient(AMBIENT_REGION);
        prime(STACK_REGION, 'DescribeVpcsCommand', associatedVpc);

        const resolver = new IntrinsicFunctionResolver(STACK_REGION);
        await expect(
          getAtt(resolver, 'VpcA', 'AWS::EC2::VPC', 'vpc-0aaa1994', 'Ipv6CidrBlocks')
        ).resolves.toEqual(['2600:1f18::/56']);
        await expect(
          getAtt(resolver, 'VpcB', 'AWS::EC2::VPC', 'vpc-0bbb1994', 'Ipv6CidrBlocks')
        ).resolves.toEqual(['2600:1f18::/56']);

        expect(ec2Sends.map((s) => s.command)).toEqual([
          'DescribeVpcsCommand',
          'DescribeVpcsCommand',
        ]);
        expect(ec2Instances).toHaveLength(1);
        expect(ec2Instances[0]?.ctorConfig).toEqual({ ...PLAIN_HANDLER, region: STACK_REGION, profile: PROFILE });
      });

      it('follows the AMBIENT region when the resolver was given none, not the us-east-1 guess', async () => {
        installAmbient(OTHER_REGION);
        prime(OTHER_REGION, 'DescribeVpcsCommand', associatedVpc);

        const resolver = new IntrinsicFunctionResolver();
        await expect(
          getAtt(resolver, 'Vpc', 'AWS::EC2::VPC', 'vpc-0ccc1994', 'Ipv6CidrBlocks')
        ).resolves.toEqual(['2600:1f18::/56']);

        expect(ec2Sends.map((s) => s.region)).toEqual([OTHER_REGION]);
      });
    });

    describe('AWS::ServiceDiscovery::*Namespace HostedZoneId', () => {
      it('carries the credential configuration and reuses ONE client across lookups', async () => {
        installAmbient(AMBIENT_REGION);
        prime(STACK_REGION, 'GetNamespaceCommand', {
          Namespace: { Properties: { DnsProperties: { HostedZoneId: 'Z01994TOKYO' } } },
        });

        const resolver = new IntrinsicFunctionResolver(STACK_REGION);
        await expect(
          getAtt(
            resolver,
            'NsA',
            'AWS::ServiceDiscovery::PrivateDnsNamespace',
            'ns-aaa1994',
            'HostedZoneId'
          )
        ).resolves.toBe('Z01994TOKYO');
        await expect(
          getAtt(
            resolver,
            'NsB',
            'AWS::ServiceDiscovery::PublicDnsNamespace',
            'ns-bbb1994',
            'HostedZoneId'
          )
        ).resolves.toBe('Z01994TOKYO');

        expect(serviceDiscoverySends.map((s) => s.command)).toEqual([
          'GetNamespaceCommand',
          'GetNamespaceCommand',
        ]);
        expect(serviceDiscoveryInstances).toHaveLength(1);
        expect(serviceDiscoveryInstances[0]?.ctorConfig).toEqual({
          ...PLAIN_HANDLER,
          region: STACK_REGION,
          profile: PROFILE,
        });
      });

      it('builds a separate client per credential identity on ONE resolver (#3588)', async () => {
        prime(STACK_REGION, 'GetNamespaceCommand', {
          Namespace: { Properties: { DnsProperties: { HostedZoneId: 'Z03588' } } },
        });
        const resolver = new IntrinsicFunctionResolver(STACK_REGION);
        const lookup = (physicalId: string) =>
          getAtt(resolver, 'Ns', 'AWS::ServiceDiscovery::PrivateDnsNamespace', physicalId, 'HostedZoneId');
        const A = { accessKeyId: 'AKIDSDA3588', secretAccessKey: 'sd-secret-a' };
        const B = { accessKeyId: 'AKIDSDB3588', secretAccessKey: 'sd-secret-b' };

        setAwsClients(new AwsClients({ region: AMBIENT_REGION, credentials: A }));
        await expect(lookup('ns-a3588')).resolves.toBe('Z03588');
        setAwsClients(new AwsClients({ region: AMBIENT_REGION, credentials: B }));
        await expect(lookup('ns-b3588')).resolves.toBe('Z03588');

        expect(serviceDiscoveryInstances.map((i) => i.ctorConfig.credentials)).toEqual([A, B]);
      });

      it('follows the AMBIENT region when the resolver was given none, not the us-east-1 guess', async () => {
        installAmbient(OTHER_REGION);
        prime(OTHER_REGION, 'GetNamespaceCommand', {
          Namespace: { Properties: { DnsProperties: { HostedZoneId: 'Z01994IRELAND' } } },
        });

        const resolver = new IntrinsicFunctionResolver();
        await expect(
          getAtt(
            resolver,
            'Ns',
            'AWS::ServiceDiscovery::PrivateDnsNamespace',
            'ns-ccc1994',
            'HostedZoneId'
          )
        ).resolves.toBe('Z01994IRELAND');

        expect(serviceDiscoverySends.map((s) => s.region)).toEqual([OTHER_REGION]);
      });

      it('builds ONE client across ten lookups dispatched together', async () => {
        installAmbient(AMBIENT_REGION);
        prime(STACK_REGION, 'GetNamespaceCommand', {
          Namespace: { Properties: { DnsProperties: { HostedZoneId: 'Z01994CONC' } } },
        });

        const resolver = new IntrinsicFunctionResolver(STACK_REGION);
        await Promise.all(
          Array.from({ length: 10 }, (_unused, i) =>
            getAtt(
              resolver,
              `Ns${i}`,
              'AWS::ServiceDiscovery::PrivateDnsNamespace',
              `ns-conc${i}`,
              'HostedZoneId'
            )
          )
        );

        expect(serviceDiscoverySends).toHaveLength(10);
        expect(serviceDiscoveryInstances).toHaveLength(1);
      });
    });
  });

  describe('Fn::GetAZs', () => {
    it('describes availability zones through a client in the REQUESTED region', async () => {
      installAmbient(AMBIENT_REGION);
      prime('us-west-2', 'DescribeAvailabilityZonesCommand', {
        AvailabilityZones: [{ ZoneName: 'us-west-2b' }, { ZoneName: 'us-west-2a' }],
      });

      const resolver = new IntrinsicFunctionResolver(STACK_REGION);
      const result = await resolver.resolve({ 'Fn::GetAZs': 'us-west-2' }, emptyContext);

      expect(result).toEqual(['us-west-2a', 'us-west-2b']);
      expect(ec2Instances).toHaveLength(1);
      expect(ec2Instances[0]?.ctorConfig).toEqual({ ...PLAIN_HANDLER, region: 'us-west-2', profile: PROFILE });
    });

    it('falls back to the RESOLVER region when the template names no region', async () => {
      installAmbient(AMBIENT_REGION);
      prime(STACK_REGION, 'DescribeAvailabilityZonesCommand', {
        AvailabilityZones: [{ ZoneName: 'ap-northeast-1a' }],
      });

      const resolver = new IntrinsicFunctionResolver(STACK_REGION);
      const result = await resolver.resolve({ 'Fn::GetAZs': '' }, emptyContext);

      expect(result).toEqual(['ap-northeast-1a']);
      expect(ec2Instances[0]?.ctorConfig).toEqual({ ...PLAIN_HANDLER, region: STACK_REGION, profile: PROFILE });
    });

    it('REFUSES a region-shaped-looking value that could escape the hostname', async () => {
      installAmbient(AMBIENT_REGION);

      const resolver = new IntrinsicFunctionResolver(STACK_REGION);
      await expect(
        resolver.resolve({ 'Fn::GetAZs': 'evil.example.com#' }, emptyContext)
      ).rejects.toThrow(/is not a valid AWS region name/);

      expect(ec2Instances).toHaveLength(0);
      expect(ec2Sends).toHaveLength(0);
    });

    it('REFUSES an empty availability-zone list instead of caching it', async () => {
      installAmbient(AMBIENT_REGION);
      prime('us-west-2', 'DescribeAvailabilityZonesCommand', { AvailabilityZones: [] });

      const resolver = new IntrinsicFunctionResolver(STACK_REGION);
      await expect(
        resolver.resolve({ 'Fn::GetAZs': 'us-west-2' }, emptyContext)
      ).rejects.toThrow(/no availability zones returned/);

      prime('us-west-2', 'DescribeAvailabilityZonesCommand', {
        AvailabilityZones: [{ ZoneName: 'us-west-2a' }],
      });
      await expect(resolver.resolve({ 'Fn::GetAZs': 'us-west-2' }, emptyContext)).resolves.toEqual([
        'us-west-2a',
      ]);
    });
  });

  describe('Fn::GetStackOutput Region', () => {
    function recordingStateBackend(asked: Array<{ stackName: string; region: string }>) {
      return {
        getState: async (stackName: string, region: string) => {
          asked.push({ stackName, region });
          return null;
        },
      } as unknown as NonNullable<ResolverContext['stateBackend']>;
    }

    it('REFUSES a region that could escape the hostname or the state key', async () => {
      installAmbient(AMBIENT_REGION);
      const asked: Array<{ stackName: string; region: string }> = [];
      // `cfnFallback: false` is required: the CloudFormation SDK is not mocked, so the default
      // calls real AWS and still passes.
      const resolver = new IntrinsicFunctionResolver(STACK_REGION, { cfnFallback: false });

      await expect(
        resolver.resolve(
          {
            'Fn::GetStackOutput': {
              StackName: 'Producer',
              OutputName: 'ApiUrl',
              Region: 'evil.example.com#',
            },
          },
          {
            template: { Resources: {} },
            resources: {},
            stateBackend: recordingStateBackend(asked),
          }
        )
      ).rejects.toThrow(/is not a valid AWS region name/);

      expect(asked).toEqual([]);
      expect(ec2Instances).toHaveLength(0);
    });

    it('passes the CANONICAL region to the state key', async () => {
      installAmbient(AMBIENT_REGION);
      const asked: Array<{ stackName: string; region: string }> = [];
      const resolver = new IntrinsicFunctionResolver(STACK_REGION, { cfnFallback: false });

      await resolver
        .resolve(
          {
            'Fn::GetStackOutput': {
              StackName: 'Producer',
              OutputName: 'ApiUrl',
              Region: 'US-WEST-2',
            },
          },
          {
            template: { Resources: {} },
            resources: {},
            stateBackend: recordingStateBackend(asked),
            bestEffort: true,
          }
        )
        .catch(() => undefined);

      expect(asked).toEqual([{ stackName: 'Producer', region: 'us-west-2' }]);
    });
  });

  describe('isClientSafeRegion', () => {
    it('accepts every real partition, including the four-letter eusc- prefix', () => {
      for (const region of [
        'us-east-1',
        'ap-southeast-7',
        'mx-central-1',
        'il-central-1',
        'us-gov-west-1',
        'cn-north-1',
        'us-iso-east-1',
        'us-isob-east-1',
        'eu-isoe-west-1',
        'us-isof-south-1',
        'eusc-de-east-1',
      ]) {
        expect(isClientSafeRegion(region), region).toBe(true);
      }
    });

    it('rejects anything that could leave the hostname label', () => {
      for (const bad of [
        'evil.example.com#',
        'evil.example.com',
        'ssm.attacker.io',
        'a/b',
        'x:1',
        'u@h',
        '..',
        '',
        'a'.repeat(40),
      ]) {
        expect(isClientSafeRegion(bad), bad).toBe(false);
      }
    });
  });

  describe('the client cache', () => {
    it('builds ONE scoped client per region and reuses it across lookups', async () => {
      installAmbient(AMBIENT_REGION);
      prime(STACK_REGION, 'GetParameterCommand', {
        Parameter: { Value: 'tokyo-value', Type: 'String' },
      });

      const resolver = new IntrinsicFunctionResolver(STACK_REGION);
      // Two different expressions, so the value cache cannot be what collapses the second lookup.
      await resolveDynamicReferences(resolver, '{{resolve:ssm:/one}}', emptyContext);
      await resolveDynamicReferences(resolver, '{{resolve:ssm:/two}}', emptyContext);

      expect(ssmSends).toHaveLength(2);
      expect(ssmInstances).toHaveLength(1);
    });

    it('keys the cache by REGION — two foreign regions get two clients', async () => {
      installAmbient(AMBIENT_REGION);
      prime('us-west-2', 'DescribeAvailabilityZonesCommand', {
        AvailabilityZones: [{ ZoneName: 'us-west-2a' }],
      });
      prime(OTHER_REGION, 'DescribeAvailabilityZonesCommand', {
        AvailabilityZones: [{ ZoneName: 'eu-west-1a' }],
      });

      const resolver = new IntrinsicFunctionResolver(STACK_REGION);
      await expect(resolver.resolve({ 'Fn::GetAZs': 'us-west-2' }, emptyContext)).resolves.toEqual([
        'us-west-2a',
      ]);
      await expect(
        resolver.resolve({ 'Fn::GetAZs': OTHER_REGION }, emptyContext)
      ).resolves.toEqual(['eu-west-1a']);

      expect(ec2Instances).toHaveLength(2);
      expect(ec2Instances.map((c) => c.ctorConfig.region).sort()).toEqual([OTHER_REGION, 'us-west-2']);
    });

    it('canonicalizes case, and BUILDS the scoped client for the lowercased region', async () => {
      // Keep the region different from the ambient's: with a matching one, the test passes without
      // canonicalization.
      installAmbient(AMBIENT_REGION);
      prime(STACK_REGION, 'GetParameterCommand', {
        Parameter: { Value: 'tokyo-value', Type: 'String' },
      });

      const resolver = new IntrinsicFunctionResolver('AP-NORTHEAST-1');
      const result = await resolveDynamicReferences(resolver, '{{resolve:ssm:/p}}', emptyContext);

      expect(result).toBe('tokyo-value');
      expect(ssmInstances).toHaveLength(1);
      expect(ssmInstances[0]?.ctorConfig).toEqual({ ...PLAIN_HANDLER, region: STACK_REGION, profile: PROFILE });
      expect(ssmSends.map((x) => x.region)).toEqual([STACK_REGION]);
    });

    it('builds ONE scoped client under CONCURRENT first-time lookups', async () => {
      installAmbient(AMBIENT_REGION);
      prime(STACK_REGION, 'GetParameterCommand', {
        Parameter: { Value: 'tokyo-value', Type: 'String' },
      });

      const resolver = new IntrinsicFunctionResolver(STACK_REGION);
      await Promise.all(
        Array.from({ length: 10 }, (_unused, i) =>
          resolveDynamicReferences(resolver, `{{resolve:ssm:/p${i}}}`, emptyContext)
        )
      );

      expect(ssmSends).toHaveLength(10);
      expect(ssmInstances).toHaveLength(1);
    });
  });

  describe('when the ambient clients are already correct', () => {
    it('uses the AMBIENT instance when the resolver region matches, constructing no extra client', async () => {
      const ambient = installAmbient(AMBIENT_REGION);
      prime(AMBIENT_REGION, 'GetParameterCommand', {
        Parameter: { Value: 'virginia-value', Type: 'String' },
      });

      const resolver = new IntrinsicFunctionResolver(AMBIENT_REGION);
      const result = await resolveDynamicReferences(resolver,
        '{{resolve:ssm:/shared/db/password}}',
        emptyContext
      );

      expect(result).toBe('virginia-value');
      expect(ssmInstances).toHaveLength(1);
      expect(ambient.ssm as unknown).toBe(ssmInstances[0]);
    });

    it('does NOT reuse an UNCONFIGURED ambient, even when the environment agrees', async () => {
      process.env['AWS_REGION'] = STACK_REGION;
      const ambient = installAmbient(undefined);
      prime(STACK_REGION, 'GetParameterCommand', {
        Parameter: { Value: 'tokyo-value', Type: 'String' },
      });

      const resolver = new IntrinsicFunctionResolver(STACK_REGION);
      const result = await resolveDynamicReferences(resolver, '{{resolve:ssm:/p}}', emptyContext);

      expect(result).toBe('tokyo-value');
      expect(ssmSends).toHaveLength(1);
      expect(ssmSends[0]?.ctorRegion).toBe(STACK_REGION);
      expect(ambient.configuredRegion).toBeUndefined();
    });

    it('does not scope when the resolver was given no region at all (API contract, not a shipped path)', async () => {
      const ambient = installAmbient(OTHER_REGION);
      prime(OTHER_REGION, 'GetParameterCommand', {
        Parameter: { Value: 'ireland-value', Type: 'String' },
      });

      const resolver = new IntrinsicFunctionResolver();
      const result = await resolveDynamicReferences(resolver, '{{resolve:ssm:/p}}', emptyContext);

      expect(result).toBe('ireland-value');
      expect(ambient.ssm as unknown).toBe(ssmInstances[0]);
    });
  });

  describe('when the ambient region cannot be proven equal (issue #1957 blocker 3)', () => {
    it('SCOPES when the ambient region is resolvable only from the profile', async () => {
      profileRegion.value = AMBIENT_REGION;
      installAmbient(undefined);
      prime(AMBIENT_REGION, 'GetParameterCommand', {
        Parameter: { Value: 'public-config', Type: 'String' },
      });
      prime(STACK_REGION, 'GetParameterCommand', {
        Parameter: { Value: 'tokyo-secret', Type: 'SecureString' },
      });

      const recordedSecretValues = new Map<string, string>();
      const resolver = new IntrinsicFunctionResolver(STACK_REGION);
      const expression = '{{resolve:ssm:/shared/db/password}}';
      const result = await resolveDynamicReferences(resolver, expression, {
        ...emptyContext,
        recordedSecretValues,
      });

      expect(result).toBe('tokyo-secret');
      expect(recordedSecretValues.get('tokyo-secret')).toBe(expression);
      expect(ssmSends.map((s) => s.region)).toEqual([STACK_REGION]);
      expect(ssmInstances.at(-1)?.ctorConfig).toEqual({ ...PLAIN_HANDLER, region: STACK_REGION, profile: PROFILE });
    });

    it('is not fooled by an unconfigured ambient whose MEMBERS pinned DIFFERENT regions', async () => {
      const PINNED = 'us-west-2';
      process.env['AWS_REGION'] = PINNED;
      const ambient = installAmbient(undefined);
      // Order matters: `ssm` resolves its region before the env moves; `secretsManager` must first
      // be built after.
      await expect(ambient.ssm.config.region()).resolves.toBe(PINNED);

      process.env['AWS_REGION'] = AMBIENT_REGION;
      prime(PINNED, 'GetSecretValueCommand', { SecretString: 'oregon-password' });
      prime(AMBIENT_REGION, 'GetSecretValueCommand', { SecretString: 'virginia-password' });

      const resolver = new IntrinsicFunctionResolver(PINNED);
      const result = await resolveDynamicReferences(resolver,
        '{{resolve:secretsmanager:shared/db:SecretString}}',
        emptyContext
      );

      expect(result).toBe('oregon-password');
      expect(secretSends.map((x) => x.region)).toEqual([PINNED]);
      expect(secretSends[0]?.ctorRegion).toBe(PINNED);
    });
  });
});
