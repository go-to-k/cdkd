/**
 * go-to-k/cdkd#9041: Cloud Control turns a feature off only when the removal of its readable
 * switch comes with an empty write-only setting. After a failed update the previous side is AWS's
 * read-back, which never holds a write-only key.
 *
 * cdkd turns the feature off only on evidence that this stack owns it, and otherwise leaves it and
 * warns. The histories are the state space of CdkdUnreadRemoval.tla: RecordedTurnsOff,
 * AttemptTurnsOff and LeavesUnowned.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

const { ccSend, cfnSend, warned } = vi.hoisted(() => ({
  ccSend: vi.fn(),
  cfnSend: vi.fn(),
  warned: vi.fn(),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: ccSend, config: { region: () => Promise.resolve('us-west-2') } },
    cloudFormation: { send: cfnSend },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: warned,
    error: vi.fn(),
    child: () => child,
  };
  return { getLogger: () => child };
});

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { NAT_GATEWAY_ATTACHMENT_TYPES } from '../../../src/provisioning/cc-switch-removals.js';
import { mayBeHeld, wasRecorded } from '../../../src/provisioning/cc-unread-previous.js';
import {
  restoreCognitoVerification,
  withCognitoMfaOff,
  withCognitoRemovals,
} from '../../../src/provisioning/cc-cognito-removals.js';
import { showsRemoved } from '../../../src/provisioning/cloud-control/late-apply-settle.js';
import { settleUnsettledPrevious } from '../../../src/deployment/unsettled-convergence.js';
import { withPendingRemovalReadds } from '../../../src/deployment/deploy-engine/update-in-place/pending-removal-readds.js';
import {
  replayFailedOperations,
  replayRollback,
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import {
  unsettledPropertiesOf,
  withLeftUnsettled,
  withUnsettledProperties,
} from '../../../src/state/unsettled-properties.js';
import type { ResourceState } from '../../../src/types/state.js';

type Bag = Record<string, unknown>;
type Op = { op: string; path: string; value?: unknown };

const COGNITO = 'AWS::Cognito::UserPool';
const ID = 'id-1';

interface Feature {
  type: string;
  id: Bag;
  base: Bag;
  on: Bag;
  writeOnly: string;
  model: (on: boolean) => Bag;
  /** Undefined: the patch leaves the feature as it is. */
  effect: (ops: readonly Op[]) => boolean | undefined;
  off: Op[];
}

const isEmptyWrite = (ops: readonly Op[], path: string): boolean =>
  ops.some(
    (op) =>
      op.op === 'add' && op.path === path && Array.isArray(op.value) && op.value.length === 0
  );
const sends = (ops: readonly Op[], path: string, value: unknown): boolean =>
  ops.some((op) => op.op !== 'remove' && op.path === path && op.value === value);
const removes = (ops: readonly Op[], path: string): boolean =>
  ops.some((op) => op.op === 'remove' && op.path === path);

const RULES = [{ RuleNumber: 100, MatchSourceCidr: '10.0.0.0/24', NatCidr: '100.64.0.0/24' }];
const nat = (type: string): Feature => ({
  type,
  id: { AttachmentId: ID },
  base: { CoreNetworkId: 'core-network-1' },
  on: { NatGatewaySupport: 'ENABLE', NatGatewayRules: RULES },
  writeOnly: 'NatGatewayRules',
  model: (on) => ({ NatGatewaySupport: on ? 'ENABLE' : 'DISABLE' }),
  effect: (ops) => {
    if (sends(ops, '/NatGatewaySupport', 'ENABLE')) return true;
    return removes(ops, '/NatGatewaySupport') && isEmptyWrite(ops, '/NatGatewayRules')
      ? false
      : undefined;
  },
  off: [
    { op: 'remove', path: '/NatGatewaySupport' },
    { op: 'add', path: '/NatGatewayRules', value: [] },
  ],
});

