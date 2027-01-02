/** A rollback reverts what does not depend on each other together, in the order it always had. */
import { describe, expect, it, vi } from 'vite-plus/test';
import fc from 'fast-check';
import { RULE, SSM, record, replay, type Changed } from './_wave-world.js';
import { ReplayEdges, waitsOf, waveFrom } from '../../../src/deployment/rollback-executor/replay-wave.js';
import type { ReplayStep } from '../../../src/deployment/rollback-executor/plan/replay-order.js';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor.js';
import { TAKEN_AWAY_MOVED_ATTRS } from '../../../src/analyzer/diff-calculator/moved-attr-lifetime.js';
import type { ResourceState } from '../../../src/types/state.js';
import { rollbackStepHooks } from '../../../src/deployment/deploy-engine/rollback/step-saves.js';
import { sharedSaves } from '../../../src/deployment/rollback-executor/shared-saves.js';
import { inJournalTurn } from '../../../src/state/s3-state-backend/journal-turn.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const updates = (n: number): Changed[] =>
  Array.from({ length: n }, (_, i) => ({ id: `R${i}`, kind: 'update' as const }));

describe('steps of a rollback that run together', () => {
  it('reverts independent resources at once, up to the concurrency', async () => {
    const wide = await replay(updates(30));
    expect(wide.most).toBe(20);
    expect(wide.result).toMatchObject({ failures: 0, skipped: 0, interrupted: false });
    expect(Object.values(wide.state).every((r) => String(r.properties['Value']).startsWith('old-'))).toBe(true);
    expect((await replay(updates(6), { concurrency: 3 })).most).toBe(3);
    expect((await replay(updates(6), { concurrency: 1 })).most).toBe(1);
  });

  it('deletes created resources at once, and only after every revert', async () => {
    const { most, state, spans } = await replay([
      ...updates(3),
      ...Array.from({ length: 8 }, (_, i) => ({ id: `C${i}`, kind: 'create' as const })),
    ]);
    expect(most).toBe(8);
    expect(Object.keys(state).sort()).toEqual(['R0', 'R1', 'R2']);
    const lastRevert = Math.max(...[0, 1, 2].map((i) => spans.get(`R${i}`)!.end));
    for (let i = 0; i < 8; i++) expect(spans.get(`C${i}`)!.start).toBeGreaterThan(lastRevert);
  });

  it('a slow revert holds only what depends on it', async () => {
    const { spans } = await replay(
      [
        { id: 'Slow', kind: 'update' },
        { id: 'Reader', kind: 'update', now: ['Slow'] },
        { id: 'Free', kind: 'update' },
      ],
      { ms: (id) => (id === 'Slow' ? 30 : 1) }
    );
    expect(spans.get('Free')!.end).toBeLessThan(spans.get('Slow')!.end);
    expect(spans.get('Reader')!.start).toBeGreaterThan(spans.get('Slow')!.end);
  });

  it('a slot one resource frees and another takes back keeps its order', async () => {
    const { spans } = await replay([
      { id: 'A', kind: 'update', type: RULE, nowProps: { Priority: 20 }, beforeProps: { Priority: 10 } },
      { id: 'B', kind: 'update', type: RULE, nowProps: { Priority: 30 }, beforeProps: { Priority: 20 } },
      { id: 'C', kind: 'update', type: RULE, nowProps: { Priority: 99 }, beforeProps: { Priority: 98 } },
    ]);
    // Completed A then B, so the replay reverts B first; B takes the 20 A still holds.
    expect(spans.get('A')!.start).toBeGreaterThan(spans.get('B')!.end);
    expect(spans.get('C')!.start).toBeLessThan(spans.get('B')!.end);
  });

  it('counts one failure once and marks no other step failed', async () => {
    const { result, state } = await replay(updates(12), { fails: new Set(['R4']) });
    expect(result.failures).toBe(1);
    expect(state['R4']!.properties).toEqual({ Value: 'new-R4' });
    expect(Object.keys(state).filter((id) => String(state[id]!.properties['Value']).startsWith('old-'))).toHaveLength(11);
  });

  it('keeps a created resource whose reader did not revert', async () => {
    const { result, state } = await replay(
      [
        { id: 'New', kind: 'create' },
        { id: 'Other', kind: 'create' },
        { id: 'Reader', kind: 'update', now: ['New'], before: [] },
      ],
      { fails: new Set(['Reader']) }
    );
    expect(Object.keys(state).sort()).toEqual(['New', 'Reader']);
    expect(result.failures).toBe(2);
  });

  it('an interrupt starts no further step and lets the running ones finish', async () => {
    let stop = false;
    const { result, spans, state } = await replay(updates(9), {
      concurrency: 3,
      onStart: () => void (stop = true),
      isInterrupted: () => stop,
    });
    expect(result.interrupted).toBe(true);
    expect(spans.size).toBe(3);
    expect([...spans.values()].every((s) => s.end < Infinity)).toBe(true);
    expect(Object.values(state).filter((r) => String(r.properties['Value']).startsWith('old-'))).toHaveLength(3);
  });

  it('ends as the one-at-a-time replay does, each ordered pair in its order (random stacks)', async () => {
    const arbStack = fc.integer({ min: 2, max: 9 }).chain((n) =>
      fc.tuple(
        ...Array.from({ length: n }, (_, i) =>
          fc.record({
            kind: fc.constantFrom('update' as const, 'create' as const),
            now: fc.subarray(Array.from({ length: i }, (_, d) => `R${d}`)),
            before: fc.subarray(Array.from({ length: i }, (_, d) => `R${d}`)),
            fails: fc.integer({ min: 0, max: 5 }).map((x) => x === 0),
            ms: fc.integer({ min: 0, max: 4 }),
          })
        )
      )
    );
    await fc.assert(
      fc.asyncProperty(arbStack, async (rows) => {
        const kinds = rows.map((r) => r.kind);
        const changes: Changed[] = rows.map((r, i) => ({
          id: `R${i}`,
          kind: r.kind,
          now: r.now,
          // What a created resource was before the deploy, no old record names.
          before: r.before.filter((d) => kinds[Number(d.slice(1))] === 'update'),
        }));
        const fails = new Set(rows.flatMap((r, i) => (r.fails ? [`R${i}`] : [])));
        const one = await replay(changes, { concurrency: 1, fails });
        const many = await replay(changes, { fails, ms: (id) => rows[Number(id.slice(1))]!.ms });
        expect(many.state).toEqual(one.state);
        const outcome = ({ result }: typeof one) => ({
          ...result,
          rolledBackCreates: result.rolledBackCreates.map((c) => c.logicalId).sort(),
        });
        expect(outcome(many)).toEqual(outcome(one));
        expect([...many.spans.keys()].sort()).toEqual([...one.spans.keys()].sort());
        for (const c of changes) {
          for (const dep of new Set([...(c.now ?? []), ...(c.before ?? [])])) {
            const pair = [c.id, dep] as const;
            const [a, b] = pair.map((id) => one.spans.get(id));
            const [x, y] = pair.map((id) => many.spans.get(id));
            if (!a || !b || !x || !y) continue;
            if (a.start < b.start) expect(x.end).toBeLessThan(y.start);
            else expect(y.end).toBeLessThan(x.start);
          }
        }
      }),
      { numRuns: 150 }
    );
  }, 60_000);
});

