import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

// go-to-k/cdkd#8646 class closure: an `EmailAuthenticationMessage` /
// `EmailAuthenticationSubject` WITHOUT the `EMAIL_OTP` factor is inert, as
// CloudFormation treats it (measured: the pool is created with MFA as declared
// and no email block). Generated over the MFA input space, every entry point
// that reads the message must answer for a bag exactly as for the bag without
// it: the request builder and its pre-flight / diff-side readers, the drift
// pair rule, create()'s AWS calls, and update()'s, with the message on the
// desired side, the previous side, or both. The one allowed difference is the
// silent bare-OFF reset a REMOVED message sends (for a pool an earlier release
// gave the email block). With EMAIL_OTP listed, the block carries the message.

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
import {
  buildMfaConfigRequest,
  hasMfaConfigProps,
  resolveSentMfaConfiguration,
} from '../../../src/provisioning/providers/cognito/mfa-request.js';
import { describeUnsupportedMfaCombination } from '../../../src/provisioning/providers/cognito/mfa-preflight.js';

const POOL_ID = 'us-east-1_abc123';
const TYPE = 'AWS::Cognito::UserPool';

type Bag = Record<string, unknown>;

const ENABLED_WITHOUT_EMAIL: unknown[] = [
  undefined,
  [],
  ['SOFTWARE_TOKEN_MFA'],
  ['SMS_MFA', 'SOFTWARE_TOKEN_MFA'],
  'SOFTWARE_TOKEN_MFA',
  '',
];
const ENABLED_WITH_EMAIL: unknown[] = [['EMAIL_OTP'], ['SOFTWARE_TOKEN_MFA', 'EMAIL_OTP']];
const MFA_CONFIGURATIONS: unknown[] = [undefined, 'OFF', 'OPTIONAL', 'ON', ''];
const WEB_AUTHN: Bag[] = [{}, { WebAuthnRelyingPartyID: 'example.com' }];
const MESSAGES: Bag[] = [
  { EmailAuthenticationMessage: 'code {####}' },
  { EmailAuthenticationSubject: 'Your code' },
  { EmailAuthenticationMessage: 'code {####}', EmailAuthenticationSubject: 'Your code' },
];

function bag(enabled: unknown, mfa: unknown, webAuthn: Bag): Bag {
  return {
    ...(enabled !== undefined && { EnabledMfas: enabled }),
    ...(mfa !== undefined && { MfaConfiguration: mfa }),
    ...webAuthn,
  };
}

function bags(enabledSet: unknown[]): Bag[] {
  return enabledSet.flatMap((enabled) =>
    MFA_CONFIGURATIONS.flatMap((mfa) => WEB_AUTHN.map((webAuthn) => bag(enabled, mfa, webAuthn)))
  );
}

const WITHOUT_EMAIL = bags(ENABLED_WITHOUT_EMAIL);
const WITH_EMAIL = bags(ENABLED_WITH_EMAIL);

const declared = (b: Bag): string => {
  const raw = b['MfaConfiguration'];
  return typeof raw === 'string' && raw.trim() !== '' ? raw : '';
};

interface SentCommand {
  constructor: { name: string };
  input: Record<string, unknown>;
}

function calls(): Array<[string, Record<string, unknown>]> {
  return mockSend.mock.calls.map((c) => {
    const cmd = c[0] as SentCommand;
    return [cmd.constructor.name, cmd.input];
  });
}

function turnedOffWarnings(): number {
  return childLogger.warn.mock.calls.filter((c) => String(c[0]).includes('cdkd turned MFA OFF'))
    .length;
}

/** The AWS calls and outcome of one provider operation. */
async function observe(run: () => Promise<unknown>): Promise<{
  calls: Array<[string, Record<string, unknown>]>;
  error: string | undefined;
  turnedOff: number;
}> {
  vi.clearAllMocks();
  childLogger.child.mockReturnValue(childLogger);
  mockSend.mockImplementation(async (cmd: SentCommand) => {
    switch (cmd.constructor.name) {
      case 'CreateUserPoolCommand':
        return { UserPool: { Id: POOL_ID, Arn: `arn:aws:cognito-idp:us-east-1:123456789012:userpool/${POOL_ID}` } };
      case 'DescribeUserPoolCommand':
        return { UserPool: { Id: POOL_ID, Arn: `arn:aws:cognito-idp:us-east-1:123456789012:userpool/${POOL_ID}` } };
      case 'GetUserPoolMfaConfigCommand':
        return { MfaConfiguration: 'OFF' };
      default:
        return {};
    }
  });
  let error: string | undefined;
  try {
    await run();
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }
  return { calls: calls(), error, turnedOff: turnedOffWarnings() };
}

const label = (b: Bag): string => JSON.stringify(b);

