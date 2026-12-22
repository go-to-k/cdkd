import { describe, expect, it } from 'vite-plus/test';
import { compareDriftReadback } from '../../../src/cli/commands/drift/compare.js';
import type { DriftOutcome, DriftedOutcome } from '../../../src/cli/commands/drift/outcome.js';
import { withheldAcceptRefusal } from '../../../src/cli/commands/drift/withheld-members.js';
import { buildReadCurrentStateContext } from '../../../src/deployment/read-current-state-context.js';
import { withoutUnexplainedMembers } from '../../../src/provisioning/sibling-owned-members/unexplained-members.js';
import type { ResourceState } from '../../../src/types/state.js';
import { CASES, PARENT, put } from '../provisioning/_redacted-sibling-cases.js';

/**
 * go-to-k/cdkd#8941: while the stack that may have written a member is unreadable, `cdkd drift`
 * says that the key differs, and neither shows the member nor lets `--accept` record it.
 */

type Bag = Record<string, unknown>;
const quiet = { info: () => {}, warn: () => {}, debug: () => {} } as never;

async function compare(pair: string, baseline: 'recorded' | 'none', unreadable: string[]) {
  const [, parentType, key] = pair.split('|') as [string, string, string];
  const c = CASES[pair]!;
  const secret = c.secret ?? 'SECRET-VALUE';
  const member = c.live(secret);
  const whole = c.stranger === undefined;
  // A key the sibling owns whole differs only from a recorded value.
  const before = put(key, whole ? c.live(c.oldSecret ?? 'SECRET-OLD') : [c.stranger]);
  const aws = { Other: 'live', ...put(key, whole ? member : [c.stranger, member]) };
  const resource = {
    physicalId: c.parentId ?? PARENT,
    resourceType: parentType,
    properties: { ...c.parentProperties, ...(baseline === 'none' && { Other: 'declared' }) },
    ...(baseline === 'recorded' && { observedProperties: { Other: 'recorded', ...before } }),
    attributes: {},
    dependencies: [],
    provisionedBy: 'cc-api',
  } as unknown as ResourceState;
  const outcomes: DriftOutcome[] = [];
  await compareDriftReadback({
    region: 'us-east-1',
    resolvePrincipalUniqueId: async () => undefined,
    outcomes,
    logger: quiet,
    secretResolvers: {} as never,
    producerRegions: { regions: [] } as never,
    stackSecretNames: new Map(),
    resource,
    logicalId: 'Parent',
    provider: {} as never,
    secrets: new Map(),
    printing: new Map(),
    aws: aws as Bag,
    readContext: buildReadCurrentStateContext({ resources: { Parent: resource } }, 'Parent'),
    unreadableWriterStacks: unreadable,
  });
  const [outcome] = outcomes as DriftedOutcome[];
  expect(outcome?.kind).toBe('drifted');
  const changes = outcome!.changes;
  const other = changes.filter((change) => change.path === 'Other');
  const onKey = changes.filter((change) => change.path !== 'Other');
  return { key, secret, outcome: outcome!, other, onKey, member };
}

const pairs = Object.keys(CASES);

describe('a member no record explains, while a stack is unreadable', () => {
  it.each(pairs)('is reported and not shown: %s', async (pair) => {
    const { secret, outcome, onKey, other } = await compare(pair, 'recorded', ['Theirs']);
    expect(JSON.stringify(outcome.changes)).not.toContain(secret);
    expect(JSON.stringify(outcome.changes)).not.toContain('SECRET-OLD');
    // Some keys are compared only once declared or recorded in another way; none is a leak.
    for (const change of onKey) {
      const refusal = withheldAcceptRefusal(change, outcome.withheld);
      expect(refusal).toContain('Theirs could not be read');
      expect(refusal).toContain('cdkd state show');
      expect(refusal).not.toContain(secret);
    }
    expect(other).toEqual([{ path: 'Other', stateValue: 'recorded', awsValue: 'live' }]);
    expect(withheldAcceptRefusal(other[0]!, outcome.withheld)).toBeUndefined();
  });

  it.each(pairs)('is not in the baseline --accept starts: %s', async (pair) => {
    const { secret, outcome } = await compare(pair, 'none', ['Theirs']);
    const seed = withoutUnexplainedMembers(outcome.awsProperties, outcome.withheld!.keys);
    expect(JSON.stringify(outcome.awsProperties)).toContain(secret);
    expect(JSON.stringify(seed)).not.toContain(secret);
    expect(seed['Other']).toBe('live');
  });

  it('is reported on most keys, so the test above compares something', async () => {
    let compared = 0;
    for (const pair of pairs) {
      if ((await compare(pair, 'recorded', ['Theirs'])).onKey.length > 0) compared++;
    }
    expect(compared).toBeGreaterThan(pairs.length / 2);
  });

  it('is shown when every stack is readable', async () => {
    const pair = 'AWS::SNS::Subscription|AWS::SNS::Topic|Subscription';
    const { onKey, outcome, secret } = await compare(pair, 'recorded', []);
    expect(JSON.stringify(onKey)).toContain(secret);
    expect(outcome.withheld).toBeUndefined();
  });
});