describe('the saves steps share', () => {
  it('runs one save at a time, and one save covers every step that waits for it', async () => {
    let running = 0;
    let saves = 0;
    const done = new Set<string>();
    const hooks = rollbackStepHooks(
      {
        host: {},
        stackName: 'S',
        reverts: { done: (id: string) => void done.add(id) } as never,
        save: async () => {
          expect(++running).toBe(1);
          const holds = new Set(done);
          await new Promise((resolve) => setTimeout(resolve, 2));
          running--;
          saves++;
          saved = holds;
          return true;
        },
      },
      { orphaned: [], rolledBackCreates: [], superseded: [], revisionMoves: new Map() }
    );
    let saved = new Set<string>();
    await Promise.all(
      Array.from({ length: 10 }, async (_, i) => {
        await new Promise((resolve) => setTimeout(resolve, i % 3));
        await hooks.afterOp(`R${i}`);
        expect(saved.has(`R${i}`)).toBe(true);
      })
    );
    expect(saves).toBeLessThan(10);
    expect(hooks.saved()).toBe(true);
  });

  it('a shared save answers each caller with the save that holds its change, a failed one too', async () => {
    let value = 0;
    const answers = [true, false, true];
    const written: number[] = [];
    const save = sharedSaves(async () => {
      written.push(value);
      await new Promise((resolve) => setTimeout(resolve, 1));
      return answers[written.length - 1]!;
    });
    value = 1;
    const first = save();
    value = 2;
    const second = save();
    value = 3;
    const third = save();
    expect(await Promise.all([first, second, third])).toEqual([true, false, false]);
    expect(written).toEqual([1, 3]);
    expect(await save()).toBe(true);
  });

  it('a shared save that throws does not stop the next', async () => {
    let n = 0;
    const save = sharedSaves(async () => {
      if (n++ === 0) throw new Error('no');
      return n;
    });
    const first = save();
    const second = save();
    await expect(first).rejects.toThrow('no');
    expect(await second).toBe(2);
  });

  it('journal rewrites of one stack never overlap, and lose no change', async () => {
    let journal: string[] = [];
    const add = (name: string) =>
      inJournalTurn(journalHost, 'S', 'us-east-1', async () => {
        const read = [...journal];
        await new Promise((resolve) => setTimeout(resolve, 1));
        if (name === 'bad') throw new Error('put failed');
        journal = [...read, name];
      });
    const journalHost = {};
    const all = await Promise.allSettled(['a', 'bad', 'b', 'c'].map(add));
    expect(all.map((r) => r.status)).toEqual(['fulfilled', 'rejected', 'fulfilled', 'fulfilled']);
    expect(journal).toEqual(['a', 'b', 'c']);
  });
});

