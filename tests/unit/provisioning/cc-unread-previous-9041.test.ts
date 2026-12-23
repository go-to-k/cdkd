/**
 * go-to-k/cdkd#9041: Cloud Control turns a feature off only when the removal of its readable
 * switch comes with an empty write-only setting. After a failed update the previous side is AWS's
 * read-back, which never holds a write-only key, so a step asking `previous` alone sent the lone
 * removal and the feature stayed on.
 *
 * The histories are the TLC state space of CdkdUnreadRemoval.tla, driven through the engine's
 * convergence step and CloudControlProvider.update:
 * RemovalTurnsOff and SettledIsApplied.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

const { ccSend, cfnSend } = vi.hoisted(() => ({ ccSend: vi.fn(), cfnSend: vi.fn() }));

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
    warn: vi.fn(),
    error: vi.fn(),
    child: () => child,
  };
  return { getLogger: () => child };
});

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { NAT_GATEWAY_ATTACHMENT_TYPES } from '../../../src/provisioning/cc-nat-gateway-removals.js';
import { mayBeHeld, wasRecorded } from '../../../src/provisioning/cc-unread-previous.js';
import {
  restoreCognitoVerification,
  withCognitoMfaOff,
  withCognitoRemovals,
} from '../../../src/provisioning/cc-cognito-removals.js';
import { showsRemoved } from '../../../src/provisioning/cloud-control/late-apply-settle.js';
import { settleUnsettledPrevious } from '../../../src/deployment/unsettled-convergence.js';
import { withPendingRemovalReadds } from '../../../src/deployment/deploy-engine/update-in-place/pending-removal-readds.js';
import { updateWithRollbackRetry } from '../../../src/deployment/rollback-executor/replay-retry.js';
import {
  forwardUnsettledValuesFor,
  recordedUnsettledValues,
  unsettledContextOf,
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
  model: (on) => ({ NatGatewaySupport: on ? 'ENABLED' : 'DISABLED' }),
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
      return sends(ops, '/MfaConfiguration', 'OFF') && isEmptyWrite(ops, '/EnabledMfas')
        ? false
        : undefined;
    },
    off: [
      { op: 'add', path: '/MfaConfiguration', value: 'OFF' },
      { op: 'add', path: '/EnabledMfas', value: [] },
    ],
  },
];

type Outcome = 'ok' | 'failed-landed' | 'failed-before';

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

  recorded(properties: Bag): ResourceState {
    return {
      physicalId: ID,
      resourceType: this.f.type,
      properties,
      attributes: {},
      dependencies: [],
      provisionedBy: 'cc-api',
      observedProperties: this.model(),
    } as ResourceState;
  }

  model(): Bag {
    return { ...this.f.id, ...this.f.base, ...this.f.model(this.live) };
  }

  private serve(command: { constructor: { name: string }; input: Bag }): unknown {
    switch (command.constructor.name) {
      case 'UpdateResourceCommand': {
        const ops = JSON.parse(String(command.input['PatchDocument'])) as Op[];
        this.patches.push(ops);
        if (this.outcome !== 'failed-before') this.live = this.f.effect(ops) ?? this.live;
        return { ProgressEvent: { RequestToken: 'tok' } };
      }
      case 'GetResourceRequestStatusCommand':
        return {
          ProgressEvent:
            this.outcome === 'ok'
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
  async deploy(on: boolean, outcome: Outcome = 'ok'): Promise<void> {
    const desired = on ? { ...this.f.base, ...this.f.on } : { ...this.f.base };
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
        this.recorded(desired),
        withLeftUnsettled([], result)
      );
    } catch (error) {
      if (outcome === 'ok') throw error;
      this.record = withUnsettledProperties(this.record, [...names, ...marks]);
    }
    this.outcome = 'ok';
  }

  /** `cdkd rollback` of the failed update that sent `attempted`, over the saved record. */
  async rollback(attempted: Bag, restored: ResourceState): Promise<void> {
    const converge = unsettledContextOf(this.record, restored);
    await updateWithRollbackRetry(
      this.provider(),
      [
        'R',
        ID,
        this.f.type,
        restored.properties as Bag,
        this.record.properties as Bag,
        {
          replayingState: true,
          ...converge,
          unsettledRecordedValues: recordedUnsettledValues(
            this.record.properties,
            converge.unsettledProperties,
            undefined
          ),
          ...forwardUnsettledValuesFor(attempted, converge.unsettledProperties ?? []),
          restoredObservedProperties: restored.observedProperties,
        },
      ],
      'R',
      { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
      undefined,
      new Map(),
      (text) => text
    );
    this.record = restored;
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
});
afterEach(() => {
  vi.useRealTimers();
});

