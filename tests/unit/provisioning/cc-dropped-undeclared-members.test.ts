import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, it, expect } from 'vite-plus/test';
import { appliedModel } from '../../../src/provisioning/cc-patch-model.js';
import { droppedMembersNamedIn } from '../../../src/provisioning/cc-read-model-refusals.js';
import { CC_READ_MODEL_ROWS } from '../../../src/provisioning/cc-read-model-rows.js';
import {
  readModelReconcilingSend,
  type AttemptSides,
} from '../../../src/provisioning/cloud-control/read-model-reconcile.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';

type Bag = Record<string, unknown>;

const missing = (name: string): string =>
  `The new template must include all the properties specified in the previous template, property "${name}" missing`;

/** Answers as the EKS handler does: a member the live model shows must stay in the request. */
async function drive(args: {
  type: string;
  live: Bag;
  desired: Bag;
  previous: Bag;
  patch: JsonPatchOp[];
  attempts?: AttemptSides;
  refuse?: (sent: Bag) => string | undefined;
}) {
  const sent: Bag[] = [];
  const send = readModelReconcilingSend({
    resourceType: args.type,
    desired: args.desired,
    previous: args.previous,
    attempts: args.attempts,
    readLiveModel: () => Promise.resolve(structuredClone(args.live)),
    requireModel: () => Promise.reject(new Error('unreadable')),
    owner: {},
    schema: () => Promise.resolve(undefined),
    send: (ops) => {
      const model = appliedModel(args.live, ops)!;
      sent.push(model);
      const refuse =
        args.refuse ??
        ((m: Bag) => {
          for (const [key, held] of Object.entries(args.live)) {
            if (held === null || typeof held !== 'object' || Array.isArray(held)) continue;
            const gone = Object.keys(held).find((k) => !Object.hasOwn((m[key] ?? {}) as Bag, k));
            if (gone !== undefined) return missing(gone);
          }
          return undefined;
        });
      const text = refuse(model);
      return text === undefined
        ? Promise.resolve('done')
        : Promise.reject(
            Object.assign(new Error(`UPDATE failed for C: ${text}`), {
              name: 'CloudControlOperationFailedError',
              ccOperation: 'UPDATE',
              ccErrorCode: 'InvalidRequest',
            })
          );
    },
  });
  const outcome = await send(args.patch).catch((error: unknown) => error);
  return { sent, outcome };
}