const FEATURES: Feature[] = [
  ...NAT_GATEWAY_ATTACHMENT_TYPES.map(nat),
  {
    type: COGNITO,
    id: { UserPoolId: ID },
    base: { UserPoolName: 'pool' },
    on: { MfaConfiguration: 'OPTIONAL', EnabledMfas: ['SOFTWARE_TOKEN_MFA'] },
    writeOnly: 'EnabledMfas',
    model: (on) => ({ MfaConfiguration: on ? 'OPTIONAL' : 'OFF' }),
    effect: (ops) => {
      if (sends(ops, '/MfaConfiguration', 'OPTIONAL')) return true;
      return sends(ops, '/MfaConfiguration', 'OFF') ? false : undefined;
    },
    off: [
      { op: 'add', path: '/MfaConfiguration', value: 'OFF' },
      { op: 'add', path: '/EnabledMfas', value: [] },
    ],
  },
];

/** `ignored`: reported as a success, never applied. */
type Outcome = 'ok' | 'failed-landed' | 'failed-before' | 'ignored' | 'refused';

class World {
  live: boolean;
  outcome: Outcome = 'ok';
  /** Reads that still show the old value although the write landed later. */
  revive = 0;
  readonly patches: Op[][] = [];
  record: ResourceState;

  constructor(
    readonly f: Feature,
    live = false,
    properties: Bag = f.base
  ) {
    this.live = live;
    this.record = this.recorded(properties);
    cfnSend.mockResolvedValue({
      Schema: JSON.stringify({
        properties: {},
        createOnlyProperties: [],
        writeOnlyProperties: [`/properties/${f.writeOnly}`],
        readOnlyProperties: [],
      }),
    });
    ccSend.mockImplementation((command: { constructor: { name: string }; input: Bag }) =>
      Promise.resolve(this.serve(command))
    );
  }

  recorded(properties: Bag, live = this.live): ResourceState {
    return {
      physicalId: ID,
      resourceType: this.f.type,
      properties,
      attributes: {},
      dependencies: [],
      provisionedBy: 'cc-api',
      observedProperties: this.model(live),
    } as ResourceState;
  }

  model(live = this.live): Bag {
    return { ...this.f.id, ...this.f.base, ...this.f.model(live) };
  }

  private serve(command: { constructor: { name: string }; input: Bag }): unknown {
    switch (command.constructor.name) {
      case 'UpdateResourceCommand': {
        const ops = JSON.parse(String(command.input['PatchDocument'])) as Op[];
        this.patches.push(ops);
        if (this.outcome === 'refused') {
          return Promise.reject(
            Object.assign(new Error('not authorized'), { name: 'AccessDeniedException' })
          );
        }
        if (this.outcome !== 'failed-before' && this.outcome !== 'ignored') this.live = this.f.effect(ops) ?? this.live;
        return { ProgressEvent: { RequestToken: 'tok' } };
      }
      case 'GetResourceRequestStatusCommand':
        return {
          ProgressEvent:
            this.outcome === 'ok' || this.outcome === 'ignored'
              ? { OperationStatus: 'SUCCESS', Identifier: ID }
              : {
                  OperationStatus: 'FAILED',
                  ErrorCode: 'ServiceInternalError',
                  StatusMessage: 'the handler stopped',
                },
        };
      default: {
        const model = this.model();
        if (this.revive > 0 && this.patches.length > 0 && --this.revive === 0) this.live = true;
        return { ResourceDescription: { Identifier: ID, Properties: JSON.stringify(model) } };
      }
    }
  }

  provider(): CloudControlProvider {
    const provider = new CloudControlProvider();
    provider.sleep = (ms: number) => {
      vi.setSystemTime(Date.now() + ms);
      return Promise.resolve();
    };
    return provider;
  }