const STEPS = [true, false].flatMap((on) =>
  (['ok', 'failed-landed', 'failed-before'] as const).map((outcome) => ({ on, outcome }))
);
const HISTORIES = STEPS.flatMap((a) => STEPS.flatMap((b) => STEPS.map((c) => [a, b, c])));

describe.each(FEATURES.map((f) => [f.type, f] as const))('%s', (_type, f) => {
  it('RemovalTurnsOff: whatever failed before, removing both turns the feature off', async () => {
    const wrong: string[] = [];
    let turnedOff = 0;
    for (const history of HISTORIES) {
      const world = new World(f);
      for (const { on, outcome } of history) await world.deploy(on, outcome);
      const before = world.live;
      await world.deploy(false);
      if (before && !world.live) turnedOff++;
      if (world.live || unsettledPropertiesOf(world.record).size > 0)
        wrong.push(history.map((s) => `${s.on ? 'on' : 'off'}:${s.outcome}`).join(' '));
    }
    expect(wrong).toEqual([]);
    expect(turnedOff).toBeGreaterThan(50);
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

describe('Cognito keeps MFA on without a factor cdkd sent', () => {
  const removal = { op: 'remove', path: '/MfaConfiguration' } as const;
  const previous = { MfaConfiguration: 'OPTIONAL' };
  const observed = (level: string) => ({ UserPoolId: ID, MfaConfiguration: level });
  const marked = new Set(['MfaConfiguration', 'EnabledMfas']);
  const send = (context: Parameters<typeof withCognitoMfaOff>[4]) =>
    withCognitoMfaOff([removal], previous, {}, ID, context);

  it.each([
    ['the pool had MFA on before the failed update', observed('OPTIONAL')],
    ['another pool was off', { UserPoolId: 'other', MfaConfiguration: 'OFF' }],
    ['nothing was observed', undefined],
  ])('a factor only a failed update sent, and %s', (_label, baseline) => {
    for (const context of [
      { unsettledProperties: marked, currentRecordObservedProperties: baseline },
      {
        replayingState: true as const,
        unsettledProperties: marked,
        restoredObservedProperties: baseline,
      },
    ])
      expect(send(context)).toEqual([removal]);
  });

  it('a deploy with no attempted factor does not take OFF from the snapshot', () => {
    expect(
      send({
        unsettledProperties: new Set(['MfaConfiguration']),
        currentRecordObservedProperties: observed('OFF'),
      })
    ).toEqual([removal]);
  });

  it('a recorded factor turns MFA off whatever was observed', () => {
    expect(
      send({
        unsettledProperties: marked,
        unsettledRecordedValues: { EnabledMfas: ['SMS_MFA'] },
        currentRecordObservedProperties: observed('ON'),
      })
    ).toEqual(FEATURES.at(-1)!.off);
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
    expect([wasRecorded('K', { K: null }, undefined), mayBeHeld('K', {}, {})]).toEqual([
      false,
      false,
    ]);
  });

  const ASG = 'AWS::AutoScaling::AutoScalingGroup';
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
        ...(replay && { replayingState: true }),
      })
      .catch(() => undefined);
  }

  it('a NAT gateway switched off with its rules kept loses them on the retried removal', async () => {
    const patches = serve({ NatGatewaySupport: 'DISABLED' }, ['/properties/NatGatewayRules']);
    const recorded = { NatGatewaySupport: 'DISABLE', NatGatewayRules: RULES };
    await resend('AWS::NetworkManager::VpcAttachment', recorded, {}, Object.keys(recorded));
    expect(patches[0]).toEqual(FEATURES[0]!.off);
  });

  it('AutoScalingGroup: the retried removal of the unread singular still reaches the plural', async () => {
    const one = { TopicARN: 'arn:aws:sns:us-east-1:123456789012:one' };
    const base = { MinSize: '0', MaxSize: '1' };
    const patches = serve({ ...base, NotificationConfigurations: [one] }, []);
    await resend(ASG, { ...base, NotificationConfiguration: one }, base, [
      'NotificationConfiguration',
    ]);
    expect(patches[0]).toEqual([
      { op: 'remove', path: '/NotificationConfiguration' },
      { op: 'remove', path: '/NotificationConfigurations' },
    ]);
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