describe('AWS::EKS::Cluster ResourcesVpcConfig', () => {
  const type = 'AWS::EKS::Cluster';
  const own = { SubnetIds: ['subnet-1'], EndpointPublicAccess: true };
  const live = {
    Version: '1.35',
    ResourcesVpcConfig: {
      ...own,
      EndpointPrivateAccess: false,
      PublicAccessCidrs: ['0.0.0.0/0'],
      SecurityGroupIds: [],
    },
  };

  it('keeps the members AWS filled in on the first request', async () => {
    const value = { ...own, EndpointPrivateAccess: true };
    const { sent, outcome } = await drive({
      type,
      live,
      previous: { ResourcesVpcConfig: { ...own, EndpointPrivateAccess: false } },
      desired: { ResourcesVpcConfig: value },
      patch: [{ op: 'add', path: '/ResourcesVpcConfig', value }],
    });
    expect(outcome).toBe('done');
    expect(sent.map((m) => m['ResourcesVpcConfig'])).toEqual([
      { ...value, PublicAccessCidrs: ['0.0.0.0/0'], SecurityGroupIds: [] },
    ]);
  });

  describe('a cluster whose public endpoint is off, so it reads no CIDR back', () => {
    const closed = { SubnetIds: ['subnet-1'], EndpointPublicAccess: false };
    const refuse = (m: Bag) => {
      const cidrs = (m['ResourcesVpcConfig'] as Bag)['PublicAccessCidrs'] as string[] | undefined;
      if (cidrs === undefined) return missing('PublicAccessCidrs');
      const open = (m['ResourcesVpcConfig'] as Bag)['EndpointPublicAccess'] === true;
      return open && cidrs.length === 0 ? 'The publicAccessCidrs list should not be empty' : undefined;
    };
    const change = (value: Bag, before: Bag, patch?: JsonPatchOp[], attempts?: AttemptSides) =>
      drive({
        type,
        live: { ResourcesVpcConfig: { ...closed, PublicAccessCidrs: [] } },
        previous: { ResourcesVpcConfig: before },
        desired: { ResourcesVpcConfig: value },
        patch: patch ?? [{ op: 'add', path: '/ResourcesVpcConfig', value }],
        attempts,
        refuse,
      });
    const cidrsOf = (sent: Bag[]) => (sent.at(-1)!['ResourcesVpcConfig'] as Bag)['PublicAccessCidrs'];

    it.each<[string, JsonPatchOp[] | undefined]>([
      ['the whole object', undefined],
      [
        'one member',
        [{ op: 'add', path: '/ResourcesVpcConfig/EndpointPublicAccess', value: true }],
      ],
    ])('opens it with the default, as %s', async (_name, patch) => {
      const { sent, outcome } = await change({ ...closed, EndpointPublicAccess: true }, closed, patch);
      expect(outcome).toBe('done');
      expect(sent).toHaveLength(1);
      expect(cidrsOf(sent)).toEqual(['0.0.0.0/0']);
    });

    it('opens it after a failed update, when the previous side is the live read', async () => {
      const read = { ...closed, PublicAccessCidrs: [] };
      const { sent, outcome } = await change({ ...closed, EndpointPublicAccess: true }, read);
      expect(outcome).toBe('done');
      expect(cidrsOf(sent)).toEqual(['0.0.0.0/0']);
    });

    it.each([
'unsettledRecordedValues', 'unsettledForwardValues', 'restoredObservedProperties', 'observedBeforeUpdate'])(
      'stays refused where %s holds a narrower list',
      async (side) => {
        const read = { ...closed, PublicAccessCidrs: [] };
        const narrowed = { ResourcesVpcConfig: { ...closed, PublicAccessCidrs: ['203.0.113.0/24'] } };
        const { sent, outcome } = await change(
          { ...closed, EndpointPublicAccess: true },
          read,
          undefined,
          { [side]: narrowed }
        );
        expect((outcome as Error).message).toContain('should not be empty');
        expect(JSON.stringify(sent)).not.toContain('0.0.0.0/0');
      }
    );

    it('keeps the list empty while the endpoint stays off', async () => {
      const { sent } = await change({ ...closed, EndpointPrivateAccess: true }, closed);
      expect(cidrsOf(sent)).toEqual([]);
    });

    it('never opens it wider than the template says', async () => {
      const own = ['203.0.113.0/24'];
      const open = { ...closed, EndpointPublicAccess: true };
      const declared = await change({ ...open, PublicAccessCidrs: own }, closed);
      expect(cidrsOf(declared.sent)).toEqual(own);
      const dropped = await change(open, { ...closed, PublicAccessCidrs: own });
      expect((dropped.outcome as Error).message).toContain('should not be empty');
      expect(JSON.stringify(dropped.sent)).not.toContain('0.0.0.0/0');
    });

    it('rolls back a refused update that declared a list AWS never took', async () => {
      const read = { ...closed, PublicAccessCidrs: [] };
      const forward = { ...closed, EndpointPublicAccess: true, PublicAccessCidrs: ['203.0.113.0/24'] };
      const { sent, outcome } = await change(closed, read, undefined, {
        attemptsKnown: new Set(['ResourcesVpcConfig']),
        unsettledRecordedValues: { ResourcesVpcConfig: closed },
        unsettledForwardValues: { ResourcesVpcConfig: forward },
      });
      expect(outcome).toBe('done');
      expect(cidrsOf(sent)).toEqual([]);
    });
  });

  it('sends a declared value over the held one', async () => {
    const value = { ...own, PublicAccessCidrs: ['203.0.113.0/24'] };
    const { sent } = await drive({
      type,
      live,
      previous: { ResourcesVpcConfig: own },
      desired: { ResourcesVpcConfig: value },
      patch: [{ op: 'add', path: '/ResourcesVpcConfig', value }],
    });
    expect(sent[0]!['ResourcesVpcConfig']).toMatchObject({ PublicAccessCidrs: ['203.0.113.0/24'] });
  });

  it('reverts a refused update whose added member AWS never took', async () => {
    const { sent, outcome } = await drive({
      type,
      live,
      previous: { ResourcesVpcConfig: { ...own, PublicAccessCidrs: ['203.0.113.0/24'] } },
      desired: { Version: '1.35', ResourcesVpcConfig: own },
      patch: [
        { op: 'remove', path: '/ResourcesVpcConfig/PublicAccessCidrs' },
        { op: 'add', path: '/Version', value: '1.35' },
      ],
    });
    expect(outcome).toBe('done');
    expect(sent).toEqual([live]);
  });

  it('leaves a declared restriction the template drops to be refused, never kept silently', async () => {
    const restricted = { ...own, PublicAccessCidrs: ['203.0.113.0/24'] };
    const { sent, outcome } = await drive({
      type,
      live: { ResourcesVpcConfig: { ...restricted, SecurityGroupIds: [] } },
      previous: { ResourcesVpcConfig: restricted },
      desired: { ResourcesVpcConfig: own },
      patch: [{ op: 'add', path: '/ResourcesVpcConfig', value: own }],
    });
    expect((outcome as Error).message).toContain('"PublicAccessCidrs" missing');
    expect(sent.every((m) => !('PublicAccessCidrs' in (m['ResourcesVpcConfig'] as Bag)))).toBe(true);
  });

  it.each<[string, unknown, unknown]>([
    ['ControlPlaneEgressMode', 'AWS_MANAGED', 'CUSTOMER_MANAGED'],
    ['EndpointPrivateAccess', false, true],
    ['EndpointPublicAccess', true, false],
    ['PublicAccessCidrs', ['0.0.0.0/0'], ['203.0.113.0/24']],
    ['SecurityGroupIds', [], ['sg-1']],
  ])('keeps a dropped %s only at its default', async (name, byDefault, other) => {
    const value = { SubnetIds: ['subnet-1', 'subnet-2'] };
    for (const [held, kept] of [
      [byDefault, true],
      [other, false],
    ] as const) {
      const before = { SubnetIds: ['subnet-1'], [name]: held };
      const { sent, outcome } = await drive({
        type,
        live: { ResourcesVpcConfig: before },
        previous: { ResourcesVpcConfig: before },
        desired: { ResourcesVpcConfig: value },
        patch: [{ op: 'add', path: '/ResourcesVpcConfig', value }],
      });
      expect(outcome === 'done').toBe(kept);
      expect(sent.some((m) => name in (m['ResourcesVpcConfig'] as Bag))).toBe(kept);
    }
  });
});

