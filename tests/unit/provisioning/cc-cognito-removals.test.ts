/**
 * NoStaleText, NoSiblingLoss and VerificationParity in CdkdCognitoRemovals.tla
 * map to the actual patch delivered to Cloud Control (#8325, #8326).
 */
import { ccModelReadRetryDelays } from '../../../src/provisioning/cloud-control/read.js';
import { withCognitoRemovals } from '../../../src/provisioning/cc-cognito-removals.js';
import { keepRecordedCcRemovals } from '../../../src/deployment/rollback-executor/replay-cc-removal-keep.js';
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const warn = vi.fn();
const mockCloudControlSend = vi.fn();
const mockCloudFormationSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: {
      send: mockCloudControlSend,
      config: { region: vi.fn(async () => 'us-east-1') },
    },
    cloudFormation: { send: mockCloudFormationSend },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: (...args: unknown[]) => warn(...args),
    error: vi.fn(),
    child: () => child,
  };
  return { getLogger: () => child };
});

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { clearWriteOnlyPropertiesCache } from '../../../src/provisioning/write-only-properties.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';

type PatchOp = { op: string; path: string; value?: unknown };

function sent(name: string): Array<{ input: Record<string, string> }> {
  return mockCloudControlSend.mock.calls
    .map((c) => c[0] as { constructor: { name: string }; input: Record<string, string> })
    .filter((cmd) => cmd.constructor.name === name);
}

function patchSent(): PatchOp[] {
  const updates = sent('UpdateResourceCommand');
  expect(updates).toHaveLength(1);
  return JSON.parse(updates[0]!.input['PatchDocument']!) as PatchOp[];
}

function wireCloudControl(identifier: string, model: Record<string, unknown>): void {
  mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) => {
    switch (cmd.constructor.name) {
      case 'UpdateResourceCommand':
        return Promise.resolve({ ProgressEvent: { RequestToken: 'tok' } });
      case 'GetResourceRequestStatusCommand':
        return Promise.resolve({
          ProgressEvent: { OperationStatus: 'SUCCESS', Identifier: identifier },
        });
      case 'GetResourceCommand':
        return Promise.resolve({
          ResourceDescription: { Identifier: identifier, Properties: JSON.stringify(model) },
        });
      default:
        return Promise.resolve({});
    }
  });
}

let provider: CloudControlProvider;

beforeEach(() => {
  vi.clearAllMocks();
  clearWriteOnlyPropertiesCache();
  clearCreateOnlyPropertiesCache();
  mockCloudFormationSend.mockResolvedValue({
    Schema: JSON.stringify({
      properties: {},
      writeOnlyProperties: ['/properties/EnabledMfas'],
      readOnlyProperties: [],
    }),
  });

  provider = new CloudControlProvider();
});

const type = 'AWS::Cognito::UserPool';
const aliases = [
  ['EmailVerificationSubject', 'EmailSubject'],
  ['EmailVerificationMessage', 'EmailMessage'],
  ['SmsVerificationMessage', 'SmsMessage'],
] as const;
const template = 'VerificationMessageTemplate';
const defaults = { DefaultEmailOption: 'CONFIRM_WITH_CODE' };
type Bag = Record<string, unknown>;
async function update(previous: Bag, desired: Bag, live: Bag) {
  wireCloudControl('p', live);
  await provider.update('Pool', 'p', type, desired, previous);
  return patchSent();
}

