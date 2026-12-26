/**
 * go-to-k/cdkd#9403: an IAM role or managed policy whose name comes from a secret shorter than
 * BASE_MASKER_SUBSTRING_FLOOR, replaced inside its provider's own `update()`. The desired name
 * arrives resolved and the recorded one may too; neither may print on any line the update emits.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const { lines } = vi.hoisted(() => ({ lines: [] as string[] }));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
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

/** The recorded side as state holds it: the reference, or a name an older record keeps resolved. */
const RECORDED: Array<[string, (oldName: string) => string]> = [
  ['a reference', () => `role-${REF}`],
  ['resolved', (oldName) => oldName],
];

describe('a sub-floor secret in a name the provider replaces inside update() stays masked (#9403)', () => {
  beforeEach(() => {
    lines.length = 0;
  });

  for (const row of ROWS) {
    for (const [recorded, previousName] of RECORDED) {
      it(`${row.name}, recorded side ${recorded}`, async () => {
        const [oldSecret, newSecret] = ['v1', 'v2'];
        const [oldName, newName] = [`role-${oldSecret}`, `role-${newSecret}`];
        // This deploy resolved the new value; a recorded name kept resolved needs its old one too.
        const bag = new Map([[newSecret, REF]]);
        if (recorded === 'resolved') bag.set(oldSecret, REF);
        const provider = row.provider() as ResourceProvider & Record<string, unknown>;
        const methods = provider as unknown as Record<string, (...a: unknown[]) => unknown>;
        vi.spyOn(methods, 'create').mockResolvedValue({
          physicalId: row.physicalId(newName),
          attributes: {},
        });
        vi.spyOn(methods, 'delete').mockResolvedValue(undefined);
        const result = await withCurrentResourceSecrets(bag, () =>
          provider.update(
            'Res',
            row.physicalId(oldName),
            row.type,
            { [row.key]: newName, ...row.extra },
            { [row.key]: previousName(oldName), ...row.extra },
            { maskSecrets: createSecretMasker(bag) }
          )
        );
        expect(result.wasReplaced).toBe(true);
        const transcript = lines.join('\n');
        expect(transcript).toMatch(/changed, replacing/);
        expect(transcript).not.toContain(newName);
        expect(transcript).not.toContain(oldName);
      });
    }
  }
});
