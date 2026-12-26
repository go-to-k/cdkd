/**
 * go-to-k/cdkd#9403: an IAM role or managed policy whose name comes from a secret shorter than
 * BASE_MASKER_SUBSTRING_FLOOR, replaced inside its provider's own `update()`. The desired name
 * arrives resolved and the recorded one may too; neither may print on any line the update emits.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const { lines, send } = vi.hoisted(() => ({
  lines: [] as string[],
  // What IAM answers each create: the provider's own create() runs, and prints the new name.
  send: vi.fn(async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
    const name = command.constructor.name;
    if (name === 'CreateRoleCommand') {
      const roleName = String(command.input['RoleName']);
      return { Role: { RoleName: roleName, RoleId: 'AROANEW', Arn: `arn:aws:iam::123456789012:role/${roleName}` } };
    }
    if (name === 'CreatePolicyCommand') {
      const policyName = String(command.input['PolicyName']);
      return { Policy: { PolicyName: policyName, PolicyId: 'ANPANEW', Arn: `arn:aws:iam::123456789012:policy/${policyName}` } };
    }
    return {};
  }),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    iam: { send, config: { region: () => Promise.resolve('us-east-1') } },
  }),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const sink = vi.fn((message: unknown) => {
    lines.push(String(message));
  });
  const childLogger = {
    debug: sink,
    info: sink,
    warn: sink,
    error: sink,
    child: () => childLogger,
  };
  return { getLogger: () => childLogger };
});

import { IAMRoleProvider } from '../../../src/provisioning/providers/iam-role-provider.js';
import { IAMManagedPolicyProvider } from '../../../src/provisioning/providers/iam-managed-policy-provider.js';
import { createSecretMasker } from '../../../src/deployment/secret-redaction.js';
import { withCurrentResourceSecrets } from '../../../src/deployment/resource-secrets-scope.js';
import type { ResourceProvider } from '../../../src/types/resource.js';

const REF = '{{resolve:secretsmanager:iu-name:SecretString:::}}';

interface Row {
  name: string;
  provider: () => ResourceProvider;
  type: string;
  key: string;
  physicalId: (name: string) => string;
  extra: Record<string, unknown>;
}

const ROWS: Row[] = [
  {
    name: 'IAM role',
    provider: () => new IAMRoleProvider(),
    type: 'AWS::IAM::Role',
    key: 'RoleName',
    physicalId: (name) => name,
    extra: { AssumeRolePolicyDocument: { Statement: [] } },
  },
  {
    name: 'IAM managed policy',
    provider: () => new IAMManagedPolicyProvider(),
    type: 'AWS::IAM::ManagedPolicy',
    key: 'ManagedPolicyName',
    physicalId: (name) => `arn:aws:iam::123456789012:policy/${name}`,
    extra: { PolicyDocument: { Statement: [] } },
  },
];


describe('a sub-floor secret in a name the provider replaces inside update() stays masked (#9403)', () => {
  beforeEach(() => {
    lines.length = 0;
  });

  for (const row of ROWS) {
    // State keeps the recorded name as the reference; this deploy resolved only the new value.
    it(`${row.name}: the old name behind the reference, the new one resolved`, async () => {
        const [oldName, newName] = ['role-v1', 'role-v2'];
        const bag = new Map([['v2', REF]]);
        const previousName = () => `role-${REF}`;
        const provider = row.provider() as ResourceProvider & Record<string, unknown>;
        const methods = provider as unknown as Record<string, (...a: unknown[]) => unknown>;
        vi.spyOn(methods, 'delete').mockResolvedValue(undefined);
        const result = await withCurrentResourceSecrets(bag, () =>
          provider.update(
            'Res',
            row.physicalId(oldName),
            row.type,
            { [row.key]: newName, ...row.extra },
            { [row.key]: previousName(), ...row.extra },
            { maskSecrets: createSecretMasker(bag) }
          )
        );
        expect(result.wasReplaced).toBe(true);
        expect(result.physicalId).toContain(newName);
        const transcript = lines.join('\n');
        expect(transcript).toMatch(/changed, replacing/);
        expect(transcript).toMatch(/Created IAM (role|managed policy): \S*\*\*\*/);
        expect(transcript).not.toContain(newName);
        expect(transcript).not.toContain(oldName);
      });
  }
});