describe('a changed top-level text beside the copy AWS prefers (#9692)', () => {
  const pool = (subject: string, tags: Bag = {}): Bag => ({
    EmailVerificationSubject: subject,
    [template]: { ...defaults },
    UserPoolTags: tags,
  });
  const readBack = (subject: string): Bag => ({
    ...pool(subject),
    [template]: { ...defaults, EmailSubject: subject },
  });
  const denyReads = () => {
    const answer = mockCloudControlSend.getMockImplementation()!;
    mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) =>
      cmd.constructor.name === 'GetResourceCommand'
        ? Promise.reject(Object.assign(new Error('denied'), { name: 'AccessDeniedException' }))
        : answer(cmd)
    );
  };
  it('removes the old copy in the same patch', async () => {
    const patch = await update(pool('one'), pool('two'), readBack('one'));
    expect(patch).toContainEqual({ op: 'remove', path: `/${template}/EmailSubject` });
    expect(patch.some((op) => op.path === '/EmailVerificationSubject')).toBe(true);
  });
  it('sends nothing when the model cannot be read', async () => {
    wireCloudControl('p', readBack('one'));
    denyReads();
    await expect(provider.update('Pool', 'p', type, pool('two'), pool('one'))).rejects.toThrow(
      'remove the other spelling AWS reads back'
    );
    expect(sent('UpdateResourceCommand')).toHaveLength(0);
  });
});

describe('an unchanged value beside another change of its block (#9692)', () => {
  it('goes out when the model cannot be read', async () => {
    const endpoint = (size: number): Bag => ({
      EngineName: 'sqlserver',
      MicrosoftSqlServerSettings: { ServerName: 'a.example.com', BcpPacketSize: size },
    });
    wireCloudControl('arn', {});
    const answer = mockCloudControlSend.getMockImplementation()!;
    mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) =>
      cmd.constructor.name === 'GetResourceCommand'
        ? Promise.reject(Object.assign(new Error('denied'), { name: 'AccessDeniedException' }))
        : answer(cmd)
    );
    await provider.update('E', 'arn', 'AWS::DMS::Endpoint', endpoint(2), endpoint(1));
    expect(patchSent().map((op) => op.path)).toEqual(['/MicrosoftSqlServerSettings']);
  });
});

describe('NoStaleText: both spellings of the same Cognito message (#8325)', () => {
  it('refuses a partial removal when the model is unavailable', async () => {
    const previous = { EmailVerificationSubject: 'obsolete' };
    await expect(
      withCognitoRemovals(
        [{ op: 'remove', path: '/EmailVerificationSubject' }],
        previous,
        {},
        'p',
        async () => undefined
      )
    ).rejects.toThrow('Could not read the Cognito verification message aliases');
  });
  it('never removes a mirror that was absent from the service model', async () => {
    const previous = { SmsVerificationMessage: 'obsolete' };
    expect(await update(previous, {}, previous)).toEqual([
      { op: 'remove', path: '/SmsVerificationMessage' },
    ]);
  });
  it('NoSiblingLoss: removes the old legacy mirror when replacing part of the template', async () => {
    const previous = { [template]: { ...defaults, EmailSubject: 'old', EmailMessage: 'keep' } };
    const desired = { [template]: { ...defaults, EmailMessage: 'keep' } };
    const patch = await update(previous, desired, {
      ...previous,
      EmailVerificationSubject: 'old',
      EmailVerificationMessage: 'keep',
    });
    expect(patch).toEqual([
      { op: 'add', path: '/' + template, value: desired[template] },
      { op: 'remove', path: '/EmailVerificationSubject' },
    ]);
  });
  it.each(aliases)(
    'drops the live nested mirror of removed %s without dropping its siblings',
    async (legacy, field) => {
      const old = { [legacy]: 'obsolete' };
      const live = { ...old, [template]: { ...defaults, [field]: 'obsolete', Other: 'keep' } };
      const patch = await update(old, {}, live);
      expect(patch).toEqual(
        expect.arrayContaining([
          { op: 'remove', path: '/' + legacy },
          { op: 'remove', path: '/' + template + '/' + field },
        ])
      );
      expect(patch).toHaveLength(2);
    }
  );
  it.each(aliases)('drops the live %s echo of the removed template', async (legacy, field) => {
    const old = { [template]: { ...defaults, [field]: 'obsolete' } };
    const patch = await update(old, {}, { ...old, [legacy]: 'obsolete' });
    expect(patch).toEqual(
      expect.arrayContaining([
        { op: 'remove', path: '/' + template },
        { op: 'remove', path: '/' + legacy },
      ])
    );
    expect(patch).toHaveLength(2);
  });
  it('keeps declared SMS and removes the two observed email aliases only once', async () => {
    const sms = { SmsVerificationMessage: 'keep' };
    const old = {
      ...sms,
      [template]: { ...defaults, EmailMessage: 'text', EmailSubject: 'subject' },
    };
    const patch = await update(old, sms, {
      ...old,
      EmailVerificationMessage: 'text',
      EmailVerificationSubject: 'subject',
    });
    expect(patch.map((op) => op.path).sort()).toEqual([
      '/EmailVerificationMessage',
      '/EmailVerificationSubject',
      '/' + template,
    ]);
  });
  it('does not remove an absent echo or double-remove a template already scheduled for removal', async () => {
    const old = {
      EmailVerificationSubject: 'subject',
      [template]: { EmailSubject: 'subject', SmsMessage: 'gone' },
    };
    const patch = await update(old, {}, old);
    expect(patch.map((op) => op.path).sort()).toEqual([
      '/EmailVerificationSubject',
      '/' + template,
    ]);
  });
  it('does not erase a replacement written through the other spelling', async () => {
    const old = { EmailVerificationSubject: 'subject' };
    const desired = { [template]: { ...defaults, EmailSubject: 'new' } };
    const patch = await update(old, desired, { ...old, [template]: { EmailSubject: 'subject' } });
    expect(patch).toContainEqual({ op: 'add', path: '/' + template, value: desired[template] });
    expect(patch).not.toContainEqual({ op: 'remove', path: '/' + template + '/EmailSubject' });
  });
});