  /** What the deploy engine does around an update: converge, update, keep the marks. */
  async deploy(to: boolean | Bag, outcome: Outcome = 'ok'): Promise<void> {
    const desired = typeof to === 'object' ? to : { ...this.f.base, ...(to && this.f.on) };
    const recorded = this.record.properties as Bag;
    const names = unsettledPropertiesOf(this.record);
    if (names.size === 0 && JSON.stringify(recorded) === JSON.stringify(desired)) return;
    this.outcome = outcome;
    const provider = this.provider();
    const { unsettled, context } = withPendingRemovalReadds(names, this.record, desired, 'cc-api');
    const identity = {
      provider,
      logicalId: 'R',
      physicalId: ID,
      resourceType: this.f.type,
      recordedProperties: recorded,
    };
    const previous = await settleUnsettledPrevious({
      ...identity,
      names: unsettled,
      previous: recorded,
      desired,
    });
    const marks = new Set<string>();
    try {
      const result = await provider.update('R', ID, this.f.type, desired, previous, {
        markUnsettled: (name) => marks.add(name),
        ...(unsettled.size > 0 && {
          unsettledProperties: unsettled,
          ...context,
          currentRecordObservedProperties: this.record.observedProperties,
        }),
      });
      this.record = withUnsettledProperties(
        this.recorded(result.effectiveProperties ?? desired),
        withLeftUnsettled([], result)
      );
    } catch (error) {
      if (outcome === 'ok') throw error;
      this.record = withUnsettledProperties(this.record, [...names, ...marks]);
    }
    this.outcome = 'ok';
  }

  private op(restored: ResourceState): Bag {
    return {
      logicalId: 'R',
      changeType: 'UPDATE',
      resourceType: this.f.type,
      physicalId: ID,
      provisionedBy: 'cc-api',
      previousState: restored,
    };
  }

  private rollbackContext(): RollbackExecutorContext {
    return {
      region: 'us-west-2',
      logger: { ...quiet, child: () => quiet },
      providerRegistry: {
        getProviderFor: () => ({ provider: this.provider(), provisionedBy: 'cc-api' }),
      },
      recordEvent: vi.fn(),
    } as unknown as RollbackExecutorContext;
  }

  /** `cdkd rollback --revert-failed` in a new process, through the rollback executor. */
  async rollback(attempted: Bag, restored: ResourceState): Promise<void> {
    const state = { R: this.record };
    const op = { ...this.op(restored), attemptedProperties: attempted };
    await replayFailedOperations(
      [op as unknown as FailedOperation],
      state,
      'stack',
      this.rollbackContext()
    );
    this.record = state.R;
  }

  /** `cdkd rollback` of an update that succeeded. */
  async rollbackCompleted(restored: ResourceState): Promise<void> {
    const state = { R: this.record };
    const op = this.op(restored) as unknown as CompletedOperation;
    await replayRollback([op], state, 'stack', this.rollbackContext());
    this.record = state.R;
  }

  /** The rule: a successful write declared it, or a failed one sent it and AWS was off before. */
  owned(replay = false): boolean {
    const w = this.f.writeOnly;
    if (Object.hasOwn(this.record.properties as Bag, w)) return true;
    if (!unsettledPropertiesOf(this.record).has(w)) return false;
    const switched = Object.keys(this.f.model(true))[0]!;
    const wasOff = this.record.observedProperties?.[switched] === this.f.model(false)[switched];
    return wasOff && (this.f.type !== COGNITO || replay);
  }
}

const quiet = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), setLevel: vi.fn() };
const warnings = (): string[] =>
  warned.mock.calls.map(([m]) => String(m)).filter((m) => m.startsWith(`R (${ID})`));

beforeEach(() => {
  warned.mockClear();
  vi.useFakeTimers({ toFake: ['Date'] });
});
afterEach(() => {
  vi.useRealTimers();
});

type Step = { on: boolean; outcome: Outcome } | 'by hand';
const STEPS: Step[] = [
  'by hand',
  ...[true, false].flatMap((on) =>
    (['ok', 'failed-landed', 'failed-before'] as const).map((outcome) => ({ on, outcome }))
  ),
];
const HISTORIES = STEPS.flatMap((a) => STEPS.flatMap((b) => STEPS.map((c) => [a, b, c])));
const REMOVE: Step = { on: false, outcome: 'ok' };