describe('a rollback, whose previous side is the live read', () => {
  const recorded = { SubnetIds: ['subnet-1'], EndpointPrivateAccess: false };
  const restricted = ['203.0.113.0/24'];
  const revert = (attempts: AttemptSides) => {
    const live = { ResourcesVpcConfig: { ...recorded, PublicAccessCidrs: restricted } };
    return drive({
      type: 'AWS::EKS::Cluster',
      live,
      previous: live,
      desired: { ResourcesVpcConfig: recorded },
      patch: [{ op: 'remove', path: '/ResourcesVpcConfig/PublicAccessCidrs' }],
      attempts,
    });
  };
  const sides = (forward: Bag): AttemptSides => ({
    attemptsKnown: new Set(['ResourcesVpcConfig']),
    unsettledRecordedValues: { ResourcesVpcConfig: recorded },
    unsettledForwardValues: { ResourcesVpcConfig: { ...recorded, ...forward } },
  });

  it('keeps a member neither side of the failed update held', async () => {
    const { sent, outcome } = await revert(sides({ EndpointPrivateAccess: true }));
    expect(outcome).toBe('done');
    expect(sent[0]!['ResourcesVpcConfig']).toMatchObject({ PublicAccessCidrs: restricted });
  });

  it('stays refused over a member the failed update sent', async () => {
    const { outcome } = await revert(sides({ PublicAccessCidrs: restricted }));
    expect((outcome as Error).message).toContain('"PublicAccessCidrs" missing');
  });

  it('stays refused over a sent member the record holds as null', async () => {
    const { outcome } = await revert({
      ...sides({ PublicAccessCidrs: restricted }),
      unsettledRecordedValues: { ResourcesVpcConfig: { ...recorded, PublicAccessCidrs: null } },
    });
    expect((outcome as Error).message).toContain('"PublicAccessCidrs" missing');
  });

  it('stays refused while an earlier update may have sent it', async () => {
    const { attemptsKnown: _unknown, ...rest } = sides({ EndpointPrivateAccess: true });
    expect(((await revert(rest)).outcome as Error).message).toContain('"PublicAccessCidrs" missing');
  });
});

