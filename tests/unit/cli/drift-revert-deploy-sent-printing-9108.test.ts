/**
 * go-to-k/cdkd#9108: the deploy-sent guard runs the provider's pair canonicalizer, which may log, so
 * `drift --revert` runs it with the outcome's printing bag bound, as detection does: the logger's
 * sink masks with every bound bag.
 */
import { describe, it, expect } from 'vite-plus/test';
import { refuseUnappliedMarkChanges } from '../../../src/cli/commands/drift/revert-unapplied-mark.js';
import { boundPrintingBags } from '../../../src/deployment/resource-secrets-scope.js';
import type { DriftedOutcome, StackDriftReport } from '../../../src/cli/commands/drift/outcome.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

const TYPE = 'Custom::Unmodelled';

function setup(printing: Map<string, string> | undefined): {
  reports: StackDriftReport[];
  provider: ResourceProvider;
  seen: unknown[][];
  secrets: Map<string, string>;
} {
  const secrets = new Map([['resolved-secret', '{{resolve:ssm:/p}}']]);
  const record: ResourceState = {
    physicalId: 'r',
    resourceType: TYPE,
    properties: { A: 'x' },
    observedProperties: { A: 'y' },
  };
  const outcome = {
    kind: 'drifted',
    logicalId: 'R',
    resourceType: TYPE,
    changes: [{ path: 'A', keys: ['A'], stateValue: 'y', awsValue: 'x' }],
    awsProperties: { A: 'x' },
    secrets,
    ...(printing && { printingNeedles: printing }),
    maskedPaths: new Set(),
    uncertifiedPaths: [],
    secretsIncomplete: false,
    notComparedCause: undefined,
  } as unknown as DriftedOutcome;
  const seen: unknown[][] = [];
  const provider = {
    canonicalizeDriftPair: async (_t: string, baseline: unknown, aws: unknown) => {
      seen.push([...boundPrintingBags()]);
      return { baseline, aws };
    },
  } as unknown as ResourceProvider;
  const reports = [
    {
      stackName: 'S',
      region: 'us-east-1',
      state: { resources: { R: record } },
      outcomes: [outcome],
    } as unknown as StackDriftReport,
  ];
  return { reports, provider, seen, secrets };
}

describe('the deploy-sent guard binds the printing bag around the canonicalizer (go-to-k/cdkd#9108)', () => {
  it.each([
    ['its printing needles', new Map([['needle', '{{resolve:ssm:/n}}']])],
    ['its secrets when it has no printing needles', undefined],
  ])('binds %s', async (_what, printing) => {
    const { reports, provider, seen, secrets } = setup(printing);
    const refusals = await refuseUnappliedMarkChanges(reports, () => ({
      registry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) } as never,
    }));
    expect([...refusals.values()].map((r) => r.keys)).toEqual([['A']]);
    expect(seen.length).toBeGreaterThan(0);
    for (const bags of seen) expect(bags).toContain(printing ?? secrets);
  });
});