describe('VerificationParity: last WebAuthn user verification setting (#8326)', () => {
  const key = 'WebAuthnUserVerification';
  const required = { [key]: 'required' };
  it('keeps the requirement when nothing else changes', async () => {
    wireCloudControl('p', required);
    const result = await provider.update('Pool', 'p', type, {}, required);
    expect(result.sentNothing).toBe(true);
    expect(sent('UpdateResourceCommand')).toEqual([]);
  });
  it('omits only the removal beside an unrelated change, including MFA OFF and a null sibling', async () => {
    const off = { MfaConfiguration: 'OFF' };
    const patch = await update(
      { ...required, ...off },
      { ...off, [key]: null, EnabledMfas: null, UserPoolTags: { audit: 'new' } },
      required
    );
    expect(patch).toEqual([{ op: 'add', path: '/UserPoolTags', value: { audit: 'new' } }]);
  });
  it.each([
    { EnabledMfas: [] },
    { EnabledMfas: ['SOFTWARE_TOKEN_MFA'] },
    { WebAuthnFactorConfiguration: 'SINGLE_FACTOR' },
    { WebAuthnRelyingPartyID: 'example.com' },
  ])('sends the removal beside %o', async (sibling) => {
    const old = { ...required, ...sibling };
    const patch = await update(old, sibling, old);
    expect(patch).toContainEqual({ op: 'remove', path: '/' + key });
    if ('EnabledMfas' in sibling)
      expect(patch).toContainEqual({ op: 'add', path: '/EnabledMfas', value: sibling.EnabledMfas });
  });
  it('still updates an explicitly declared value', async () => {
    expect(await update(required, { [key]: 'preferred' }, required)).toEqual([
      { op: 'add', path: '/' + key, value: 'preferred' },
    ]);
  });
});