describe('which steps join a wave', () => {
  const update = (
    id: string,
    type = SSM,
    now: Record<string, unknown> = { Value: 'new' },
    before: Record<string, unknown> = { Value: 'old' }
  ): { step: ReplayStep; state: ResourceState } => {
    const state = record(id, now, [], type);
    const op: CompletedOperation = {
      logicalId: id,
      changeType: 'UPDATE',
      resourceType: type,
      provisionedBy: 'sdk',
      physicalId: state.physicalId,
      properties: now,
      previousState: record(id, before, [], type),
    };
    return { step: { op, part: 'all' }, state };
  };
  const waveOf = (
    rows: ReadonlyArray<{ step: ReplayStep; state: ResourceState }>,
    heldForNewer?: ReadonlySet<string>
  ): string[] =>
    waveFrom(
      rows.map((r) => r.step),
      0,
      {
        stateResources: Object.fromEntries(rows.map((r) => [r.step.op.logicalId, r.state])),
        orphanLogicalIds: new Set(),
        moves: undefined,
        heldForNewer,
      }
    ).map((s) => s.op.logicalId);
  const alone = (row: { step: ReplayStep; state: ResourceState }, held?: ReadonlySet<string>): void =>
    expect(waveOf([update('A'), row, update('Z')], held)).toEqual(['A']);

  it('takes plain reverts', () => {
    expect(waveOf([update('A'), update('B'), update('Z')])).toEqual(['A', 'B', 'Z']);
  });

  it.each([
    ['a nested stack', 'AWS::CloudFormation::Stack'],
    ['a custom resource', 'Custom::Thing'],
    ['a custom resource by its CloudFormation type', 'AWS::CloudFormation::CustomResource'],
    ['an access key', 'AWS::IAM::AccessKey'],
    ['an IAM user', 'AWS::IAM::User'],
    ['an AppSync schema', 'AWS::AppSync::GraphQLSchema'],
    ['the API Gateway account settings', 'AWS::ApiGateway::Account'],
    ['a Logs policy of the account', 'AWS::Logs::ResourcePolicy'],
    ['a service setting', 'AWS::SSM::ServiceSetting'],
    ['the registry settings', 'AWS::ECR::RegistryPolicy'],
  ])('leaves out %s', (_name, type) => {
    alone(update('B', type));
  });

  it('leaves out a secret the revert generates again', () => {
    const secret = 'AWS::SecretsManager::Secret';
    alone(
      update(
        'B',
        secret,
        { GenerateSecretString: { PasswordLength: 20 } },
        { GenerateSecretString: { PasswordLength: 10 } }
      )
    );
    const same = { GenerateSecretString: { PasswordLength: 10 } };
    expect(waveOf([update('A'), update('B', secret, { ...same, Description: 'n' }, same)])).toEqual([
      'A',
      'B',
    ]);
  });

  it('leaves out every type whose revert takes a revision away', () => {
    const rows = Object.entries(TAKEN_AWAY_MOVED_ATTRS).flatMap(([type, attributes]) =>
      [...attributes].map((attribute) => [type, attribute] as const)
    );
    expect(rows.length).toBeGreaterThan(0);
    for (const [type, attribute] of rows) {
      const row = update('B', type);
      row.step.op.previousState!.attributes = { [attribute]: 'revision-a1b2' };
      alone(row);
    }
  });

  it('leaves out half of a split reversal and a step held for a newer deploy', () => {
    const row = update('B');
    alone({ ...row, step: { ...row.step, part: 'recreate' } });
    alone({ ...row, step: { ...row.step, part: 'delete-new' } });
    alone(row, new Set(['B']));
  });
});

