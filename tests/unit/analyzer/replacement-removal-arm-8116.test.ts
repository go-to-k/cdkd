import { describe, it, expect, vi } from 'vite-plus/test';

// go-to-k/cdkd#8116: removing an `AWS::ElastiCache::ReplicationGroup`'s
// write-only `AuthToken` is a REPLACEMENT under CloudFormation (it fails the
// update on a named group), while a changed token rotates in place (#7083).
// cdkd planned the removal in place, and Cloud Control kept the token.

vi.mock('../../../src/utils/logger.js', () => {
  const noop = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { getLogger: () => ({ ...noop, child: () => noop }) };
});

vi.mock('../../../src/provisioning/create-only-properties.js', async () => {
  const actual = await vi.importActual<
    typeof import('../../../src/provisioning/create-only-properties.js')
  >('../../../src/provisioning/create-only-properties.js');
  const { CREATE_ONLY_PATHS_SNAPSHOT } = await vi.importActual<
    typeof import('../../../src/provisioning/create-only-snapshot.generated.js')
  >('../../../src/provisioning/create-only-snapshot.generated.js');
  return {
    ...actual,
    getCreateOnlyPropertyPaths: async (type: string) =>
      actual.withSpecReplacementPaths(type, CREATE_ONLY_PATHS_SNAPSHOT.get(type) ?? []),
  };
});

import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { MEASURED_REMOVAL_REPLACEMENTS } from '../../../src/analyzer/replacement-rules/removal-arm.js';
import { CC_TOP_LEVEL_REMOVALS } from '../../../src/provisioning/cc-top-level-removals.js';
import type { StackState } from '../../../src/types/state.js';

type Bag = Record<string, unknown>;

const TYPE = 'AWS::ElastiCache::ReplicationGroup';
const BASE: Bag = {
  ReplicationGroupDescription: 'd',
  Engine: 'redis',
  CacheNodeType: 'cache.t3.micro',
  NumCacheClusters: 1,
  TransitEncryptionEnabled: true,
};
const REF = '{{resolve:secretsmanager:auth-token-8116:SecretString:::}}';

async function authTokenChange(
  before: Bag,
  after: Bag
): Promise<{ requiresReplacement: boolean } | undefined> {
  const state: StackState = {
    version: 1,
    stackName: 'AuthToken8116',
    resources: { R: { physicalId: 'rg-1', resourceType: TYPE, properties: before, attributes: {} } },
    outputs: {},
    lastModified: 0,
  };
  const changes = await new DiffCalculator().calculateDiff(state, {
    Resources: { R: { Type: TYPE, Properties: after } },
  });
  return changes.get('R')?.propertyChanges?.find((c) => c.path === 'AuthToken');
}

describe('ElastiCache ReplicationGroup AuthToken removal (go-to-k/cdkd#8116)', () => {
  it('is a measured removal replacement', () => {
    const row = MEASURED_REMOVAL_REPLACEMENTS.get(`${TYPE}#AuthToken`);
    expect(row?.refs).toEqual(expect.arrayContaining([8081, 8116]));
  });

  it('replaces on a removal, from a literal, a dynamic reference or a masked record', async () => {
    for (const old of ['0123456789abcdef0123', REF, '***']) {
      const pc = await authTokenChange({ ...BASE, AuthToken: old }, { ...BASE });
      expect(pc?.requiresReplacement, String(old.length)).toBe(true);
    }
  });

  it('stays in place on a changed token, and on an added one', async () => {
    const changed = await authTokenChange(
      { ...BASE, AuthToken: '0123456789abcdef0123' },
      { ...BASE, AuthToken: 'fedcba98765432100123' }
    );
    expect(changed?.requiresReplacement).toBe(false);
    const added = await authTokenChange({ ...BASE }, { ...BASE, AuthToken: REF });
    expect(added?.requiresReplacement).toBe(false);
  });
});

describe('measured removal replacements against the Cloud Control removal ledger (#8040)', () => {
  // A ledger row measured CloudFormation keeping or resetting the property in
  // place on its removal; a measured-replace row says CloudFormation replaces.
  // Both cannot hold for one (type, property), unless the template chooses which:
  // an SSM document is replaced under UpdateMethod Replace and versioned in
  // place under NewVersion, where the ledger row was measured (go-to-k/cdkd#8876).
  const CHOSEN_BY_TEMPLATE = new Set(['AWS::SSM::Document#VersionName']);
  it('no measured-replace row is also measured reset or kept in place', () => {
    const contradictions: string[] = [];
    let compared = 0;
    for (const row of MEASURED_REMOVAL_REPLACEMENTS.keys()) {
      const [type, path] = row.split('#') as [string, string];
      if (path.includes('.') || CHOSEN_BY_TEMPLATE.has(row)) continue;
      compared++;
      const verdict = CC_TOP_LEVEL_REMOVALS.get(type)?.[path]?.verdict;
      if (verdict === 'reset' || verdict === 'kept-cfn-parity') contradictions.push(`${row}: ${verdict}`);
    }
    expect(compared).toBeGreaterThan(15);
    expect(contradictions).toEqual([]);
  });
});
