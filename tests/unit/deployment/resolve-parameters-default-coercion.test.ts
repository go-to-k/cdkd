import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { IntrinsicFunctionResolver } from '../../../src/deployment/intrinsic-function-resolver.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  }),
}));

const mockSsmSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ ssm: { send: mockSsmSend } }),
}));

const bucket = { Bucket: { Type: 'AWS::S3::Bucket', Properties: {} } };

function templateWith(
  parameters: Record<string, unknown>,
  resources: Record<string, unknown> = bucket
): CloudFormationTemplate {
  return { Parameters: parameters, Resources: resources } as unknown as CloudFormationTemplate;
}

describe('resolveParameters: the literal Default path coerces by declared Type (issue #2367)', () => {
  let resolver: IntrinsicFunctionResolver;

  beforeEach(() => {
    resolver = new IntrinsicFunctionResolver();
    mockSsmSend.mockReset();
  });

  it('binds a defaulted CommaDelimitedList as an ARRAY, space-trimmed like CloudFormation', async () => {
    const template = templateWith({
      VpcAzs: { Type: 'CommaDelimitedList', Default: 'us-west-2a, us-west-2b, us-west-2c' },
    });

    const parameters = await resolver.resolveParameters(template);

    expect(parameters['VpcAzs']).toEqual(['us-west-2a', 'us-west-2b', 'us-west-2c']);
    expect(typeof parameters['VpcAzs']).not.toBe('string');
  });

  it('DISCRIMINATOR: Fn::Select over a defaulted CommaDelimitedList resolves instead of throwing', async () => {
    const template = templateWith({
      VpcAzs: { Type: 'CommaDelimitedList', Default: 'us-west-2a, us-west-2b, us-west-2c' },
    });
    const parameters = await resolver.resolveParameters(template);

    const selected = await resolver.resolve(
      { 'Fn::Select': ['1', { Ref: 'VpcAzs' }] },
      { template, parameters, resources: {}, region: 'us-east-1' } as never
    );

    expect(selected).toBe('us-west-2b');
  });

  it('DISCRIMINATOR: Fn::Join over a defaulted CommaDelimitedList joins the members', async () => {
    const template = templateWith({
      Names: { Type: 'CommaDelimitedList', Default: 'a,b,c' },
    });
    const parameters = await resolver.resolveParameters(template);

    const joined = await resolver.resolve(
      { 'Fn::Join': ['-', { Ref: 'Names' }] },
      { template, parameters, resources: {}, region: 'us-east-1' } as never
    );

    expect(joined).toBe('a-b-c');
  });

  it('DISCRIMINATOR: a bare Ref hands a provider an ARRAY, not a comma-joined scalar', async () => {
    const template = templateWith({
      Subnets: { Type: 'List<AWS::EC2::Subnet::Id>', Default: 'subnet-a,subnet-b' },
    });
    const parameters = await resolver.resolveParameters(template);

    const refd = await resolver.resolve({ Ref: 'Subnets' }, {
      template,
      parameters,
      resources: {},
      region: 'us-east-1',
    } as never);

    expect(refd).toEqual(['subnet-a', 'subnet-b']);
    expect(refd).not.toBe('subnet-a,subnet-b');
  });

  it('binds every List<AWS::...> spelling from a string default as an array', async () => {
    for (const type of [
      'List<AWS::EC2::AvailabilityZone::Name>',
      'List<AWS::EC2::Image::Id>',
      'List<AWS::EC2::Instance::Id>',
      'List<AWS::EC2::SecurityGroup::GroupName>',
      'List<AWS::EC2::SecurityGroup::Id>',
      'List<AWS::EC2::Subnet::Id>',
      'List<AWS::EC2::Volume::Id>',
      'List<AWS::EC2::VPC::Id>',
      'List<AWS::Route53::HostedZone::Id>',
      'List<String>',
    ]) {
      const parameters = await resolver.resolveParameters(
        templateWith({ P: { Type: type, Default: 'x, y' } })
      );
      expect(parameters['P'], type).toEqual(['x', 'y']);
    }
  });

  it('binds a defaulted List<Number> as numbers', async () => {
    const parameters = await resolver.resolveParameters(
      templateWith({ Ports: { Type: 'List<Number>', Default: '80, 443' } })
    );
    expect(parameters['Ports']).toEqual([80, 443]);
  });

  it('Number: a STRING default becomes a number, matching the user-supplied path', async () => {
    const parameters = await resolver.resolveParameters(
      templateWith({ Size: { Type: 'Number', Default: '42' } })
    );
    expect(parameters['Size']).toBe(42);

    const viaUser = await resolver.resolveParameters(
      templateWith({ Size: { Type: 'Number', Default: '0' } }),
      { Size: '42' }
    );
    expect(viaUser['Size']).toBe(42);
  });

  it('Number: a NUMERIC default stays a number (DOCUMENTS the CDK-emitted shape; not a fence)', async () => {
    const parameters = await resolver.resolveParameters(
      templateWith({ Size: { Type: 'Number', Default: 42 } })
    );
    expect(parameters['Size']).toBe(42);
    expect(typeof parameters['Size']).toBe('number');
  });

  it('DISCRIMINATOR: Fn::Split over a defaulted list parameter is REFUSED, naming the Ref remedy', async () => {
    const template = templateWith({
      Azs: { Type: 'CommaDelimitedList', Default: 'us-west-2a,us-west-2b' },
    });
    const parameters = await resolver.resolveParameters(template);

    await expect(
      resolver.resolve({ 'Fn::Split': [',', { Ref: 'Azs' }] }, {
        template,
        parameters,
        resources: {},
        region: 'us-east-1',
      } as never)
    ).rejects.toThrow(/Fn::Split: the value to split.*is ALREADY a list/s);

    await expect(
      resolver.resolve({ 'Fn::Split': [',', { Ref: 'Azs' }] }, {
        template,
        parameters,
        resources: {},
        region: 'us-east-1',
      } as never)
    ).rejects.toThrow(/A list-typed parameter .* is already a list\./s);
  });

  it('String: the default is untouched, commas and all', async () => {
    const parameters = await resolver.resolveParameters(
      templateWith({ Csv: { Type: 'String', Default: 'a,b,c' } })
    );
    expect(parameters['Csv']).toBe('a,b,c');
  });

  it('the AWS-specific SCALAR types keep their string default', async () => {
    const parameters = await resolver.resolveParameters(
      templateWith({ Sg: { Type: 'AWS::EC2::SecurityGroup::Id', Default: 'sg-a,sg-b' } })
    );
    expect(parameters['Sg']).toBe('sg-a,sg-b');
  });

  it('a NON-STRING default is passed through untouched for every shape a parser can produce', async () => {
    // `['a,b','c']` is load-bearing: stringify-then-split would yield three elements.
    const parameters = await resolver.resolveParameters(
      templateWith({
        ArrayDefault: { Type: 'CommaDelimitedList', Default: ['a', 'b', 'c'] },
        CommaBearingArray: { Type: 'CommaDelimitedList', Default: ['a,b', 'c'] },
        NumericArray: { Type: 'List<Number>', Default: [80, 443] },
        BoolDefault: { Type: 'String', Default: true },
        NullDefault: { Type: 'String', Default: null },
      })
    );

    expect(parameters['ArrayDefault']).toEqual(['a', 'b', 'c']);
    expect(parameters['CommaBearingArray']).toEqual(['a,b', 'c']);
    expect(parameters['NumericArray']).toEqual([80, 443]);
    expect(parameters['BoolDefault']).toBe(true);
    expect(parameters['NullDefault']).toBeNull();
  });

  it('an EMPTY-STRING default still binds the declared shape', async () => {
    const parameters = await resolver.resolveParameters(
      templateWith({
        Empty: { Type: 'CommaDelimitedList', Default: '' },
        EmptyString: { Type: 'String', Default: '' },
      })
    );
    expect(parameters['Empty']).toEqual(['']);
    expect(parameters['EmptyString']).toBe('');
  });

  it('a user-supplied value still wins over a coerced default', async () => {
    const parameters = await resolver.resolveParameters(
      templateWith({ Azs: { Type: 'CommaDelimitedList', Default: 'a,b' } }),
      { Azs: 'x,y,z' }
    );
    expect(parameters['Azs']).toEqual(['x', 'y', 'z']);
  });
});

