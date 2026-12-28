import { describe, expect, it, vi } from 'vite-plus/test';
import { replayFailedOperations } from '../../../src/deployment/rollback-executor.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { movedReadbackHarness, STACK, type Route } from './_moved-readback-harness.js';

/**
 * go-to-k/cdkd#9606: the baseline a capture is held to may be on the record or only in the journal
 * of an unfinished deploy. The real engine runs, over a Cloud Control client that answers in part.
 */

const quiet = vi.hoisted(() => {
  const log: Record<string, unknown> = {};
  for (const name of ['debug', 'info', 'warn', 'error', 'success', 'setLevel']) log[name] = () => {};
  log['child'] = () => log;
  return log;
});
vi.mock('../../../src/utils/logger.js', async (original) => ({
  ...(await original<object>()),
  getLogger: () => quiet,
}));

const RG = 'AWS::ElastiCache::ReplicationGroup';
const declared = { ReplicationGroupDescription: 'd', Port: 6379 };
const id = { ReplicationGroupId: 'rg' };
const ANSWERS = {
  'the identifier alone': id,
  'the identifier and one scalar': { ...id, Port: 6379 },
  complete: { ...id, ...declared, Engine: 'redis' },
};
const [ID_ONLY, PARTIAL, COMPLETE] = Object.keys(ANSWERS) as (keyof typeof ANSWERS)[];

const rows = (['own write', 'refresh'] as const).flatMap((read) =>
  [true, false].flatMap((onRecord) =>
    [true, false].flatMap((journaled) =>
      [ID_ONLY!, PARTIAL!, COMPLETE!].map((answer) => ({ read, onRecord, journaled, answer }))
    )
  )
);

describe('the baseline after a deploy that meets an incomplete read', () => {
  it.each(rows)(
    '$read, on the record: $onRecord, in the journal: $journaled, $answer',
    async ({ read, onRecord, journaled, answer }) => {
      let model: object = ANSWERS.complete;
      const route: Route = { type: RG, provisionedBy: 'cc-api', render: () => model };
      const h = await movedReadbackHarness(route);
      await h.deploy(declared);
      const state = h.states.get(STACK)!;
      const record = state.resources['R']!;
      expect(record.observedProperties).toEqual(ANSWERS.complete);
      if (journaled) {
        h.segments = [
          {
            timestamp: state.lastModified,
            runId: 'one',
            reason: 'no-rollback-failure',
            initialDeploy: false,
            operations: [
              {
                logicalId: 'R',
                changeType: 'UPDATE',
                resourceType: RG,
                physicalId: record.physicalId,
                previousState: structuredClone(record),
                properties: record.properties,
              },
            ],
          },
        ];
      }
      if (!onRecord) {
        delete record.observedProperties;
        record.observedCaptureMissed = true;
      }
      model = ANSWERS[answer];
      h.live.model = model;
      await h.deploy(read === 'own write' ? { ...declared, AutoMinorVersionUpgrade: true } : declared, {
        other: 'two',
      });

      expect(h.sent).toHaveLength(read === 'own write' ? 1 : 0);
      const after = h.states.get(STACK)!.resources['R']!;
      // A refresh does not read a record that has its baseline.
      const untouched = read === 'refresh' && onRecord;
      // Without any baseline only the identifier alone is refused.
      const refused = answer === ID_ONLY || (answer === PARTIAL && (onRecord || journaled));
      expect(after.observedProperties).toEqual(
        untouched ? ANSWERS.complete : refused ? undefined : ANSWERS[answer]
      );
      expect(after.observedCaptureMissed === true).toBe(!untouched && refused);
    }
  );
});

describe('a partial read settles no unsettled property', () => {
  const FLAG = 'AutoMinorVersionUpgrade';
  const partial = { ...id, Port: 6379, [FLAG]: true };

  // Only a baseline Cloud Control read proves the answer partial.
  it.each([
    ['cc-api', partial, 0],
    ['cc-api', { ...ANSWERS.complete, [FLAG]: true }, 1],
    ['sdk', partial, 1],
  ] as const)('a deploy over a record of %s that reads %j sends %i', async (route, answer, sends) => {
    let model: object = ANSWERS.complete;
    const h = await movedReadbackHarness({ type: RG, provisionedBy: 'cc-api', render: () => model });
    await h.deploy(declared);
    Object.assign(h.states.get(STACK)!.resources['R']!, {
      provisionedBy: route,
      unsettledProperties: [FLAG],
    });
    model = answer;
    h.live.model = model;
    const deployed = h.deploy({ ...declared, [FLAG]: false }, { other: 'two' });
    if (sends === 0) await expect(deployed).rejects.toThrow();
    else await deployed;
    expect(h.sent).toHaveLength(sends);
  });

  it.each([
    [partial, 0],
    [{ ...ANSWERS.complete, [FLAG]: true }, 1],
  ])('a rollback that reads %j sends %i', async (answer, sends) => {
    const provider = new CloudControlProvider();
    vi.spyOn(provider, 'readCurrentState').mockResolvedValue(answer);
    const update = vi
      .spyOn(provider, 'update')
      .mockResolvedValue({ physicalId: 'rg', wasReplaced: false });
    const record = {
      physicalId: 'rg',
      resourceType: RG,
      provisionedBy: 'cc-api' as const,
      properties: declared,
      observedProperties: ANSWERS.complete,
      attributes: {},
      dependencies: [],
    };
    const result = await replayFailedOperations(
      [
        {
          logicalId: 'R',
          changeType: 'UPDATE',
          resourceType: RG,
          physicalId: 'rg',
          previousState: record,
          attemptedProperties: { ...declared, [FLAG]: true },
        } as never,
      ],
      { R: { ...record, unsettledProperties: [FLAG] } },
      'stack',
      {
        region: 'us-east-1',
        logger: quiet as never,
        providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'cc-api' }) } as never,
        recordEvent: vi.fn(),
      }
    );
    expect(update).toHaveBeenCalledTimes(sends);
    expect(result.failures).toBe(1 - sends);
  });
});
