import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockSend = vi.fn();
const mockEc2Send = vi.fn();

vi.mock('@aws-sdk/client-ec2', async () => {
  const actual = await vi.importActual<typeof import('@aws-sdk/client-ec2')>('@aws-sdk/client-ec2');
  return {
    ...actual,
    EC2Client: vi.fn(() => ({
      send: mockEc2Send,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

vi.mock('@aws-sdk/client-auto-scaling', async () => {
  const actual =
    await vi.importActual<typeof import('@aws-sdk/client-auto-scaling')>(
      '@aws-sdk/client-auto-scaling'
    );
  return {
    ...actual,
    AutoScalingClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

const warned: string[] = [];
const debugged: string[] = [];

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn((message: string) => {
      debugged.push(message);
    }),
    info: vi.fn(),
    warn: vi.fn((message: string) => {
      warned.push(message);
    }),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) { return this; }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

import { ASGProvider } from '../../../src/provisioning/providers/asg-provider.js';
import {
  createSecretMasker,
  SECRET_MASK,
  type RecordedSecretValues,
} from '../../../src/deployment/secret-redaction.js';

const SECRET_TG_ARN =
  'arn:aws:elasticloadbalancing:us-east-1:0:targetgroup/issue1997-asg-tg-plaintext/abc';
const SECRET_EXPR = '{{resolve:secretsmanager:asg/tg:SecretString:v::}}';

function secretBag(): RecordedSecretValues {
  return new Map([[SECRET_TG_ARN, SECRET_EXPR]]);
}

const log = (): string => warned.join('\n');

function primeNonConvergingUpdate(): void {
  mockSend.mockImplementation((command: { constructor: { name: string } }) => {
    if (command.constructor.name === 'DescribeAutoScalingGroupsCommand') {
      return Promise.resolve({ AutoScalingGroups: [{ TargetGroupARNs: [] }] });
    }
    return Promise.resolve({});
  });
}

describe('ASGProvider - resolved secrets in the TargetGroupARNs convergence warning (issue #1997)', () => {
  let provider: ASGProvider;
  let now: number;

  beforeEach(() => {
    vi.clearAllMocks();
    warned.length = 0;
    debugged.length = 0;
    provider = new ASGProvider();
    now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => {
      // 20s per read runs the loop body exactly once before the 30s deadline; a first-read jump
      // past it would skip the body.
      const t = now;
      now += 20_000;
      return t;
    });
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void) => {
      fn();
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout);
  });

  async function runUpdate(context?: Parameters<ASGProvider['update']>[5]): Promise<void> {
    primeNonConvergingUpdate();
    await provider.update(
      'MyAsg',
      'issue1997-asg',
      'AWS::AutoScaling::AutoScalingGroup',
      { TargetGroupARNs: [SECRET_TG_ARN] },
      { TargetGroupARNs: [] },
      context
    );
  }

  it('masks a resolved secret in the expected TargetGroupARNs set', async () => {
    await runUpdate({ maskSecrets: createSecretMasker(secretBag()) });

    expect(log()).toContain('did not converge');
    expect(log()).not.toContain(SECRET_TG_ARN);
    expect(log()).toContain(SECRET_MASK);
  });

  it('masks a secret that JSON escaping would otherwise hide', async () => {
    const ESCAPED = 'arn:aws:x:::tg/a"b-issue1997-asg-escaped';
    const bag: RecordedSecretValues = new Map([
      [ESCAPED, '{{resolve:secretsmanager:asg/doc:SecretString:v::}}'],
    ]);

    primeNonConvergingUpdate();
    await provider.update(
      'MyAsg',
      'issue1997-asg',
      'AWS::AutoScaling::AutoScalingGroup',
      { TargetGroupARNs: [ESCAPED] },
      { TargetGroupARNs: [] },
      { maskSecrets: createSecretMasker(bag) }
    );

    expect(log()).toContain('did not converge');
    expect(log()).not.toContain(ESCAPED);
    expect(log()).not.toContain(JSON.stringify(ESCAPED).slice(1, -1));
    expect(log()).toContain(SECRET_MASK);
  });

  it('masks a SHORT secret, which only the value-level pass can reach', async () => {
    const SHORT = 'jd4';
    const bag: RecordedSecretValues = new Map([
      [SHORT, '{{resolve:secretsmanager:asg/pin:SecretString:v::}}'],
    ]);

    primeNonConvergingUpdate();
    await provider.update(
      'MyAsg',
      'issue1997-asg',
      'AWS::AutoScaling::AutoScalingGroup',
      { TargetGroupARNs: [SHORT] },
      { TargetGroupARNs: [] },
      { maskSecrets: createSecretMasker(bag) }
    );

    expect(log()).toContain('did not converge');
    // Asserted quoted so three characters cannot match inside another word.
    expect(log()).not.toContain(`"${SHORT}"`);
    expect(log()).toContain(`"${SECRET_MASK}"`);
  });

  it('leaves the warning unmasked when the caller passes no context', async () => {
    await runUpdate();

    expect(log()).toContain('did not converge');
    expect(log()).toContain(SECRET_TG_ARN);
    expect(log()).not.toContain(SECRET_MASK);
  });

  it('does not mangle a non-secret ARN when a masker IS supplied', async () => {
    const PUBLIC_ARN = 'arn:aws:elasticloadbalancing:us-east-1:0:targetgroup/plain-public-tg/abc';

    primeNonConvergingUpdate();
    await provider.update(
      'MyAsg',
      'issue1997-asg',
      'AWS::AutoScaling::AutoScalingGroup',
      { TargetGroupARNs: [PUBLIC_ARN] },
      { TargetGroupARNs: [] },
      { maskSecrets: createSecretMasker(secretBag()) }
    );

    expect(log()).toContain(PUBLIC_ARN);
    expect(log()).not.toContain(SECRET_MASK);
  });

  it('does not throw for a context that carries no masker', async () => {
    primeNonConvergingUpdate();
    await expect(
      provider.update(
        'MyAsg',
        'issue1997-asg',
        'AWS::AutoScaling::AutoScalingGroup',
        { TargetGroupARNs: [SECRET_TG_ARN] },
        { TargetGroupARNs: [] },
        { desiredFromAwsReadback: true }
      )
    ).resolves.toBeDefined();
    expect(log()).toContain('did not converge');
  });

  it('masks a resolved secret in the ASG name, which only the sink covers', async () => {
    const SECRET_NAME = 'issue1997-asg-name-plaintext';
    const bag: RecordedSecretValues = new Map([
      [SECRET_NAME, '{{resolve:secretsmanager:asg/name:SecretString:v::}}'],
    ]);

    primeNonConvergingUpdate();
    await provider.update(
      'MyAsg',
      SECRET_NAME,
      'AWS::AutoScaling::AutoScalingGroup',
      // Keep this ARN non-secret, so that only the sink's mask can cover the secret ASG name.
      { TargetGroupARNs: ['arn:aws:elasticloadbalancing:us-east-1:0:targetgroup/public/abc'] },
      { TargetGroupARNs: [] },
      { maskSecrets: createSecretMasker(bag) }
    );

    expect(log()).toContain('did not converge');
    expect(log()).not.toContain(SECRET_NAME);
    expect(log()).toContain(SECRET_MASK);
  });

  it('masks a resolved secret quoted back inside a transient poll error', async () => {
    const SECRET_IN_ERROR = 'issue1997-asg-error-plaintext';
    const bag: RecordedSecretValues = new Map([
      [SECRET_IN_ERROR, '{{resolve:secretsmanager:asg/err:SecretString:v::}}'],
    ]);

    let describes = 0;
    mockSend.mockImplementation((command: { constructor: { name: string } }) => {
      if (command.constructor.name === 'DescribeAutoScalingGroupsCommand') {
        describes += 1;
        if (describes === 1) {
          return Promise.reject(new Error(`Throttled while reading ${SECRET_IN_ERROR}`));
        }
        return Promise.resolve({ AutoScalingGroups: [{ TargetGroupARNs: [] }] });
      }
      return Promise.resolve({});
    });

    await provider.update(
      'MyAsg',
      'issue1997-asg',
      'AWS::AutoScaling::AutoScalingGroup',
      { TargetGroupARNs: [SECRET_TG_ARN] },
      { TargetGroupARNs: [] },
      { maskSecrets: createSecretMasker(bag) }
    );

    const debugLog = debugged.join('\n');
    expect(debugLog).toContain('transient error, retrying');
    expect(debugLog).not.toContain(SECRET_IN_ERROR);
    expect(debugLog).toContain(SECRET_MASK);
  });

  describe('create path', () => {
    const CREATE_PROPS = (name: string): Record<string, unknown> => ({
      AutoScalingGroupName: name,
      MinSize: '1',
      MaxSize: '1',
      LaunchTemplate: { LaunchTemplateId: 'lt-issue1997', Version: '1' },
      AvailabilityZones: ['us-east-1a'],
    });

    beforeEach(() => {
      mockSend.mockResolvedValue({});
      mockEc2Send.mockResolvedValue({});
    });

    it('masks a DECLARED AutoScalingGroupName in the create debug line', async () => {
      const SECRET_NAME = 'issue1997-asg-declared-name';
      const bag: RecordedSecretValues = new Map([
        [SECRET_NAME, '{{resolve:secretsmanager:asg/create:SecretString:v::}}'],
      ]);

      await provider.create(
        'MyAsg',
        'AWS::AutoScaling::AutoScalingGroup',
        CREATE_PROPS(SECRET_NAME),
        { maskSecrets: createSecretMasker(bag) }
      );

      const debugLog = debugged.join('\n');
      expect(debugLog).toContain('Creating AutoScalingGroup');
      expect(debugLog).not.toContain(SECRET_NAME);
      expect(debugLog).toContain(SECRET_MASK);
    });

    it('masks a SHORT declared name, which only the value-level pass can reach', async () => {
      const SHORT = 'ag2';
      const bag: RecordedSecretValues = new Map([
        [SHORT, '{{resolve:secretsmanager:asg/shortname:SecretString:v::}}'],
      ]);

      await provider.create('MyAsg', 'AWS::AutoScaling::AutoScalingGroup', CREATE_PROPS(SHORT), {
        maskSecrets: createSecretMasker(bag),
      });

      const debugLog = debugged.join('\n');
      expect(debugLog).toContain('Creating AutoScalingGroup');
      expect(debugLog).not.toContain(`: ${SHORT}`);
      expect(debugLog).toContain(`: ${SECRET_MASK}`);
    });

    it('leaves the create debug line unmasked when no context is passed', async () => {
      const NAME = 'issue1997-asg-declared-name';
      await provider.create('MyAsg', 'AWS::AutoScaling::AutoScalingGroup', CREATE_PROPS(NAME));

      const debugLog = debugged.join('\n');
      expect(debugLog).toContain('Creating AutoScalingGroup');
      expect(debugLog).toContain(NAME);
      expect(debugLog).not.toContain(SECRET_MASK);
    });

    it('emits no warning on the create path', async () => {
      await provider.create(
        'MyAsg',
        'AWS::AutoScaling::AutoScalingGroup',
        CREATE_PROPS('issue1997-asg')
      );

      expect(warned).toEqual([]);
    });
  });
});