describe.each(FEATURES.map((f) => [f.type, f] as const))('%s', (_type, f) => {
  it('every history: an owned feature goes off, any other stays on with one warning', async () => {
    const wrong: string[] = [];
    const seen = { off: 0, left: 0 };
    for (const history of HISTORIES) {
      const world = new World(f);
      for (const step of [...history, REMOVE]) {
        if (step === 'by hand') {
          world.live = true;
          continue;
        }
        const [before, owned, sent] = [world.live, world.owned(), world.patches.length];
        const recorded = Object.hasOwn(world.record.properties as Bag, f.writeOnly);
        warned.mockClear();
        await world.deploy(step.on, step.outcome);
        if (step.on || world.patches.length === sent) continue;
        const name = JSON.stringify(history);
        if (before && !world.live && !owned) wrong.push(`turned off: ${name}`);
        if (step.outcome !== 'ok') continue;
        if (unsettledPropertiesOf(world.record).size > 0) wrong.push(`unsettled: ${name}`);
        if (owned ? world.live : world.live !== before) wrong.push(`live ${world.live}: ${name}`);
        if (warnings().length !== (before && !recorded ? 1 : 0)) wrong.push(`warnings: ${name}`);
        if (before) seen[owned ? 'off' : 'left']++;
      }
    }
    expect(wrong).toEqual([]);
    expect(seen.off).toBeGreaterThan(50);
    // A deploy never takes MFA off on a failed attempt alone; the snapshot decides for a NAT gateway.
    expect(seen.left > 5).toBe(f.type === COGNITO);
  });

  it('a first removal sends the empty setting with the switch', async () => {
    const world = new World(f, true, { ...f.base, ...f.on });
    await world.deploy(false);
    expect(world.patches).toEqual([f.off]);
    expect(world.live).toBe(false);
  });

  it('the deploy after a removal that failed sends it again', async () => {
    const world = new World(f, true, { ...f.base, ...f.on });
    await world.deploy(false, 'failed-before');
    expect([...unsettledPropertiesOf(world.record)].sort()).toEqual(Object.keys(f.on).sort());
    world.patches.length = 0;
    await world.deploy(false);
    expect(world.patches).toEqual([f.off]);
    expect(world.live).toBe(false);
  });

  it('a rollback of a failed update that added both turns it off', async () => {
    const world = new World(f);
    const restored = world.record;
    await world.deploy(true, 'failed-landed');
    expect(world.live).toBe(true);
    world.patches.length = 0;
    await world.rollback({ ...f.base, ...f.on }, restored);
    expect(world.patches).toEqual([f.off]);
    expect(world.live).toBe(false);
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain('AWS showed it off before that update');
  });

  it('a rollback leaves on what was on before the failed update, and warns', async () => {
    const world = new World(f, true);
    const restored = world.record;
    await world.deploy(true, 'failed-landed');
    await world.rollback({ ...f.base, ...f.on }, restored);
    expect(world.live).toBe(true);
    expect(warnings()).toHaveLength(1);
    const [name, value] = Object.entries(f.model(true))[0]!;
    expect(warnings()[0]).toContain(`AWS still holds ${name} ${String(value)}`);
    expect(unsettledPropertiesOf(world.record).size).toBe(0);
  });

  it('a removal AWS never applies stays owned until a later deploy turns it off', async () => {
    const world = new World(f, true, { ...f.base, ...f.on });
    await world.deploy(false, 'failed-before');
    await world.deploy(false, 'ignored');
    expect(world.live).toBe(true);
    expect([...unsettledPropertiesOf(world.record)].sort()).toEqual(Object.keys(f.on).sort());
    expect(world.record.properties).toEqual({ ...f.base, ...f.on });
    await world.deploy(false);
    expect(world.live).toBe(false);
    expect(world.record.properties).toEqual(f.base);
    expect(warnings()).toEqual([]);
  });

  it('a failed update that sent only the switch does not clear settings nobody sent', async () => {
    const [name, off] = Object.entries(f.model(false))[0]!;
    const world = new World(f);
    world.record = withUnsettledProperties(world.record, [name]);
    world.live = true;
    await world.deploy(false);
    expect(world.live).toBe(true);
    expect(warnings()).toHaveLength(1);
    for (const patch of world.patches) {
      expect(isEmptyWrite(patch, `/${f.writeOnly}`)).toBe(false);
      expect(sends(patch, `/${name}`, off)).toBe(false);
    }
  });

  it('the confirmation of a re-sent removal carries the empty setting again', async () => {
    const world = new World(f, true, { ...f.base, ...f.on });
    await world.deploy(false, 'failed-before');
    world.patches.length = 0;
    world.revive = 3;
    await world.deploy(false);
    expect(world.patches.length).toBeGreaterThan(1);
    for (const patch of world.patches) expect(patch).toEqual(f.off);
    expect(world.live).toBe(false);
    expect(unsettledPropertiesOf(world.record).size).toBe(0);
  });

  it('only the value AWS reads back after the removal shows it', () => {
    const [name] = Object.keys(f.model(true)) as [string];
    expect(showsRemoved(f.type, name, f.model(false)[name], undefined)).toBe(true);
    expect(showsRemoved(f.type, name, f.model(true)[name], undefined)).toBe(false);
  });
});

