/**
 * A member a read leaves out because the record keeps a secret where the read needs a name or a
 * value is listed as not compared, and exits 0: no re-run clears it (go-to-k/cdkd#9263).
 */
import { describe, expect, it, vi } from 'vite-plus/test';
import {
  buildReadCurrentStateContext,
  compareDriftReadback,
} from '../../../src/cli/commands/drift/compare.js';
import { outcomeExitSignal, type DriftOutcome } from '../../../src/cli/commands/drift/outcome.js';
import { notComparedReason } from '../../../src/cli/commands/drift/read-failure.js';
import { noteSecretKeys, noteUnreadKeys } from '../../../src/provisioning/unread-keys.js';
import type { ResourceState } from '../../../src/types/state.js';

const LABEL = 'Replicas (ReadOnDemandThroughputSettings, eu-west-1)';

async function compared(
  aws: Record<string, unknown>,
  note: (context: ReturnType<typeof buildReadCurrentStateContext>) => void
): Promise<DriftOutcome[]> {
  const resource = {
    physicalId: 'gt',
    resourceType: 'AWS::DynamoDB::GlobalTable',
    properties: { TableName: 'gt' },
    observedProperties: { TableName: 'gt' },
  } as unknown as ResourceState;
  const readContext = buildReadCurrentStateContext({ resources: { T: resource } }, 'T');
  note(readContext);
  const outcomes: DriftOutcome[] = [];
  await compareDriftReadback({
    region: 'us-east-1',
    resolvePrincipalUniqueId: async () => undefined,
    outcomes,
    logger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() },
    secretResolvers: {},
    producerRegions: new Map(),
    stackSecretNames: new Map(),
    logicalId: 'T',
    resource,
    provider: {},
    secrets: new Map(),
    printing: new Map(),
    aws,
    readContext,
  } as unknown as Parameters<typeof compareDriftReadback>[0]);
  return outcomes;
}

describe('a member the read left out for a secret in the record', () => {
  it('is listed as not compared and exits 0', async () => {
    const [outcome] = await compared({ TableName: 'gt' }, (context) =>
      noteSecretKeys(context, [LABEL])
    );
    expect(outcome).toMatchObject({ kind: 'notCompared', notComparedCause: 'secretInRecord' });
    expect(outcome).not.toHaveProperty('unreadKeys');
    expect(outcomeExitSignal(outcome!)).toBe('none');
    expect(notComparedReason('secretInRecord')).not.toContain('refresh-observed');
  });

  it('hides no drift beside it', async () => {
    const [outcome] = await compared({ TableName: 'other' }, (context) =>
      noteSecretKeys(context, [LABEL])
    );
    expect(outcome).toMatchObject({ kind: 'drifted', notComparedCause: 'secretInRecord' });
  });

  it('ranks below a failed call, which exits 2', async () => {
    const [outcome] = await compared({ TableName: 'gt' }, (context) => {
      noteSecretKeys(context, [LABEL]);
      noteUnreadKeys(context, ['Tags']);
    });
    expect(outcome).toMatchObject({ notComparedCause: 'propertyNotRead', unreadKeys: ['Tags'] });
    expect(outcomeExitSignal(outcome!)).toBe('incomplete');
  });
});