describe('resolveParameters: the SSM-resolved default path coerces by the INNER type (issue #2367)', () => {
  let resolver: IntrinsicFunctionResolver;

  beforeEach(() => {
    resolver = new IntrinsicFunctionResolver();
    mockSsmSend.mockReset();
  });

  /** SSM returns a `StringList` as one comma-separated string, never an array. */
  const STRINGLIST_WIRE_VALUE = 'subnet-a,subnet-b,subnet-c';

  it('binds a Value<List<String>> parameter as an ARRAY, not the raw comma-separated string', async () => {
    mockSsmSend.mockResolvedValue({ Parameter: { Value: STRINGLIST_WIRE_VALUE, Type: 'String' } });
    const template = templateWith(
      { Subnets: { Type: 'AWS::SSM::Parameter::Value<List<String>>', Default: '/app/subnets' } },
      { Bucket: { Type: 'AWS::S3::Bucket', Properties: { Tags: { Ref: 'Subnets' } } } }
    );

    const parameters = await resolver.resolveParameters(template);

    expect(mockSsmSend).toHaveBeenCalledTimes(1);
    expect(parameters['Subnets']).toEqual(['subnet-a', 'subnet-b', 'subnet-c']);
  });

  it('DISCRIMINATOR: Fn::Select over a Value<List<String>> parameter resolves instead of throwing', async () => {
    mockSsmSend.mockResolvedValue({ Parameter: { Value: STRINGLIST_WIRE_VALUE, Type: 'String' } });
    const template = templateWith(
      { Subnets: { Type: 'AWS::SSM::Parameter::Value<List<String>>', Default: '/app/subnets' } },
      { Bucket: { Type: 'AWS::S3::Bucket', Properties: { Tags: { Ref: 'Subnets' } } } }
    );
    const parameters = await resolver.resolveParameters(template);

    const selected = await resolver.resolve(
      { 'Fn::Select': ['2', { Ref: 'Subnets' }] },
      { template, parameters, resources: {}, region: 'us-east-1' } as never
    );

    expect(selected).toBe('subnet-c');
  });

  it('binds Value<CommaDelimitedList> and the Value<List<AWS::...>> forms as arrays too', async () => {
    for (const type of [
      'AWS::SSM::Parameter::Value<CommaDelimitedList>',
      'AWS::SSM::Parameter::Value<List<AWS::EC2::Subnet::Id>>',
      'AWS::SSM::Parameter::Value<List<AWS::EC2::KeyPair::KeyName>>',
    ]) {
      mockSsmSend.mockReset();
      mockSsmSend.mockResolvedValue({ Parameter: { Value: STRINGLIST_WIRE_VALUE, Type: 'String' } });
      const parameters = await resolver.resolveParameters(
        templateWith(
          { P: { Type: type, Default: '/app/list' } },
          { Bucket: { Type: 'AWS::S3::Bucket', Properties: { Tags: { Ref: 'P' } } } }
        )
      );
      expect(parameters['P'], type).toEqual(['subnet-a', 'subnet-b', 'subnet-c']);
    }
  });

  it('leaves the SCALAR Value<...> forms as the resolved string', async () => {
    for (const type of [
      'AWS::SSM::Parameter::Value<String>',
      'AWS::SSM::Parameter::Value<AWS::EC2::Image::Id>',
    ]) {
      mockSsmSend.mockReset();
      mockSsmSend.mockResolvedValue({ Parameter: { Value: 'ami-0ff8a91507f77f867', Type: 'String' } });
      const parameters = await resolver.resolveParameters(
        templateWith(
          { P: { Type: type, Default: '/app/ami' } },
          { Bucket: { Type: 'AWS::S3::Bucket', Properties: { Tags: { Ref: 'P' } } } }
        )
      );
      expect(parameters['P'], type).toBe('ami-0ff8a91507f77f867');
    }
  });

  it('the DEFAULT is still ONE Parameter Store key: exactly one GetParameter, never split', async () => {
    mockSsmSend.mockResolvedValue({ Parameter: { Value: STRINGLIST_WIRE_VALUE, Type: 'String' } });
    const parameters = await resolver.resolveParameters(
      templateWith(
        {
          Subnets: {
            Type: 'AWS::SSM::Parameter::Value<List<String>>',
            Default: '/app/subnets',
          },
        },
        { Bucket: { Type: 'AWS::S3::Bucket', Properties: { Tags: { Ref: 'Subnets' } } } }
      )
    );

    expect(mockSsmSend).toHaveBeenCalledTimes(1);
    const sent = mockSsmSend.mock.calls[0]![0] as { input: { Name: string } };
    expect(sent.input.Name).toBe('/app/subnets');
    expect(parameters['Subnets']).toEqual(['subnet-a', 'subnet-b', 'subnet-c']);
  });

  it('the issue #1002 BootstrapVersion carve-out is untouched: no GetParameter, no binding', async () => {
    mockSsmSend.mockResolvedValue({ Parameter: { Value: '20', Type: 'String' } });
    const parameters = await resolver.resolveParameters(
      templateWith({
        BootstrapVersion: {
          Type: 'AWS::SSM::Parameter::Value<String>',
          Default: '/cdk-bootstrap/hnb659fds/version',
        },
      })
    );

    expect(mockSsmSend).not.toHaveBeenCalled();
    expect(parameters).not.toHaveProperty('BootstrapVersion');
  });

  it('a USER-SUPPLIED key is read whole, and the value it names is split by the INNER type', async () => {
    // The comma in the user value is deliberate: a leaked inner-type peel would split the key.
    mockSsmSend.mockResolvedValue({ Parameter: { Value: 'subnet-1, subnet-2', Type: 'StringList' } });
    const parameters = await resolver.resolveParameters(
      templateWith(
        {
          Subnets: {
            Type: 'AWS::SSM::Parameter::Value<List<String>>',
            Default: '/app/subnets',
          },
        },
        { Bucket: { Type: 'AWS::S3::Bucket', Properties: { Tags: { Ref: 'Subnets' } } } }
      ),
      { Subnets: '/app/a,/app/b' }
    );

    expect(mockSsmSend).toHaveBeenCalledTimes(1);
    expect(mockSsmSend.mock.calls[0]![0].input).toEqual({ Name: '/app/a,/app/b' });
    expect(parameters['Subnets']).toEqual(['subnet-1', 'subnet-2']);
  });

  it('a GetParameter response carrying no Value binds the empty-string coercion, not undefined', async () => {
    mockSsmSend.mockResolvedValue({ Parameter: { Type: 'String' } });
    const listParams = await resolver.resolveParameters(
      templateWith(
        { P: { Type: 'AWS::SSM::Parameter::Value<List<String>>', Default: '/app/x' } },
        { Bucket: { Type: 'AWS::S3::Bucket', Properties: { Tags: { Ref: 'P' } } } }
      )
    );
    expect(listParams['P']).toEqual(['']);

    mockSsmSend.mockReset();
    mockSsmSend.mockResolvedValue({ Parameter: { Type: 'String' } });
    const scalarParams = await resolver.resolveParameters(
      templateWith(
        { P: { Type: 'AWS::SSM::Parameter::Value<String>', Default: '/app/x' } },
        { Bucket: { Type: 'AWS::S3::Bucket', Properties: { Tags: { Ref: 'P' } } } }
      )
    );
    expect(scalarParams['P']).toBe('');
  });

  it('an unreferenced Value<List<String>> parameter is skipped too — the widening did not narrow the skip', async () => {
    mockSsmSend.mockResolvedValue({ Parameter: { Value: STRINGLIST_WIRE_VALUE, Type: 'String' } });
    const parameters = await resolver.resolveParameters(
      templateWith({
        UnusedSubnets: {
          Type: 'AWS::SSM::Parameter::Value<List<String>>',
          Default: '/app/subnets',
        },
      })
    );

    expect(mockSsmSend).not.toHaveBeenCalled();
    expect(parameters).not.toHaveProperty('UnusedSubnets');
  });

  it('a malformed AWS::SSM::Parameter::Value spelling keeps the resolved string (DOCUMENTS intent; not a fence)', async () => {
    mockSsmSend.mockResolvedValue({ Parameter: { Value: 'a,b', Type: 'String' } });
    for (const type of ['AWS::SSM::Parameter::Value', 'AWS::SSM::Parameter::Value<>']) {
      mockSsmSend.mockClear();
      const parameters = await resolver.resolveParameters(
        templateWith(
          { P: { Type: type, Default: '/app/x' } },
          { Bucket: { Type: 'AWS::S3::Bucket', Properties: { Tags: { Ref: 'P' } } } }
        )
      );
      expect(parameters['P'], type).toBe('a,b');
    }
  });
});