describe('who may be turned off: record x failed update x command x change by hand', () => {
  const RECORDS = ['both', 'switch', 'write-only', 'neither'] as const;
  const UPDATES = ['none', 'refused', 'accepted'] as const;
  const HANDS = ['no', 'after', 'before'] as const;

  async function outcomeOf(
    f: Feature,
    record: (typeof RECORDS)[number],
    update: (typeof UPDATES)[number],
    command: 'deploy' | 'rollback',
    hand: (typeof HANDS)[number]
  ): Promise<string> {
    const property = Object.keys(f.on).find((key) => key !== f.writeOnly)!;
    const declared = { ...f.base, ...f.on } as Bag;
    if (record === 'write-only' || record === 'neither') delete declared[property];
    if (record === 'switch' || record === 'neither') delete declared[f.writeOnly];
    const world = new World(f, Object.hasOwn(declared, property) || hand === 'before', declared);
    const attempted = record === 'both' ? f.base : { ...f.base, ...f.on };
    const restored = world.record;
    if (update !== 'none') {
      await world.deploy(attempted, update === 'accepted' ? 'failed-landed' : 'refused');
      expect(unsettledPropertiesOf(world.record).size > 0).toBe(update === 'accepted');
    }
    if (hand === 'after') world.live = true;
    const before = world.live;
    world.outcome = 'ok';
    warned.mockClear();
    quiet.warn.mockClear();
    if (command === 'deploy') await world.deploy(f.base);
    else if (update !== 'none') await world.rollback(attempted, restored);
    else await world.rollbackCompleted(world.recorded(f.base, hand === 'before'));
    const change = before === world.live ? 'same' : world.live ? 'on' : 'off';
    const said = warnings().length + quiet.warn.mock.calls.length;
    return `${before ? 'on' : 'off'}${change === 'same' ? '' : `>${change}`}${said > 0 ? ` warn${said > 1 ? said : ''}` : ''}`;
  }

  // Cells: no change by hand, turned on by hand after the update, on before it. `on>off` is the
  // only outcome that turns the feature off.
  const SHARED: Record<string, string[]> = {
    'both | none | deploy': ['on>off', 'on>off', 'on>off'],
    // On before that deploy too: the revert still turns it off, and says so.
    'both | none | rollback': ['on>off', 'on>off', 'on>off warn'],
    'both | refused | deploy': ['on>off', 'on>off', 'on>off'],
    // The rollback restores the record, which declares both.
    'both | refused | rollback': ['on', 'on', 'on'],
    'both | accepted | deploy': ['off', 'on>off', 'off'],
    'both | accepted | rollback': ['off>on', 'on', 'off>on'],
    // CloudFormation keeps it on too when no factor was declared.
    'switch | none | deploy': ['on warn', 'on warn', 'on warn'],
    'switch | refused | deploy': ['on warn', 'on warn', 'on warn'],
    'switch | refused | rollback': ['on warn', 'on warn', 'on warn'],
    'switch | accepted | deploy': ['on warn', 'on warn', 'on warn'],
    'switch | accepted | rollback': ['on warn', 'on warn', 'on warn'],
    // Nothing says that the stack turned it on: no write, no mark.
    'write-only | none | deploy': ['off', 'on', 'on'],
    'write-only | none | rollback': ['off warn', 'on warn', 'on warn'],
    'write-only | refused | deploy': ['off', 'on', 'on'],
    'neither | none | deploy': ['off', 'on', 'on'],
    'neither | none | rollback': ['off', 'on', 'on'],
    'neither | refused | deploy': ['off', 'on', 'on'],
    // After an update, a second warning names the switch the restored template lacks.
    'neither | refused | rollback': ['off', 'on warn2', 'on warn'],
    // The failed update turned it on; the snapshot shows what to send back.
    'write-only | accepted | rollback': ['on>off', 'on>off', 'on'],
    'neither | accepted | rollback': ['on>off warn', 'on>off warn', 'on warn'],
  };
  const OWN: Record<string, Record<string, string[]>> = {
    [COGNITO]: {
      // The switch alone was recorded, and AWS showed it off before.
      'switch | none | rollback': ['on>off', 'on>off', 'on warn'],
      'write-only | refused | rollback': ['off warn', 'on warn', 'on warn'],
      'write-only | accepted | deploy': ['on warn', 'on warn', 'on warn'],
      'neither | accepted | deploy': ['on warn', 'on warn', 'on warn'],
    },
    [NAT_GATEWAY_ATTACHMENT_TYPES[3]]: {
      'switch | none | rollback': ['on warn2', 'on warn2', 'on warn'],
      'write-only | refused | rollback': ['off', 'on warn2', 'on warn'],
      'write-only | accepted | rollback': ['on warn2', 'on warn2', 'on warn'],
      'write-only | accepted | deploy': ['on>off warn', 'on>off warn', 'on warn'],
      'neither | accepted | deploy': ['on>off warn', 'on>off warn', 'on warn'],
    },
  };

  it.each(FEATURES.slice(3).map((f) => [f.type, f] as const))('%s', async (_type, f) => {
    const table: Record<string, string[]> = {};
    for (const record of RECORDS)
      for (const update of UPDATES)
        for (const command of ['deploy', 'rollback'] as const) {
          const cells: string[] = [];
          for (const hand of HANDS) cells.push(await outcomeOf(f, record, update, command, hand));
          table[`${record} | ${update} | ${command}`] = cells;
        }
    expect(table).toEqual({ ...SHARED, ...OWN[f.type] });
  });

  it.each(FEATURES.slice(3).map((f) => [f.type, f] as const))(
    '%s: the warning names what no successful deploy recorded',
    async (_type, f) => {
      const [property, on] = Object.entries(f.model(true))[0]!;
      const world = new World(f, true, { ...f.base, [f.writeOnly]: f.on[f.writeOnly] });
      await world.deploy({ ...f.base, ...f.on }, 'failed-landed');
      warned.mockClear();
      await world.deploy(false);
      expect(world.live).toBe(true);
      expect(warnings()).toHaveLength(1);
      expect(warnings()[0]).toContain(`AWS still holds ${property} ${String(on)}`);
      expect(warnings()[0]).toContain(`no successful deploy recorded ${property}, so`);
    }
  );

  it.each(FEATURES.slice(3).map((f) => [f.type, f] as const))(
    '%s: a failed update that sent it off does not own one turned on by hand',
    async (_type, f) => {
      const world = new World(f);
      const restored = world.record;
      const attempted = { ...f.base, ...f.model(false), [f.writeOnly]: f.on[f.writeOnly] };
      await world.deploy(attempted, 'failed-before');
      world.live = true;
      await world.rollback(attempted, restored);
      expect(world.live).toBe(true);
      expect(warnings()).toHaveLength(1);
    }
  );

  it('an unconfirmed removal of what a failed update turned on is not reported as done', async () => {
    const f = FEATURES[3]!;
    const world = new World(f);
    await world.deploy(true, 'failed-landed');
    warned.mockClear();
    await world.deploy(false, 'ignored');
    expect(world.live).toBe(true);
    expect(warnings()).toEqual([]);
    expect([...unsettledPropertiesOf(world.record)].sort()).toEqual(Object.keys(f.on).sort());
    await world.deploy(false);
    expect(world.live).toBe(false);
    expect(world.record.properties).toEqual(f.base);
  });

  it('rules only a failed update sent are named, whatever the template declares', async () => {
    const f = FEATURES[3]!;
    const world = new World(f);
    await world.deploy({ ...f.base, NatGatewayRules: RULES }, 'failed-landed');
    warned.mockClear();
    await world.deploy(false);
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain('asked for NatGatewayRules');
    expect(warnings()[0]).toContain('NatGatewaySupport is DISABLE');
    expect(unsettledPropertiesOf(world.record).size).toBe(0);
  });
});

