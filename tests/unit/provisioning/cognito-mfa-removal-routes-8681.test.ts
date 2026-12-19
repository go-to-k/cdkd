import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

// go-to-k/cdkd#8681: a template that drops MfaConfiguration from a pool with
// MFA on. CloudFormation turns MFA OFF only when the previous template
// declared a factor (#1160, #8672; SMS_MFA measured for #8681). With MFA ON /
// OPTIONAL and no EnabledMfas (an SMS pool's default factor) it keeps MFA,
// with SmsConfiguration kept or removed beside it (us-east-1 2026-12-20). A
// rollback replay puts back an OFF observed before the failed deploy.
//
// Generated over the MFA shapes x removed keys x replay snapshot, and driven
// through BOTH routes' entry points: the SDK provider's update() and the Cloud
// Control update's Cognito patch step (withCognitoRemovals).

const mockSend = vi.fn();

vi.mock('@aws-sdk/client-cognito-identity-provider', async () => {
  const actual = await vi.importActual('@aws-sdk/client-cognito-identity-provider');
  return {
    ...actual,
    CognitoIdentityProviderClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

const { childLogger } = vi.hoisted(() => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn((): unknown => childLogger),
  };
  return { childLogger };
});

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    child: () => childLogger,
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

import { CognitoUserPoolProvider } from '../../../src/provisioning/providers/cognito-provider.js';
import { withCognitoRemovals } from '../../../src/provisioning/cc-cognito-removals.js';
import {
  CC_TOP_LEVEL_REMOVALS,
  refusalAppliesBeside,
  refusesRemoval,
} from '../../../src/provisioning/cc-top-level-removals.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';
import type { UpdateContext } from '../../../src/types/resource.js';

const POOL_ID = 'us-east-1_abc123';
const POOL_ARN = `arn:aws:cognito-idp:us-east-1:123456789012:userpool/${POOL_ID}`;
const SMS = { SnsCallerArn: 'arn:aws:iam::123456789012:role/sms', ExternalId: 'x' };

type Outcome = 'off' | 'kept' | 'none';
const LEVELS = ['ON', 'OPTIONAL'] as const;
// 'MESSAGE': the legacy email-OTP message and subject without EMAIL_OTP,
// which CloudFormation ignores (#8646), so no factor.
const FACTORS: ReadonlyArray<readonly string[] | 'MESSAGE' | undefined> = [
  undefined,
  'MESSAGE',
  ['SOFTWARE_TOKEN_MFA'],
  ['SMS_MFA'],
  ['EMAIL_OTP'],
  ['SMS_MFA', 'SOFTWARE_TOKEN_MFA'],
];
const KEYS = ['MfaConfiguration', 'EnabledMfas', 'SmsConfiguration'] as const;
const REMOVED: ReadonlyArray<ReadonlyArray<(typeof KEYS)[number]>> = [1, 2, 3, 4, 5, 6, 7].map(
  (mask) => KEYS.filter((_, i) => (mask >> i) & 1)
);
const SNAPSHOTS: ReadonlyArray<{ replay: boolean; observed?: string }> = [
  { replay: false },
  { replay: false, observed: 'OFF' }, // a template deploy never reads a restored snapshot
  { replay: true },
  { replay: true, observed: 'OFF' },
  { replay: true, observed: 'OPTIONAL' },
];

interface Case {
  name: string;
  previous: Record<string, unknown>;
  desired: Record<string, unknown>;
  context: UpdateContext | undefined;
  expected: Outcome;
}

function cases(): Case[] {
  const out: Case[] = [];
  for (const level of LEVELS)
    for (const factors of FACTORS)
      for (const removed of REMOVED)
        for (const snap of SNAPSHOTS) {
          const previous: Record<string, unknown> = { MfaConfiguration: level, SmsConfiguration: SMS };
          if (factors === 'MESSAGE') {
            previous['EmailAuthenticationMessage'] = 'code {####}';
            previous['EmailAuthenticationSubject'] = 'your code';
          } else if (factors) previous['EnabledMfas'] = [...factors];
          // The message rides with EnabledMfas: removed together, kept together.
          const desired = Object.fromEntries(
            Object.entries(previous).filter(
              ([key]) =>
                !removed.includes(key as (typeof KEYS)[number]) &&
                !(key.startsWith('EmailAuthentication') && removed.includes('EnabledMfas'))
            )
          );
          const factorKept = desired['EnabledMfas'] !== undefined;
          let expected: Outcome;
          if (!removed.includes('MfaConfiguration') || factorKept) expected = 'none';
          else if (factors && factors !== 'MESSAGE') expected = 'off';
          else expected = snap.replay && snap.observed === 'OFF' ? 'off' : 'kept';
          const context: UpdateContext | undefined = snap.replay
            ? {
                replayingState: true,
                ...(snap.observed
                  ? { restoredObservedProperties: { UserPoolId: POOL_ID, MfaConfiguration: snap.observed } }
                  : {}),
              }
            : snap.observed
              ? { restoredObservedProperties: { UserPoolId: POOL_ID, MfaConfiguration: snap.observed } }
              : undefined;
          out.push({
            name: `${level} ${JSON.stringify(factors ?? null)} -${removed.join('-')} ${JSON.stringify(snap)}`,
            previous,
            desired,
            context,
            expected,
          });
        }
  return out;
}

const CASES = cases();

interface SentCommand {
  constructor: { name: string };
  input: Record<string, unknown>;
}

describe('MFA removal outcome matches CloudFormation on both routes (#8681)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    childLogger.child.mockReturnValue(childLogger);
    mockSend.mockImplementation(async (cmd: SentCommand) =>
      cmd.constructor.name === 'DescribeUserPoolCommand' ? { UserPool: { Arn: POOL_ARN } } : {}
    );
  });

  it('covers every outcome in the generated population', () => {
    const counts = { off: 0, kept: 0, none: 0 };
    for (const c of CASES) counts[c.expected]++;
    expect(CASES).toHaveLength(LEVELS.length * FACTORS.length * REMOVED.length * SNAPSHOTS.length);
    expect(counts.off).toBeGreaterThan(0);
    expect(counts.kept).toBeGreaterThan(0);
    expect(counts.none).toBeGreaterThan(0);
  });

  it.each(CASES.map((c) => [c.name, c] as const))('SDK route: %s', async (_, c) => {
    const provider = new CognitoUserPoolProvider();
    await provider.update('Pool', POOL_ID, 'AWS::Cognito::UserPool', c.desired, c.previous, c.context);
    const off = mockSend.mock.calls
      .map((call) => call[0] as SentCommand)
      .filter((cmd) => cmd.constructor.name === 'SetUserPoolMfaConfigCommand')
      .some((cmd) => cmd.input['MfaConfiguration'] === 'OFF');
    const kept = childLogger.warn.mock.calls.some((call) =>
      String(call[0]).includes('the pool keeps MFA')
    );
    // Never both: a kept warning beside an OFF on the wire is the #8684 review's M1.
    expect(off && kept).toBe(false);
    const outcome: Outcome = off ? 'off' : kept ? 'kept' : 'none';
    expect(outcome).toBe(c.expected);
    if (c.expected === 'none') {
      expect(childLogger.warn.mock.calls.some((call) => String(call[0]).includes('turned MFA OFF'))).toBe(
        false
      );
    }
  });

  it.each(CASES.map((c) => [c.name, c] as const))('Cloud Control route: %s', async (_, c) => {
    const patch: JsonPatchOp[] = KEYS.filter(
      (key) => c.previous[key] !== undefined && c.desired[key] === undefined
    ).map((key) => ({ op: 'remove', path: `/${key}` }));
    const result = await withCognitoRemovals(
      patch,
      c.previous,
      c.desired,
      POOL_ID,
      () => Promise.resolve(undefined),
      c.context
    );
    const off = result.some(
      (op) => op.op === 'add' && op.path === '/MfaConfiguration' && op.value === 'OFF'
    );
    const kept = result.some((op) => op.op === 'remove' && op.path === '/MfaConfiguration');
    // A factor kept beside the removal never reaches the patch: the ledger refuses it.
    const row = CC_TOP_LEVEL_REMOVALS.get('AWS::Cognito::UserPool')!['MfaConfiguration']!;
    const refused =
      kept &&
      refusesRemoval(row) &&
      refusalAppliesBeside(
        row,
        (key) => c.desired[key] !== undefined,
        (key) => [c.previous[key], c.desired[key]]
      );
    const outcome: Outcome = off ? 'off' : kept && !refused ? 'kept' : 'none';
    expect(outcome).toBe(c.expected);
    expect(refused).toBe(c.desired['EnabledMfas'] !== undefined && c.desired['MfaConfiguration'] === undefined);
    // A restore from the snapshot sends OFF alone: no factor was declared to clear.
    if (off && c.previous['EnabledMfas'] === undefined) {
      expect(result.some((op) => op.path === '/EnabledMfas')).toBe(false);
    }
  });

  it('a snapshot of another pool never restores OFF on Cloud Control', async () => {
    const result = await withCognitoRemovals(
      [{ op: 'remove', path: '/MfaConfiguration' }],
      { MfaConfiguration: 'OPTIONAL', SmsConfiguration: SMS },
      { SmsConfiguration: SMS },
      POOL_ID,
      () => Promise.resolve(undefined),
      {
        replayingState: true,
        restoredObservedProperties: { UserPoolId: 'us-east-1_other', MfaConfiguration: 'OFF' },
      }
    );
    expect(result).toEqual([{ op: 'remove', path: '/MfaConfiguration' }]);
  });
});