describe('email-OTP message without EMAIL_OTP is inert (#8646)', () => {
  let provider: CognitoUserPoolProvider;

  beforeEach(() => {
    provider = new CognitoUserPoolProvider();
  });

  it('the generated space covers every arm', () => {
    expect(WITHOUT_EMAIL).toHaveLength(60);
    expect(WITH_EMAIL).toHaveLength(20);
  });

  it('pure readers answer every bag as they answer it without the message', () => {
    for (const base of WITHOUT_EMAIL) {
      for (const message of MESSAGES) {
        const withMessage = { ...base, ...message };
        const d = declared(base);
        expect(buildMfaConfigRequest(POOL_ID, withMessage, undefined, d), label(withMessage)).toEqual(
          buildMfaConfigRequest(POOL_ID, base, undefined, d)
        );
        expect(hasMfaConfigProps(withMessage), label(withMessage)).toBe(hasMfaConfigProps(base));
        expect(resolveSentMfaConfiguration(withMessage, d), label(withMessage)).toBe(
          resolveSentMfaConfiguration(base, d)
        );
        expect(describeUnsupportedMfaCombination(withMessage, d), label(withMessage)).toBe(
          describeUnsupportedMfaCombination(base, d)
        );
      }
    }
  });

  it('the drift pair rule reads a message-only record as declaring no factor', async () => {
    const legacy = { MfaConfiguration: 'OFF', EnabledMfas: ['SOFTWARE_TOKEN_MFA'] };
    for (const base of WITHOUT_EMAIL) {
      for (const message of MESSAGES) {
        const withMessage = { ...base, ...message };
        expect(
          await provider.canonicalizeDriftPair(TYPE, legacy, legacy, withMessage),
          label(withMessage)
        ).toEqual(await provider.canonicalizeDriftPair(TYPE, legacy, legacy, base));
      }
    }
  });

  it('with EMAIL_OTP listed, the email block carries exactly the message and subject', () => {
    for (const base of WITH_EMAIL) {
      for (const message of [{}, ...MESSAGES]) {
        const withMessage = { ...base, ...message };
        const request = buildMfaConfigRequest(POOL_ID, withMessage, undefined, declared(base));
        expect(request?.EmailMfaConfiguration, label(withMessage)).toEqual({
          ...(message['EmailAuthenticationMessage'] !== undefined && {
            Message: message['EmailAuthenticationMessage'],
          }),
          ...(message['EmailAuthenticationSubject'] !== undefined && {
            Subject: message['EmailAuthenticationSubject'],
          }),
        });
      }
    }
  });

  it('create() sends the same AWS calls with and without the message', async () => {
    for (const base of WITHOUT_EMAIL) {
      for (const message of MESSAGES) {
        const withMessage = { ...base, ...message };
        const a = await observe(() => provider.create('Pool', TYPE, withMessage));
        const b = await observe(() => provider.create('Pool', TYPE, base));
        expect(a.calls, label(withMessage)).toEqual(b.calls);
        expect(a.error === undefined, label(withMessage)).toBe(b.error === undefined);
      }
    }
  });

  it('update() sends the same AWS calls with the message on the desired side, or on both', async () => {
    const message = MESSAGES[2]!;
    const previousBags = [{}, ...WITHOUT_EMAIL.filter((_, i) => i % 3 === 0)];
    for (const desired of WITHOUT_EMAIL) {
      for (const previous of previousBags) {
        const plain = await observe(() =>
          provider.update('Pool', POOL_ID, TYPE, desired, previous)
        );
        for (const [d, p] of [
          [{ ...desired, ...message }, previous],
          [{ ...desired, ...message }, { ...previous, ...message }],
        ] as const) {
          // A newly declared OFF beside a KEPT message is the legacy reset arm
          // (`clearsRemovedMfaConfig`), pinned in the 7128 table.
          const legacyOff =
            p !== previous && declared(desired) === 'OFF' && previous['MfaConfiguration'] !== 'OFF';
          if (legacyOff) continue;
          const got = await observe(() => provider.update('Pool', POOL_ID, TYPE, d, p));
          expect(got.calls, `${label(d)} <- ${label(p)}`).toEqual(plain.calls);
          expect(got.error === undefined, `${label(d)} <- ${label(p)}`).toBe(
            plain.error === undefined
          );
          expect(got.turnedOff, `${label(d)} <- ${label(p)}`).toBe(plain.turnedOff);
        }
      }
    }
  });

  it('update() with the message REMOVED differs only by one silent bare-OFF reset', async () => {
    const message = MESSAGES[2]!;
    const isReset = ([name, input]: [string, Record<string, unknown>]): boolean =>
      name === 'GetUserPoolMfaConfigCommand' ||
      (name === 'SetUserPoolMfaConfigCommand' &&
        Object.keys(input).sort().join(',') === 'MfaConfiguration,UserPoolId' &&
        input['MfaConfiguration'] === 'OFF');
    for (const desired of WITHOUT_EMAIL) {
      for (const previous of [{}, ...WITHOUT_EMAIL.filter((_, i) => i % 3 === 0)]) {
        const plain = await observe(() =>
          provider.update('Pool', POOL_ID, TYPE, desired, previous)
        );
        const removed = await observe(() =>
          provider.update('Pool', POOL_ID, TYPE, desired, { ...previous, ...message })
        );
        const where = `${label(desired)} <- ${label({ ...previous, ...message })}`;
        expect(removed.calls.filter((c) => !isReset(c)), where).toEqual(
          plain.calls.filter((c) => !isReset(c))
        );
        const resets = removed.calls.filter(isReset).length - plain.calls.filter(isReset).length;
        // The legacy reset goes out exactly when the rule says so, never twice.
        // Stated independently of `clearsRemovedMfaConfig`: the desired bag
        // resolves OFF (absent or a usable OFF) and declares no MFA property.
        const resolvesOff =
          desired['MfaConfiguration'] === undefined || declared(desired) === 'OFF';
        const expectsReset =
          resolvesOff &&
          !hasMfaConfigProps(desired) &&
          // The #1160 arm already sends the one reset when the previous pool had MFA on.
          plain.calls.filter(isReset).length === 0 &&
          // A removed ON / OPTIONAL with no factor keeps MFA, and an OFF reset
          // would turn it off (#8681).
          (desired['MfaConfiguration'] !== undefined ||
            (previous['MfaConfiguration'] !== 'ON' && previous['MfaConfiguration'] !== 'OPTIONAL')) &&
          removed.error === undefined;
        expect(resets, where).toBe(expectsReset ? 2 : 0);
        expect(removed.turnedOff, where).toBe(plain.turnedOff);
      }
    }
  });
});