describe('Cognito MFA evidence', () => {
  const removal = { op: 'remove', path: '/MfaConfiguration' } as const;
  const observed = { UserPoolId: ID, MfaConfiguration: 'OFF' };
  const unsettledProperties = new Set(['MfaConfiguration', 'EnabledMfas']);
  const send = (context: Parameters<typeof withCognitoMfaOff>[4]) =>
    withCognitoMfaOff([removal], { MfaConfiguration: 'OPTIONAL' }, {}, ID, context);

  it.each([
    ['another pool was off', { ...observed, UserPoolId: 'other' }],
    ['the snapshot names no pool', { MfaConfiguration: 'OFF' }],
    ['nothing was observed', undefined],
  ])('a rollback keeps MFA on when %s', (_label, restoredObservedProperties) => {
    expect(
      send({ replayingState: true, unsettledProperties, restoredObservedProperties })
    ).toEqual([removal]);
  });

  it('a deploy never takes OFF from the snapshot', () => {
    expect(send({ unsettledProperties, currentRecordObservedProperties: observed })).toEqual([
      removal,
    ]);
  });
});

describe('Cognito WebAuthn verification beside an unsettled EnabledMfas', () => {
  const verified = { UserPoolId: ID, WebAuthnUserVerification: 'required' };
  const factors = { EnabledMfas: ['SMS_MFA'] };
  const unsettledProperties = new Set(['EnabledMfas']);
  const clears = async (context: Parameters<typeof withCognitoRemovals>[5]) =>
    withCognitoRemovals([], {}, factors, ID, () => Promise.resolve(verified), {
      observedBeforeUpdate: verified,
      unsettledProperties,
      ...context,
    });

  it('a retried factor the template already had does not clear the verification', async () => {
    expect(await clears({ unsettledRecordedValues: factors })).toEqual([]);
  });

  it('a retried factor the template adds clears it, as the first attempt does', async () => {
    expect(await clears({})).toEqual([{ op: 'remove', path: '/WebAuthnUserVerification' }]);
  });

  it('an unsettled factor AWS already shows clears nothing', async () => {
    const shown = { WebAuthnFactorConfiguration: 'SINGLE_FACTOR' };
    const patch = await withCognitoRemovals([], shown, shown, ID, () => Promise.resolve(verified), {
      observedBeforeUpdate: verified,
      unsettledProperties: new Set(Object.keys(shown)),
    });
    expect(patch).toEqual([]);
  });

  it('a rollback of the failed factor puts back the verification it cleared', async () => {
    const desired: Bag = {};
    await restoreCognitoVerification(
      {},
      desired,
      {},
      ID,
      { replayingState: true, restoredObservedProperties: verified, unsettledProperties },
      () => Promise.resolve({ UserPoolId: ID }),
      vi.fn()
    );
    expect(desired).toEqual({ WebAuthnUserVerification: 'required' });
  });
});