describe('what a step of a wave waits for', () => {
  const stepOf = (
    id: string,
    state: ResourceState,
    previousState?: ResourceState
  ): ReplayStep => ({
    part: 'all',
    op: {
      logicalId: id,
      changeType: previousState === undefined ? 'CREATE' : 'UPDATE',
      resourceType: state.resourceType,
      provisionedBy: 'sdk',
      physicalId: state.physicalId,
      properties: state.properties,
      ...(previousState && { previousState }),
    } as CompletedOperation,
  });
  const waits = (
    wave: readonly ReplayStep[],
    records: Record<string, ResourceState>,
    edges = new ReplayEdges()
  ): number[][] => waitsOf(wave, edges, records).map((w) => [...w]);

  it('an edge the ordering asked for, whichever way it was given', () => {
    const records = { A: record('A', { V: 1 }), B: record('B', { V: 2 }) };
    const wave = [
      stepOf('A', records.A, record('A', { V: 3 })),
      stepOf('B', records.B, record('B', { V: 4 })),
    ];
    for (const [a, b] of [
      ['A', 'B'],
      ['B', 'A'],
    ] as const) {
      const edges = new ReplayEdges();
      edges.add(a, b);
      expect(waits(wave, records, edges)).toEqual([[], [0]]);
    }
    expect(waits(wave, records)).toEqual([[], []]);
  });

  it('an earlier step of the same resource', () => {
    const records = { A: record('A', { V: 1 }) };
    const wave = [
      stepOf('A', records.A, record('A', { V: 2 })),
      stepOf('A', records.A, record('A', { V: 3 })),
    ];
    expect(waits(wave, records)).toEqual([[], [0]]);
  });

  it('deletes that destroy orders with no recorded dependency', () => {
    const alarm = record('Alarm', { AlarmName: 'low' }, [], 'AWS::CloudWatch::Alarm');
    alarm.physicalId = 'low';
    const composite = record(
      'Both',
      { AlarmRule: 'ALARM("low")' },
      [],
      'AWS::CloudWatch::CompositeAlarm'
    );
    expect(
      waits([stepOf('Both', composite), stepOf('Alarm', alarm)], { Both: composite, Alarm: alarm })
    ).toEqual([[], [0]]);
    const attachment = record('Att', {}, [], 'AWS::EC2::VPCGatewayAttachment');
    const gateway = record('Igw', {}, [], 'AWS::EC2::InternetGateway');
    expect(
      waits([stepOf('Att', attachment), stepOf('Igw', gateway)], { Att: attachment, Igw: gateway })
    ).toEqual([[], [0]]);
  });

  it('a step for the same physical id', () => {
    const a = { ...record('A', {}), physicalId: 'one' };
    const b = { ...record('B', {}), physicalId: 'one' };
    const c = record('C', {});
    const records = { A: a, B: b, C: c };
    expect(waits([stepOf('A', a), stepOf('C', c), stepOf('B', b)], records)).toEqual([[], [], [0]]);
    // The id a revert goes back to counts as the one it leaves.
    const moved = { ...record('B', { V: 1 }), physicalId: 'two' };
    const back = { ...record('B', { V: 2 }), physicalId: 'one' };
    expect(
      waits(
        [stepOf('A', a, record('A', { V: 3 })), stepOf('B', moved, back)],
        { A: a, B: moved }
      )
    ).toEqual([[], [0]]);
  });

  it('another step that may name the same object under another id', () => {
    for (const type of [
      'AWS::EC2::SecurityGroupIngress',
      'AWS::EC2::Route',
      'AWS::SQS::QueuePolicy',
      'AWS::Route53::RecordSet',
      'AWS::EC2::SecurityGroupEgress',
    ]) {
      const records = { A: record('A', {}, [], type), B: record('B', {}, [], type) };
      expect(waits([stepOf('A', records.A), stepOf('B', records.B)], records), type).toEqual([
        [],
        [0],
      ]);
    }
    for (const type of ['AWS::ECS::Service', 'AWS::ElasticLoadBalancingV2::Listener', SSM]) {
      const records = { A: record('A', {}, [], type), B: record('B', {}, [], type) };
      expect(waits([stepOf('A', records.A), stepOf('B', records.B)], records), type).toEqual([
        [],
        [],
      ]);
    }
  });

  it('a step whose literal value names it, in a record from before or after', () => {
    const arn = 'arn:aws:iam::<acct>:policy/team/Pol';
    const policy = (roles: string[]): ResourceState => ({
      ...record('Pol', { Roles: roles }, [], 'AWS::IAM::ManagedPolicy'),
      physicalId: arn,
    });
    const role = (arns: string[]): ResourceState => ({
      ...record('Role', { ManagedPolicyArns: arns }, [], 'AWS::IAM::Role'),
      physicalId: 'my-role',
    });
    for (const [now, before] of [
      [true, false],
      [false, true],
    ]) {
      const held = (byPolicy: boolean | undefined): [ResourceState, ResourceState] =>
        byPolicy ? [policy(['my-role']), role([])] : [policy([]), role([arn])];
      const [pol, rol] = held(now);
      const [polBefore, rolBefore] = held(before);
      const records = { Pol: pol, Role: rol };
      const steps = [stepOf('Pol', pol, polBefore), stepOf('Role', rol, rolBefore)];
      expect(waits(steps, records)).toEqual([[], [0]]);
      expect(waits([...steps].reverse(), records)).toEqual([[], [0]]);
    }
    const function_ = record('Fn', { Role: 'arn:aws:iam::<acct>:role/my-role' }, [], 'AWS::Lambda::Function');
    const records = { Fn: function_, Role: role([]) };
    expect(waits([stepOf('Fn', function_), stepOf('Role', records.Role)], records)).toEqual([[], [0]]);
  });

  it('a step that lowers an amount of the same service, before one that raises it', () => {
    const of = (id: string, type: string, properties: Record<string, unknown>): ResourceState =>
      record(id, properties, [], type);
    const pair = (
      [typeA, nowA, beforeA]: [string, Record<string, unknown>, Record<string, unknown>],
      [typeB, nowB, beforeB]: [string, Record<string, unknown>, Record<string, unknown>]
    ): number[][] => {
      const records = { A: of('A', typeA, nowA), B: of('B', typeB, nowB) };
      return waits(
        [
          stepOf('A', records.A, of('A', typeA, beforeA)),
          stepOf('B', records.B, of('B', typeB, beforeB)),
        ],
        records
      );
    };
    const FN = 'AWS::Lambda::Function';
    const reserved = (n?: number) => (n === undefined ? {} : { ReservedConcurrentExecutions: n });
    const alias = (n: number) => ({
      ProvisionedConcurrencyConfig: { ProvisionedConcurrentExecutions: n },
    });
    const table = (n: string) => ({ ProvisionedThroughput: { ReadCapacityUnits: n } });
    const ordered = [[], [0]];
    expect(pair([FN, reserved(500), reserved(50)], [FN, reserved(300), reserved(800)])).toEqual(ordered);
    expect(pair([FN, reserved(500), reserved()], [FN, reserved(), reserved(800)])).toEqual(ordered);
    expect(pair([FN, reserved(500), reserved(50)], ['AWS::Lambda::Alias', alias(1), alias(9)])).toEqual(ordered);
    expect(
      pair(
        ['AWS::DynamoDB::Table', table('24000'), table('14000')],
        ['AWS::DynamoDB::Table', table('16000'), table('26000')]
      )
    ).toEqual(ordered);
    // A step that lowers one amount and raises another waits only for givers of what it raises.
    const sized = (memory: number, timeout: number) => ({ MemorySize: memory, Timeout: timeout });
    expect(pair([FN, sized(512, 10), sized(256, 30)], [FN, sized(512, 10), sized(256, 30)])).toEqual([[], []]);
    // Two that raise, two that lower, and two services do not wait.
    expect(pair([FN, reserved(1), reserved(2)], [FN, reserved(3), reserved(5)])).toEqual([[], []]);
    expect(pair([FN, reserved(9), reserved(2)], [FN, reserved(8), reserved(5)])).toEqual([[], []]);
    expect(
      pair([FN, reserved(9), reserved(2)], ['AWS::Kinesis::Stream', { ShardCount: 1 }, { ShardCount: 2 }])
    ).toEqual([[], []]);
    expect(pair([FN, sized(512, 10), sized(256, 10)], ['AWS::ECS::TaskDefinition', sized(1, 1), sized(2, 1)])).toEqual([[], []]);
  });

  it("an IAM policy that shrinks, before one that grows under the role's size limit", () => {
    const type = 'AWS::IAM::Policy';
    const policy = (id: string, size: number): ResourceState =>
      record(id, { PolicyName: id, Roles: ['r'], PolicyDocument: id.repeat(size) }, [], type);
    const records = { A: policy('A', 70), B: policy('B', 20) };
    const wave = [stepOf('A', records.A, policy('A', 20)), stepOf('B', records.B, policy('B', 70))];
    expect(waits(wave, records)).toEqual([[], [0]]);
  });

  it('a step an ARN names, whatever separates its id', () => {
    const FN = 'AWS::Lambda::Function';
    for (const [physicalId, arn] of [
      ['fn-1', 'arn:aws:lambda:us-east-1:<acct>:function:fn-1'],
      ['fn-1', 'arn:aws:lambda:us-east-1:<acct>:function:fn-1:live'],
      ['/app/key', 'arn:aws:ssm:us-east-1:<acct>:parameter/app/key'],
    ] as const) {
      const fn = { ...record('F', { MemorySize: 1 }, [], FN), physicalId };
      const alias = record('L', { FunctionName: arn, Description: 'n' }, [], 'AWS::Lambda::Alias');
      const records = { F: fn, L: alias };
      expect(waits([stepOf('F', fn, fn), stepOf('L', alias, alias)], records), arn).toEqual([[], [0]]);
    }
  });

  it('a policy or permission on a resource it uses', () => {
    for (const [type, attached] of [
      ['AWS::SNS::TopicInlinePolicy', { TopicArn: 'phys-Queue' }],
      ['AWS::Lambda::Permission', { FunctionName: 'arn:aws:lambda:us-east-1:<acct>:function:phys-Queue' }],
      ['AWS::IAM::ManagedPolicy', { Roles: ['phys-Queue'] }],
      ['AWS::ElasticLoadBalancingV2::Listener', { DefaultActions: [{ TargetGroupArn: 'phys-Queue' }] }],
    ] as const) {
      const grant = (id: string): ResourceState =>
        record(id, { ...attached, SourceArn: 'phys-Else' }, ['Queue', 'Else'], type);
      const user = (id: string, dep: string): ResourceState => record(id, {}, [dep], 'AWS::S3::Bucket');
      const records = {
        Queue: record('Queue', {}),
        Else: record('Else', {}),
        G: grant('G'),
        H: grant('H'),
        U: user('U', 'Queue'),
        V: user('V', 'Queue'),
        // Shares only what the grant says its callers are.
        W: user('W', 'Else'),
      };
      const steps = (...ids: Array<keyof typeof records>): ReplayStep[] =>
        ids.map((id) => stepOf(id, records[id], records[id]));
      expect(waits(steps('G', 'H', 'U', 'V', 'W'), records), type).toEqual([[], [], [0, 1], [0, 1], []]);
      expect(waits(steps('U', 'V', 'W', 'G'), records), type).toEqual([[], [], [], [0, 1]]);
    }
  });

  it('a secret or parameter a reference names with no recorded dependency', () => {
    const arn = 'arn:aws:secretsmanager:us-east-1:<acct>:secret:prod/db-AbCd12';
    const secret = { ...record('S', {}, [], 'AWS::SecretsManager::Secret'), physicalId: arn };
    const parameter = { ...record('P', {}), physicalId: '/app/prod/key' };
    for (const [source, reference] of [
      [secret, '{{resolve:secretsmanager:prod/db:SecretString:password}}'],
      [secret, '{{resolve:secretsmanager:prod/db}}'],
      [secret, `{{resolve:secretsmanager:${arn}:SecretString:password}}`],
      [secret, `postgres://u:{{resolve:secretsmanager:${arn.slice(0, -7)}:SecretString:p}}@h`],
      [parameter, '{{resolve:ssm-secure:/app/prod/key}}'],
      [parameter, '{{resolve:ssm:/app/prod/key:3}}'],
    ] as const) {
      const records = { S: source, F: record('F', { Env: reference }, [], 'AWS::Lambda::Function') };
      const wave = [stepOf('S', source, source), stepOf('F', records.F, records.F)];
      expect(waits(wave, records), reference).toEqual([[], [0]]);
    }
  });

  it('an ECS service and the scalable target that names it in a literal', () => {
    const records = {
      S: { ...record('S', { DesiredCount: 1 }, [], 'AWS::ECS::Service'), physicalId: 'arn:aws:ecs:us-east-1:<acct>:service/prod/web' },
      T: record('T', { ResourceId: 'service/prod/web', MinCapacity: 3 }, [], 'AWS::ApplicationAutoScaling::ScalableTarget'),
    };
    const wave = [stepOf('S', records.S, records.S), stepOf('T', records.T, records.T)];
    expect(waits(wave, records)).toEqual([[], [0]]);
  });

  it('a policy on a resource only its document names', () => {
    const records = {
      Group: record('Group', {}, [], 'AWS::Logs::LogGroup'),
      P: record('P', { PolicyName: 'p', PolicyDocument: 'phys-Group' }, ['Group'], 'AWS::IoT::Policy'),
      D: record('D', {}, ['Group'], 'AWS::OpenSearchService::Domain'),
    };
    const wave = [stepOf('P', records.P, records.P), stepOf('D', records.D, records.D)];
    expect(waits(wave, records)).toEqual([[], [0]]);
  });

  describe('nothing more in a common large stack', () => {
    type Row = [id: string, type: string, deps: string[], properties?: Record<string, unknown>];
    /** How many steps one after another a revert of every row takes, the rows interleaved. */
    const rounds = (shared: Row[], each: (i: number) => Row[]): number => {
      const groups = Array.from({ length: 20 }, (_, i) => each(i));
      const rows = groups.flat();
      const records = Object.fromEntries(
        [...shared, ...rows].map(([id, type, deps, properties]) => [
          id,
          record(id, properties ?? {}, deps, type),
        ])
      );
      const wave = rows.map(([id]) => stepOf(id, records[id]!, records[id]!));
      const depth: number[] = [];
      waits(wave, records).forEach((w, i) => {
        depth[i] = 1 + Math.max(0, ...w.map((d) => depth[d]!));
      });
      return Math.max(...depth);
    };
    const FN = 'AWS::Lambda::Function';

    it('functions with roles, policies and permissions on one API and one table', () => {
      expect(
        rounds(
          [['Api', 'AWS::ApiGateway::RestApi', []], ['Table', 'AWS::DynamoDB::Table', []]],
          (i) => [
            [`R${i}`, 'AWS::IAM::Role', []],
            [`P${i}`, 'AWS::IAM::Policy', [`R${i}`, 'Table'], { Roles: [`phys-R${i}`], PolicyDocument: 'phys-Table' }],
            [`F${i}`, FN, [`R${i}`, 'Table']],
            [`L${i}`, 'AWS::Lambda::Permission', [`F${i}`, 'Api'], { FunctionName: `phys-F${i}`, SourceArn: 'phys-Api' }],
          ]
        )
      ).toBe(4);
    });

    it('managed policies on one table, which the roles name', () => {
      expect(
        rounds([['Table', 'AWS::DynamoDB::Table', []]], (i) => [
          [`M${i}`, 'AWS::IAM::ManagedPolicy', ['Table'], { PolicyDocument: 'phys-Table' }],
          [`R${i}`, 'AWS::IAM::Role', [`M${i}`], { ManagedPolicyArns: [`phys-M${i}`] }],
          [`F${i}`, FN, [`R${i}`, 'Table']],
        ])
      ).toBe(3);
    });

    it('roles, functions and event source mappings', () => {
      expect(
        rounds([], (i) => [
          [`R${i}`, 'AWS::IAM::Role', []],
          [`F${i}`, FN, [`R${i}`]],
          [`E${i}`, 'AWS::Lambda::EventSourceMapping', [`F${i}`]],
        ])
      ).toBe(3);
    });

    it('rules, target groups and services behind one listener', () => {
      const ELB = 'AWS::ElasticLoadBalancingV2';
      expect(
        rounds([['Lis', `${ELB}::Listener`, []]], (i) => [
          [`T${i}`, `${ELB}::TargetGroup`, []],
          [`Rule${i}`, `${ELB}::ListenerRule`, ['Lis', `T${i}`], { ListenerArn: 'phys-Lis', Actions: [{ TargetGroupArn: `phys-T${i}` }] }],
          [`S${i}`, 'AWS::ECS::Service', ['Lis', `Rule${i}`, `T${i}`]],
        ])
      ).toBe(3);
    });
  });

  it('reads a document of a megabyte in no time', () => {
    const long = 'arn:aws:lambda:us-east-1:<acct>:function:other/'.repeat(22_000);
    const records = { A: record('A', { Body: long }), B: record('B', { Body: `${long}:phys-A` }) };
    const from = performance.now();
    expect(waits([stepOf('A', records.A, records.A), stepOf('B', records.B, records.B)], records)).toEqual([[], [0]]);
    expect(performance.now() - from).toBeLessThan(5_000);
  });

  it('a step only its observed properties name', () => {
    const cluster = { ...record('C', { Port: 1 }, [], 'AWS::RDS::DBCluster'), physicalId: 'c-1' };
    const member = {
      ...record('I', { Tag: 'b' }, [], 'AWS::RDS::DBInstance'),
      observedProperties: { DBClusterIdentifier: 'c-1' },
    };
    const records = { C: cluster, I: member };
    const wave = [
      stepOf('I', member, { ...member, properties: { Tag: 'a' }, observedProperties: undefined }),
      stepOf('C', cluster, cluster),
    ];
    expect(waits(wave, records)).toEqual([[], [0]]);
  });

  it('a name one property gives up while another of the same resource keeps it', () => {
    const type = 'AWS::CloudFront::Distribution';
    const dist = (id: string, aliases: string[], comment: string): ResourceState =>
      record(id, { DistributionConfig: { Aliases: aliases, Comment: comment } }, [], type);
    const records = {
      A: dist('A', ['www.example.com'], 'www.example.com'),
      B: dist('B', [], 'b'),
    };
    const wave = [
      stepOf('A', records.A, dist('A', [], 'www.example.com')),
      stepOf('B', records.B, dist('B', ['WWW.example.com'], 'b')),
    ];
    expect(waits(wave, records)).toEqual([[], [0]]);
  });

  it.each(['dbprod', 'DBPROD'])('a step that names it (%s) in another letter case', (physicalId) => {
    const cluster = { ...record('C', { Port: 5433 }, [], 'AWS::RDS::DBCluster'), physicalId };
    const member = (port: number): ResourceState =>
      record('I', { DBClusterIdentifier: 'DbProd', Port: port }, [], 'AWS::RDS::DBInstance');
    const records = { C: cluster, I: member(5433) };
    const steps = [
      stepOf('I', records.I, member(5432)),
      stepOf('C', cluster, { ...cluster, properties: { Port: 5432 } }),
    ];
    expect(waits(steps, records)).toEqual([[], [0]]);
  });

  it('a writer of the same inline policy name', () => {
    const policy = (id: string, name: string, action: string): ResourceState =>
      record(
        id,
        { PolicyName: name, Roles: ['role-a'], PolicyDocument: { Statement: [{ Action: action }] } },
        [],
        'AWS::IAM::Policy'
      );
    const pair = (second: string): number[][] => {
      const records = { P: policy('P', 'shared', 's3:Get*'), Q: policy('Q', second, 'sqs:*') };
      return waits(
        [
          stepOf('P', records.P, policy('P', 'shared', 's3:List*')),
          stepOf('Q', records.Q, policy('Q', second, 'sns:*')),
        ],
        records
      );
    };
    expect(pair('shared')).toEqual([[], [0]]);
    expect(pair('other')).toEqual([[], []]);
  });
});