describe('UserPool read failures and repeated changes', () => {
  const required = { WebAuthnUserVerification: 'required' };
  const preferred = { WebAuthnUserVerification: 'preferred' };
  const factor = { WebAuthnFactorConfiguration: 'SINGLE_FACTOR' };
  const subject = { EmailVerificationSubject: 'old subject' };
  it.each([
    ['AccessDeniedException', 1],
    ['ThrottlingException', 5],
  ] as const)('fails before sending a partial patch on %s', async (name, attempts) => {
    ccModelReadRetryDelays.sleep = () => Promise.resolve();
    try {
      mockCloudControlSend.mockRejectedValue(Object.assign(new Error('internal text'), { name }));
      await expect(provider.update('Pool', 'p', type, {}, subject)).rejects.toThrow(
        new RegExp(name + '.*Cognito verification settings.*nothing was sent')
      );
      expect(sent('GetResourceCommand')).toHaveLength(attempts);
      expect(sent('UpdateResourceCommand')).toHaveLength(0);
    } finally {
      delete ccModelReadRetryDelays.sleep;
    }
  });
  it('omits an already cleared path, keeping any cleanup of its surviving mirror', async () => {
    const patch = await update(subject, {}, { [template]: { EmailSubject: 'old subject' } });
    expect(patch).toEqual([{ op: 'remove', path: '/' + template + '/EmailSubject' }]);
  });
  it('sends nothing when both spellings already disappeared', async () => {
    wireCloudControl('p', { UserPoolId: 'p' });
    expect((await provider.update('Pool', 'p', type, {}, subject)).sentNothing).toBe(true);
    expect(sent('UpdateResourceCommand')).toHaveLength(0);
  });
  it('does not drop verification beside an SMS authentication message', async () => {
    const sms = { SmsAuthenticationMessage: 'Code {####}' };
    expect(await update(required, sms, required)).toEqual([
      { op: 'add', path: '/SmsAuthenticationMessage', value: sms.SmsAuthenticationMessage },
    ]);
  });
  it.each([
    ['required', true],
    ['preferred', false],
    [undefined, false],
  ] as const)(
    'checks the live observation before clearing a previously kept value (%s)',
    async (value, remove) => {
      wireCloudControl('p', { WebAuthnUserVerification: value });
      await provider.update('Pool', 'p', type, factor, {}, { observedBeforeUpdate: required });
      expect(
        patchSent().some((op) => op.op === 'remove' && op.path === '/WebAuthnUserVerification')
      ).toBe(remove);
    }
  );
  it('does not clear an unrecorded live requirement', async () => {
    expect(await update({}, factor, required)).toEqual([
      { op: 'add', path: '/WebAuthnFactorConfiguration', value: 'SINGLE_FACTOR' },
    ]);
  });
  it('ignores observations that identify a different pool', async () => {
    const other = { UserPoolId: 'other', ...required };
    wireCloudControl('p', required);
    await provider.update('Pool', 'p', type, factor, {}, { observedBeforeUpdate: other });
    expect(patchSent()).toEqual([
      { op: 'add', path: '/WebAuthnFactorConfiguration', value: 'SINGLE_FACTOR' },
    ]);
    await provider.update('Pool', 'p', type, {}, preferred, {
      replayingState: true,
      restoredObservedProperties: other,
    });
    expect(sent('UpdateResourceCommand')).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('could not verify the prior WebAuthnUserVerification')
    );
  });
  it('restores the confirmed requirement when rolling back a new preference', async () => {
    wireCloudControl('p', preferred);
    await provider.update('Pool', 'p', type, {}, preferred, {
      replayingState: true,
      restoredObservedProperties: required,
    });
    expect(patchSent()).toEqual([
      { op: 'add', path: '/WebAuthnUserVerification', value: 'required' },
    ]);
  });
  it('restores a cleared requirement on replay of a factor-only update', async () => {
    wireCloudControl('p', { UserPoolId: 'p' });
    await provider.update('Pool', 'p', type, {}, factor, {
      replayingState: true,
      restoredObservedProperties: required,
    });
    expect(patchSent()).toEqual(
      expect.arrayContaining([
        { op: 'remove', path: '/WebAuthnFactorConfiguration' },
        { op: 'add', path: '/WebAuthnUserVerification', value: 'required' },
      ])
    );
  });
  it('restores verification even when replay keeps the write-only factor', async () => {
    const record = {
      resourceType: type,
      physicalId: 'p',
      dependencies: [],
      attributes: {},
      provisionedBy: 'cc-api' as const,
    };
    const methods = { EnabledMfas: ['SOFTWARE_TOKEN_MFA'] };
    const kept: string[] = [];
    const restored = keepRecordedCcRemovals({
      held: kept,
      logicalId: 'Pool',
      resourceType: type,
      restored: { ...record, properties: {}, observedProperties: required },
      current: { ...record, properties: methods },
      viaCloudControl: true,
      warn,
    });
    expect(restored.properties).toEqual(methods);
    wireCloudControl('p', { UserPoolId: 'p' });
    await provider.update('Pool', 'p', type, restored.properties, methods, {
      replayingState: true,
      restoredObservedProperties: restored.observedProperties,
      replayKeptProperties: new Set(kept),
    });
    expect(patchSent()).toContainEqual({
      op: 'add',
      path: '/WebAuthnUserVerification',
      value: 'required',
    });
  });
  it('leaves an external removal alone when reverting a tag on an existing factor', async () => {
    const methods = { EnabledMfas: ['SOFTWARE_TOKEN_MFA'] };
    wireCloudControl('p', { UserPoolId: 'p' });
    await provider.update(
      'Pool',
      'p',
      type,
      methods,
      { ...methods, UserPoolTags: { tag: 'v' } },
      {
        replayingState: true,
        restoredObservedProperties: required,
      }
    );
    expect(patchSent().some((op) => op.path === '/WebAuthnUserVerification')).toBe(false);
  });
  it('keeps a stronger live requirement on replay of a factor-only update', async () => {
    wireCloudControl('p', required);
    await provider.update('Pool', 'p', type, {}, factor, {
      replayingState: true,
      restoredObservedProperties: preferred,
    });
    expect(patchSent()).toEqual([{ op: 'remove', path: '/WebAuthnFactorConfiguration' }]);
  });
  it('does not undo an explicit write that did not reach AWS', async () => {
    wireCloudControl('p', required);
    await provider.update('Pool', 'p', type, {}, preferred, {
      replayingState: true,
      restoredObservedProperties: { UserPoolId: 'p' },
    });
    expect(sent('UpdateResourceCommand')).toHaveLength(0);
  });
  it('restores a known absence during replay', async () => {
    wireCloudControl('p', preferred);
    await provider.update('Pool', 'p', type, {}, preferred, {
      replayingState: true,
      restoredObservedProperties: { UserPoolId: 'p' },
    });
    expect(patchSent()).toEqual([{ op: 'remove', path: '/WebAuthnUserVerification' }]);
  });
  it.each([undefined, '***', 'bad'] as const)(
    'never sends an invalid replay observation (%s)',
    async (value) => {
      wireCloudControl('p', preferred);
      await provider.update('Pool', 'p', type, {}, preferred, {
        replayingState: true,
        restoredObservedProperties: { WebAuthnUserVerification: value },
      });
      expect(sent('UpdateResourceCommand')).toHaveLength(0);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('could not verify the prior WebAuthnUserVerification')
      );
    }
  );
});

describe('a user pool client sends its token lifetimes together', () => {
  it('sends the declared unit with a changed validity', async () => {
    const previous = {
      UserPoolId: 'p',
      AccessTokenValidity: 30,
      TokenValidityUnits: { AccessToken: 'minutes' },
    };
    wireCloudControl('p|c', { ...previous, ClientId: 'c' });
    await provider.update(
      'Client',
      'p|c',
      'AWS::Cognito::UserPoolClient',
      { ...previous, AccessTokenValidity: 45 },
      previous
    );
    expect(patchSent()).toEqual([
      { op: 'add', path: '/AccessTokenValidity', value: 45 },
      { op: 'add', path: '/TokenValidityUnits', value: { AccessToken: 'minutes' } },
    ]);
  });
});
