import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  IntrinsicFunctionResolver,
  type ResolverContext,
  resetAccountInfoCache,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import { exportNameSecretExposure } from '../../../src/deployment/outputs-export-alias.js';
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

const mockSecretsManagerSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
    ec2: { send: vi.fn().mockResolvedValue({ AvailabilityZones: [] }) },
    secretsManager: { send: mockSecretsManagerSend },
    ssm: { send: vi.fn() },
  }),
}));

describe('Fn::Sub Export.Name spelling the secret full-width (issue #4001)', () => {
  const SECRET_EXPR = '{{resolve:secretsmanager:prod/app:SecretString:password}}';
  const HEAD = 'hunter2';
  const TAIL = 'secret-pass';
  const PLAINTEXT = `${HEAD}${TAIL}`;
  const WIDE_TAIL = TAIL.replace(/[!-~]/g, (c) =>
    String.fromCharCode(c.charCodeAt(0) + 0xfee0)
  );
  const template: CloudFormationTemplate = { Resources: {} };

  function context(recorded: Map<string, string>): ResolverContext {
    return { template, resources: {}, recordedSecretValues: recorded };
  }

  beforeEach(() => {
    resetAccountInfoCache();
    mockSecretsManagerSend.mockReset();
    mockSecretsManagerSend.mockResolvedValue({
      SecretString: JSON.stringify({ password: PLAINTEXT }),
    });
  });

  it('resolves with the full-width tail intact, and the export-name refusal refuses the alias', async () => {
    const resolver = new IntrinsicFunctionResolver();

    const recordedThisPass = new Map<string, string>();
    expect(await resolver.resolve(SECRET_EXPR, context(recordedThisPass))).toBe(PLAINTEXT);
    expect(recordedThisPass.get(PLAINTEXT)).toBe(SECRET_EXPR);

    // The name pass needs its own map, as in the engine, so only containment can refuse it.
    const nameSecrets = new Map<string, string>();
    const name = await resolver.resolve(
      { 'Fn::Sub': ['x-${Head}${Wide}', { Head: HEAD, Wide: WIDE_TAIL }] },
      context(nameSecrets)
    );
    expect(name).toBe(`x-${HEAD}${WIDE_TAIL}`);
    expect(nameSecrets.size).toBe(0);
    expect(String(name)).not.toContain(PLAINTEXT);

    expect(exportNameSecretExposure(String(name), nameSecrets, recordedThisPass)).toEqual(
      new Map([[PLAINTEXT, SECRET_EXPR]])
    );
  });
});