it('never writes a masked member back', () => {
  const type = 'AWS::EC2::VerifiedAccessTrustProvider';
  const write = { ClientId: 'b' };
  const live = { OidcOptions: { ClientId: 'a', ClientSecret: 'REDACTED', Scope: 'openid' } };
  const patch: JsonPatchOp[] = [{ op: 'add', path: '/OidcOptions', value: write }];
  expect(
    droppedMembersNamedIn(type, ['Scope is missing'], patch, { OidcOptions: write }, {}, live)
  ).toEqual([{ op: 'add', path: '/OidcOptions/Scope', value: 'openid' }]);
});

describe('a refusal naming a member a whole-object write dropped', () => {
  const live = { Config: { Mode: 'a', Tier: 'std', Zone: 'z' } };
  const base = {
    type: 'AWS::Test::Type',
    live,
    previous: { Config: { Mode: 'a' } },
    desired: { Config: { Mode: 'b' } },
    patch: [{ op: 'add', path: '/Config', value: { Mode: 'b' } }] as JsonPatchOp[],
  };

  it('is answered once, with every dropped member as AWS holds it', async () => {
    const { sent, outcome } = await drive(base);
    expect(outcome).toBe('done');
    expect(sent).toEqual([
      { Config: { Mode: 'b' } },
      { Config: { Mode: 'b', Tier: 'std', Zone: 'z' } },
    ]);
  });

  it('is not answered when it names no dropped member', async () => {
    const { sent } = await drive({ ...base, refuse: () => 'Mode b is not valid' });
    expect(sent).toHaveLength(1);
  });

  it('is not answered for a member the previous template declared', async () => {
    const { sent } = await drive({
      ...base,
      previous: { Config: { Mode: 'a', Tier: 'std', Zone: 'z' } },
    });
    expect(sent).toHaveLength(1);
  });

  it('converges on every object property of the registry', async () => {
    const { types } = JSON.parse(
      readFileSync(
        join(resolve(__dirname, '../../..'), 'tests/fixtures/cfn-registry-property-shapes.json'),
        'utf8'
      )
    ) as { types: Record<string, Record<string, string> | null> };
    const wrong: string[] = [];
    let checked = 0;
    for (const [type, shapes] of Object.entries(types)) {
      if (CC_READ_MODEL_ROWS.has(type)) continue;
      const members = Object.keys(shapes ?? {}).filter((path) => /^\w+$/.test(path));
      for (const key of members.filter((path) => shapes![path] === 'object')) {
        const held = { Cdkd8Own: 'a', Cdkd8Filled: 'x' };
        const value = { Cdkd8Own: 'b' };
        const { sent } = await drive({
          type,
          live: { [key]: held },
          previous: { [key]: { Cdkd8Own: 'a' } },
          desired: { [key]: value },
          patch: [{ op: 'add', path: `/${key}`, value }],
        });
        checked++;
        const last = JSON.stringify(sent.at(-1));
        if (last !== JSON.stringify({ [key]: { ...value, Cdkd8Filled: 'x' } })) {
          wrong.push(`${type}.${key}`);
        }
      }
    }
    expect(wrong).toEqual([]);
    expect(checked).toBeGreaterThan(1000);
  });
});