describe('the other steps that read a key AWS never returns', () => {
  it('separates what a template recorded from what only a failed update sent', () => {
    const marked = { unsettledProperties: new Set(['K']) };
    expect([wasRecorded('K', {}, marked), mayBeHeld('K', {}, marked)]).toEqual([false, true]);
    const recorded = { ...marked, unsettledRecordedValues: { K: 1 } };
    expect([wasRecorded('K', {}, recorded), mayBeHeld('K', {}, recorded)]).toEqual([true, true]);
    expect([wasRecorded('K', { K: 1 }, undefined), mayBeHeld('K', { K: 1 }, undefined)]).toEqual([
      true,
      true,
    ]);
    const attempted = { ...recorded, previousIsAttempted: true as const };
    expect(wasRecorded('K', { K: 1 }, attempted)).toBe(false);
    expect([wasRecorded('K', { K: null }, undefined), mayBeHeld('K', {}, {})]).toEqual([
      false,
      false,
    ]);
  });

  const DATASYNC = 'AWS::DataSync::LocationObjectStorage';

  function serve(model: Bag, writeOnly: string[]): Op[][] {
    const patches: Op[][] = [];
    cfnSend.mockResolvedValue({
      Schema: JSON.stringify({ properties: {}, writeOnlyProperties: writeOnly }),
    });
    ccSend.mockImplementation((command: { constructor: { name: string }; input: Bag }) => {
      if (command.constructor.name === 'UpdateResourceCommand') {
        patches.push(JSON.parse(String(command.input['PatchDocument'])) as Op[]);
        return Promise.reject(new Error('stop after UpdateResource'));
      }
      return Promise.resolve({
        ResourceDescription: { Identifier: ID, Properties: JSON.stringify(model) },
      });
    });
    return patches;
  }

  async function resend(type: string, recorded: Bag, desired: Bag, names: string[], replay = false) {
    const provider = new CloudControlProvider();
    const unsettled = new Set(names);
    const previous = await settleUnsettledPrevious({
      provider,
      logicalId: 'R',
      physicalId: ID,
      resourceType: type,
      recordedProperties: recorded,
      names: unsettled,
      previous: recorded,
      desired,
    });
    await provider
      .update('R', ID, type, desired, previous, {
        unsettledProperties: unsettled,
        unsettledRecordedValues: Object.fromEntries(
          names.filter((n) => Object.hasOwn(recorded, n)).map((n) => [n, recorded[n]])
        ),
        ...(replay && { replayingState: true }),
      })
      .catch(() => undefined);
  }

  it('a NAT gateway switched off with its rules kept loses them on the retried removal', async () => {
    const patches = serve({ NatGatewaySupport: 'DISABLE' }, ['/properties/NatGatewayRules']);
    const recorded = { NatGatewaySupport: 'DISABLE', NatGatewayRules: RULES };
    await resend('AWS::NetworkManager::VpcAttachment', recorded, {}, Object.keys(recorded));
    expect(patches[0]).toEqual(FEATURES[0]!.off);
  });

  it('DataSync: a rollback re-sends the Subdirectory a failed update changed', async () => {
    const base = { AgentArns: ['agent'] };
    const patches = serve(base, ['/properties/Subdirectory']);
    await resend(
      DATASYNC,
      { ...base, Subdirectory: '/new' },
      { ...base, Subdirectory: '/old' },
      ['Subdirectory'],
      true
    );
    expect(patches[0]).toEqual([{ op: 'add', path: '/Subdirectory', value: '/old' }]);
  });
});
