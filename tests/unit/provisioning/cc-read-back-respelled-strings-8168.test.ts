import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { stringify as stringifyYaml } from 'yaml';

// go-to-k/cdkd#8168 (measured, us-east-1): an Amplify app declaring
// `CustomHeaders` as YAML reads back the inner JSON array. A patch that leaves
// the key alone (a Description change) re-sent that spelling, and UpdateApp
// refused it ("Invalid spec, yaml parsing error: Invalid spec, top level must
// be key value pairs"); the same patch plus `replace /CustomHeaders` with the
// declared YAML succeeded, and CloudFormation's UpdateApp carries the declared
// YAML. Layer 1 is the measured row (sent up front); layer 2 is the class net
// (one re-send after a content refusal, document strings only).

const mockCloudControlSend = vi.hoisted(() => vi.fn());
const mockCloudFormationSend = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: {
      send: mockCloudControlSend,
      config: { region: () => Promise.resolve('us-east-1') },
    },
    cloudFormation: { send: mockCloudFormationSend },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(() => child),
  };
  return { getLogger: () => ({ ...child, child: () => child }) };
});

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import {
  clearRemovableMembersCache,
  retryDebugLogs,
  sendWithEmptyKeyRetry,
} from '../../../src/provisioning/cc-model-validation-empty-key-retry.js';
import {
  CC_READ_BACK_RESPELLED_KEYS,
  isDocumentString,
  replaceableKeysOf,
  respelledDocumentReplaces,
  withMeasuredRespelledKeysDeclared,
} from '../../../src/provisioning/cc-read-back-respelled-strings.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';
import { CREATE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/create-only-snapshot.generated.js';
import { READ_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/read-only-snapshot.generated.js';
import { immutablePathsBeyondSchema } from '../../../src/provisioning/cc-update-immutable-paths.js';
import { clearWriteOnlyPropertiesCache } from '../../../src/provisioning/write-only-properties.js';
import { clearReadOnlyPropertiesCache } from '../../../src/provisioning/read-only-properties.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';

type Bag = Record<string, unknown>;

const AMPLIFY = 'AWS::Amplify::App';
// The measured spellings, verbatim.
const DECLARED_YAML =
  "customHeaders:\n  - pattern: '**'\n    headers:\n      - key: X-Test\n        value: v\n";
const READ_BACK_JSON = '[{"pattern":"**","headers":[{"key":"X-Test","value":"v"}]}]';
const AMPLIFY_MESSAGE =
  'Invalid request provided: Invalid spec, yaml parsing error: Invalid spec, top level must be ' +
  'key value pairs (Service: Amplify, Status Code: 400, Request ID: ce79dbb1-4801-4d36-bd11-8e0a291a8213)';
const LIVE: Bag = { Name: 'app', Description: 'd0', CustomHeaders: READ_BACK_JSON };
const DESIRED: Bag = { Name: 'app', Description: 'd1', CustomHeaders: DECLARED_YAML };
const DESCRIPTION: JsonPatchOp = { op: 'replace', path: '/Description', value: 'd1' };
const DECLARED: JsonPatchOp = { op: 'replace', path: '/CustomHeaders', value: DECLARED_YAML };

/** The update's FAILED event, as cloud-control/wait.ts throws it. */
const failed = (text: string, code: string | undefined = 'InvalidRequest'): Error =>
  Object.assign(new Error(`UPDATE failed for App: ${text}`), {
    name: 'CloudControlOperationFailedError',
    ccOperation: 'UPDATE',
    ccErrorCode: code,
  });

const NONE = (): Promise<undefined> => Promise.resolve(undefined);
const ANY_KEY = (): Promise<(key: string) => boolean> => Promise.resolve(() => true);

/** Drive `sendWithEmptyKeyRetry` as update.ts does on a deploy; the first send fails with `error`. */
async function drive(
  input: { patch: JsonPatchOp[]; desired: Bag; live: Bag; error?: Error },
  overrides: Partial<Parameters<typeof sendWithEmptyKeyRetry>[0]> = {}
): Promise<{ sent: JsonPatchOp[][]; outcome: 'ok' | Error }> {
  const sent: JsonPatchOp[][] = [];
  let outcome: 'ok' | Error = 'ok';
  try {
    await sendWithEmptyKeyRetry({
      patch: input.patch,
      desired: input.desired,
      removable: NONE,
      namedRemovable: NONE,
      replaceable: ANY_KEY,
      retryNamedUndeclaredMembers: true,
      readLiveModel: () => Promise.resolve(structuredClone(input.live)),
      send: (ops) => {
        sent.push([...ops]);
        return sent.length === 1 && input.error !== undefined
          ? Promise.reject(input.error)
          : Promise.resolve('done');
      },
      onRetry: () => undefined,
      ...overrides,
    });
  } catch (error) {
    outcome = error as Error;
  }
  return { sent, outcome };
}

describe('layer 1: the measured AWS::Amplify::App row (go-to-k/cdkd#8168)', () => {
  it('sends the declared CustomHeaders up front beside a Description change', async () => {
    const logged: string[][] = [];
    const { sent, outcome } = await drive(
      { patch: [DESCRIPTION], desired: DESIRED, live: LIVE },
      { resourceType: AMPLIFY, onDeclaredSpellingSent: (paths) => logged.push([...paths]) }
    );
    expect(outcome).toBe('ok');
    expect(sent).toEqual([[DESCRIPTION, DECLARED]]);
    expect(logged).toEqual([['/CustomHeaders']]);
  });

  it('leaves the key to an op that writes it', () => {
    const patch: JsonPatchOp[] = [{ op: 'replace', path: '/CustomHeaders', value: 'x: 1\n' }];
    expect(withMeasuredRespelledKeysDeclared(AMPLIFY, patch, DESIRED, LIVE)).toBe(patch);
    const removal: JsonPatchOp[] = [{ op: 'remove', path: '/CustomHeaders' }];
    expect(withMeasuredRespelledKeysDeclared(AMPLIFY, removal, {}, LIVE)).toBe(removal);
  });

  it('adds nothing when the spellings agree, the key is undeclared, or nothing was read', () => {
    const same = { ...LIVE, CustomHeaders: DECLARED_YAML };
    expect(withMeasuredRespelledKeysDeclared(AMPLIFY, [DESCRIPTION], DESIRED, same)).toEqual([
      DESCRIPTION,
    ]);
    expect(withMeasuredRespelledKeysDeclared(AMPLIFY, [DESCRIPTION], DESIRED, undefined)).toEqual([
      DESCRIPTION,
    ]);
    expect(
      withMeasuredRespelledKeysDeclared('AWS::Other::Type', [DESCRIPTION], DESIRED, LIVE)
    ).toEqual([DESCRIPTION]);
  });

  it('rides beside the #8078 empty-member removal, and the #8145 loop never drops it', async () => {
    // The read model also holds an undeclared empty list, removed up front.
    const live = { ...LIVE, EnvironmentVariables: [] };
    const removeEmpty: JsonPatchOp = { op: 'remove', path: '/EnvironmentVariables' };
    const ok = await drive(
      { patch: [DESCRIPTION], desired: DESIRED, live },
      { resourceType: AMPLIFY, removable: () => Promise.resolve(() => true) }
    );
    expect(ok.sent).toEqual([[DESCRIPTION, DECLARED, removeEmpty]]);
    // A refusal naming the removal (#8145) AND the declared key: only the
    // removal is dropped; the declared spelling is the base request's.
    const error = failed(
      'Updates are not allowed for property - EnvironmentVariables, customHeaders invalid'
    );
    const dropped: string[][] = [];
    const refused = await drive(
      { patch: [DESCRIPTION], desired: DESIRED, live, error },
      {
        resourceType: AMPLIFY,
        removable: () => Promise.resolve(() => true),
        onRemovalRefused: (paths) => dropped.push([...paths]),
      }
    );
    expect(refused.outcome).toBe('ok');
    expect(dropped).toEqual([['/EnvironmentVariables']]);
    expect(refused.sent).toEqual([[DESCRIPTION, DECLARED, removeEmpty], [DESCRIPTION, DECLARED]]);
  });

  it('removes the read-back value of an UNDECLARED key, as CloudFormation omits it (measured)', async () => {
    // After CustomHeaders left the template AWS kept the headers, and every
    // later update re-sent the read-back JSON and failed until the app was
    // recreated; with `remove /CustomHeaders` the update succeeds and AWS
    // keeps them (measured, us-east-1).
    const undeclared = { Name: 'app', Description: 'd1' };
    const REMOVE: JsonPatchOp = { op: 'remove', path: '/CustomHeaders' };
    expect(withMeasuredRespelledKeysDeclared(AMPLIFY, [DESCRIPTION], undeclared, LIVE)).toEqual([
      DESCRIPTION,
      REMOVE,
    ]);
    const { sent } = await drive(
      { patch: [DESCRIPTION], desired: undeclared, live: LIVE },
      { resourceType: AMPLIFY }
    );
    expect(sent).toEqual([[DESCRIPTION, REMOVE]]);
    // Nothing when the read model holds none, or a non-string.
    const { CustomHeaders: _omit, ...noHeaders } = LIVE;
    expect(withMeasuredRespelledKeysDeclared(AMPLIFY, [DESCRIPTION], undeclared, noHeaders)).toEqual(
      [DESCRIPTION]
    );
    expect(
      withMeasuredRespelledKeysDeclared(AMPLIFY, [DESCRIPTION], undeclared, {
        ...LIVE,
        CustomHeaders: null,
      })
    ).toEqual([DESCRIPTION]);
  });

  it('never on drift --revert, nor a protection flip, nor without a type', async () => {
    for (const overrides of [
      { resourceType: AMPLIFY, desiredIsReadBack: true },
      { resourceType: AMPLIFY, retryNamedUndeclaredMembers: false },
      {},
    ]) {
      const { sent } = await drive({ patch: [DESCRIPTION], desired: DESIRED, live: LIVE }, overrides);
      expect(sent).toEqual([[DESCRIPTION]]);
    }
  });

  it('every row names a key the committed snapshots leave updatable', () => {
    for (const [type, row] of Object.entries(CC_READ_BACK_RESPELLED_KEYS)) {
      const keys = Object.keys(row);
      expect(CREATE_ONLY_PATHS_SNAPSHOT.has(type), type).toBe(true);
      const guarded = [
        ...(CREATE_ONLY_PATHS_SNAPSHOT.get(type) ?? []),
        ...(READ_ONLY_PATHS_SNAPSHOT.get(type) ?? []),
        ...immutablePathsBeyondSchema(type),
      ];
      for (const key of keys) {
        expect(guarded.some((p) => p[0] === key), `${type}.${key}`).toBe(false);
      }
    }
  });
});

describe('layer 2: the class net re-sends declared documents once (go-to-k/cdkd#8168)', () => {
  it('the Amplify refusal, row disabled: one re-send with the declared YAML, logged at WARN', async () => {
    const warned: string[][] = [];
    const { sent, outcome } = await drive(
      { patch: [DESCRIPTION], desired: DESIRED, live: LIVE, error: failed(AMPLIFY_MESSAGE) },
      { onDeclaredSpellingRetry: (paths) => warned.push([...paths]) }
    );
    expect(outcome).toBe('ok');
    expect(sent).toEqual([[DESCRIPTION], [DESCRIPTION, DECLARED]]);
    expect(warned).toEqual([['/CustomHeaders']]);
  });

  it('a synchronous ValidationException is a refusal too', async () => {
    const error = Object.assign(new Error(AMPLIFY_MESSAGE), { name: 'ValidationException' });
    const { sent } = await drive({ patch: [DESCRIPTION], desired: DESIRED, live: LIVE, error });
    expect(sent).toHaveLength(2);
  });

  it('never on drift --revert, a protection flip, a non-content code, or a timeout', async () => {
    const input = { patch: [DESCRIPTION], desired: DESIRED, live: LIVE };
    const cases: Array<[Partial<Parameters<typeof sendWithEmptyKeyRetry>[0]>, Error]> = [
      [{ desiredIsReadBack: true }, failed(AMPLIFY_MESSAGE)],
      [{ retryNamedUndeclaredMembers: false }, failed(AMPLIFY_MESSAGE)],
      [{}, failed(AMPLIFY_MESSAGE, 'AccessDenied')],
      [{}, failed(AMPLIFY_MESSAGE, 'Throttling')],
      [{}, Object.assign(new Error('Timed out waiting for UPDATE'), { name: 'TimeoutError' })],
    ];
    for (const [overrides, error] of cases) {
      const { sent, outcome } = await drive({ ...input, error }, overrides);
      expect(outcome).toBe(error);
      expect(sent).toHaveLength(1);
    }
  });

  it('a failed read of the live model propagates the refusal as it was', async () => {
    const error = failed(AMPLIFY_MESSAGE);
    const { sent, outcome } = await drive(
      { patch: [DESCRIPTION], desired: DESIRED, live: LIVE, error },
      { readLiveModel: () => Promise.resolve(undefined) }
    );
    expect(outcome).toBe(error);
    expect(sent).toHaveLength(1);
  });

  it('an unreadable schema re-sends nothing', async () => {
    const error = failed(AMPLIFY_MESSAGE);
    const { sent, outcome } = await drive(
      { patch: [DESCRIPTION], desired: DESIRED, live: LIVE, error },
      { replaceable: NONE }
    );
    expect(outcome).toBe(error);
    expect(sent).toHaveLength(1);
  });

  it('composes with the #7799 empty-member retry: ONE re-send carries both', async () => {
    // A type with no row: the empty-value refusal's re-send also carries the
    // declared spelling of the respelled document.
    const live = { ...LIVE, Tags: [] };
    const error = Object.assign(
      new Error('Model validation failed (#/Tags: expected minimum item count: 1, found: 0)'),
      { name: 'ValidationException' }
    );
    const logged: string[][] = [];
    const { sent, outcome } = await drive(
      { patch: [DESCRIPTION], desired: DESIRED, live, error },
      { onDeclaredSpellingRetry: (paths) => logged.push([...paths]) }
    );
    expect(outcome).toBe('ok');
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual([DESCRIPTION, { op: 'remove', path: '/Tags' }, DECLARED]);
    expect(logged).toEqual([['/CustomHeaders']]);
    // On drift --revert the empty-member re-send still happens, without it.
    const revert = await drive(
      { patch: [DESCRIPTION], desired: DESIRED, live, error },
      { desiredIsReadBack: true, retryNamedUndeclaredMembers: false }
    );
    expect(revert.sent[1]).toEqual([DESCRIPTION, { op: 'remove', path: '/Tags' }]);
  });

  it('#7799 path: each gate alone keeps the declared spelling off the re-send', async () => {
    const live = { ...LIVE, Tags: [] };
    const text = 'Model validation failed (#/Tags: expected minimum item count: 1, found: 0)';
    const cases: Array<[string, Error, Partial<Parameters<typeof sendWithEmptyKeyRetry>[0]>]> = [
      [
        'a non-content code',
        Object.assign(
          failed(
            "1 validation error detected: Value '[]' at 'tags' failed to satisfy constraint: Member must have length greater than or equal to 1"
          ),
          { ccErrorCode: 'AccessDenied' }
        ),
        {},
      ],
      [
        'a FAILED event whose text is not a refusal (no "UPDATE failed for" lead)',
        Object.assign(
          new Error(
            "1 validation error detected: Value '[]' at 'tags' failed to satisfy constraint: Member must have length greater than or equal to 1"
          ),
          { name: 'CloudControlOperationFailedError', ccOperation: 'UPDATE', ccErrorCode: 'InvalidRequest' }
        ),
        {},
      ],
      [
        'drift --revert alone',
        Object.assign(new Error(text), { name: 'ValidationException' }),
        { desiredIsReadBack: true },
      ],
      [
        'a bag that is not a template alone',
        Object.assign(new Error(text), { name: 'ValidationException' }),
        { retryNamedUndeclaredMembers: false },
      ],
    ];
    for (const [name, error, overrides] of cases) {
      const { sent } = await drive({ patch: [DESCRIPTION], desired: DESIRED, live, error }, overrides);
      expect(sent, name).toHaveLength(2);
      expect(sent[1], name).toEqual([DESCRIPTION, { op: 'remove', path: '/Tags' }]);
    }
  });

  it('composes with the #8165 named-member retry: ONE re-send carries both', async () => {
    const live = { ...LIVE, PlatformVersion: 'LATEST' };
    const error = failed(`platformVersion not applicable. ${AMPLIFY_MESSAGE}`);
    const { sent, outcome } = await drive(
      { patch: [DESCRIPTION], desired: DESIRED, live, error },
      { namedRemovable: () => Promise.resolve(() => true) }
    );
    expect(outcome).toBe('ok');
    expect(sent).toEqual([
      [DESCRIPTION],
      [DESCRIPTION, { op: 'remove', path: '/PlatformVersion' }, DECLARED],
    ]);
    // A refused combined re-send names both changes and the first refusal.
    const second = failed('still refused');
    let calls = 0;
    const failedTwice = await drive(
      { patch: [DESCRIPTION], desired: DESIRED, live, error },
      {
        namedRemovable: () => Promise.resolve(() => true),
        send: () => Promise.reject(++calls === 1 ? error : second),
      }
    );
    expect(failedTwice.outcome).toBe(second);
    expect(second.message).toContain('without /PlatformVersion (go-to-k/cdkd#8165)');
    expect(second.message).toContain("with the template's /CustomHeaders (go-to-k/cdkd#8168)");
  });

  it('re-sends EVERY respelled declared document, not the first', async () => {
    const desired = { ...DESIRED, Spec: '{"a": [1, 2]}' };
    const live = { ...LIVE, Spec: '{"a":[1,2]}' };
    const { sent } = await drive({ patch: [DESCRIPTION], desired, live, error: failed(AMPLIFY_MESSAGE) });
    expect(sent[1]).toEqual([
      DESCRIPTION,
      DECLARED,
      { op: 'replace', path: '/Spec', value: '{"a": [1, 2]}' },
    ]);
  });

  it("the re-send's own refusal carries the first one and names the declared key", async () => {
    const sent: JsonPatchOp[][] = [];
    const second = failed('still refused');
    await expect(
      sendWithEmptyKeyRetry({
        patch: [DESCRIPTION],
        desired: DESIRED,
        removable: NONE,
        namedRemovable: NONE,
        replaceable: ANY_KEY,
        retryNamedUndeclaredMembers: true,
        readLiveModel: () => Promise.resolve(structuredClone(LIVE)),
        send: (ops) => {
          sent.push([...ops]);
          return Promise.reject(sent.length === 1 ? failed(AMPLIFY_MESSAGE) : second);
        },
        onRetry: () => undefined,
      })
    ).rejects.toBe(second);
    expect(second.message).toMatch(/re-send with the template's \/CustomHeaders \(go-to-k\/cdkd#8168\)/);
    expect(second.message).toContain('top level must be key value pairs');
    expect(sent).toHaveLength(2);
  });

  it('retryDebugLogs warns with the issue number', () => {
    const warned: string[] = [];
    retryDebugLogs('App', () => undefined, (line) => warned.push(line)).onDeclaredSpellingRetry([
      '/CustomHeaders',
    ]);
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain('go-to-k/cdkd#8168');
  });
});

// Generated population: document shapes x declared spellings x read-back
// respellings x op coverage. Every respelled declared DOCUMENT is re-sent as
// declared; a covered key, an equal spelling, or a SCALAR never is.
const SHAPES: unknown[] = [
  [{ pattern: '**', headers: [{ key: 'X-Test', value: 'v' }] }],
  { customHeaders: [{ pattern: '/a', headers: [{ key: 'K', value: '1' }] }] },
  { Version: '2012-10-17', Statement: [{ Effect: 'Allow', Action: 's3:*', Resource: '*' }] },
  { a: { b: { c: [1, 2, { d: null }] } }, e: true },
  ['x', 'y'],
];
const DECLARED_SPELLINGS: Array<[string, (v: unknown) => string]> = [
  ['YAML', (v) => stringifyYaml(v)],
  ['compact JSON', (v) => JSON.stringify(v)],
  ['pretty JSON', (v) => JSON.stringify(v, null, 2)],
];
const RESPELLINGS: Array<[string, (v: unknown, declared: string) => string]> = [
  ['compact JSON', (v) => JSON.stringify(v)],
  ['pretty JSON', (v) => JSON.stringify(v, null, 4)],
  ['YAML', (v) => stringifyYaml(v)],
  ['wrapper dropped', (v) => JSON.stringify(isObjectWithOneKey(v) ? Object.values(v)[0] : v)],
  ['trailing newline', (_v, declared) => `${declared}\n`],
];
function isObjectWithOneKey(v: unknown): v is Bag {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 1;
}
const SCALARS: Array<[string, string]> = [
  ['5.0', '5.0.0'],
  ['8.0', '8'],
  ['MyName', 'myname'],
  ['true', 'True'],
  ['arn:aws:iam::123456789012:role/R', 'arn:aws:iam::123456789012:role/r'],
  ['', ' '],
  ['plain words', 'plain  words'],
];

describe('generated: the class net over document shapes x respellings (go-to-k/cdkd#8168)', () => {
  const KEY = 'Doc';
  const OTHER: JsonPatchOp = { op: 'replace', path: '/Other', value: 'new' };
  let documentCases = 0;

  for (const [s, shape] of SHAPES.entries()) {
    for (const [declaredName, declare] of DECLARED_SPELLINGS) {
      for (const [respellName, respell] of RESPELLINGS) {
        const declared = declare(shape);
        const live = respell(shape, declared);
        if (live === declared) continue;
        documentCases++;
        it(`shape ${s}: declared ${declaredName}, read back ${respellName}`, async () => {
          expect(isDocumentString(declared)).toBe(true);
          const desired = { Other: 'new', [KEY]: declared };
          const liveModel = { Other: 'old', [KEY]: live };
          const error = failed('Invalid spec');
          const { sent, outcome } = await drive({ patch: [OTHER], desired, live: liveModel, error });
          expect(outcome).toBe('ok');
          expect(sent).toEqual([[OTHER], [OTHER, { op: 'replace', path: `/${KEY}`, value: declared }]]);
          // An op on the key, under it, or on the root decides it: no re-send.
          for (const op of [
            { op: 'replace', path: `/${KEY}`, value: declared },
            { op: 'remove', path: `/${KEY}` },
            { op: 'replace', path: `/${KEY}/0`, value: 'x' },
            { op: 'replace', path: '', value: desired },
          ] as JsonPatchOp[]) {
            expect(respelledDocumentReplaces([op], desired, liveModel, () => true)).toEqual([]);
          }
          // The same spelling on both sides: nothing to re-send, the refusal propagates.
          const agreed = await drive({
            patch: [OTHER],
            desired,
            live: { ...liveModel, [KEY]: declared },
            error,
          });
          expect(agreed.outcome).toBe(error);
          expect(agreed.sent).toHaveLength(1);
        });
      }
    }
  }

  for (const [declared, live] of SCALARS) {
    it(`a scalar string is never re-sent: ${JSON.stringify(declared)} read back ${JSON.stringify(live)}`, async () => {
      expect(isDocumentString(declared)).toBe(false);
      const error = failed('Invalid request provided');
      const { sent, outcome } = await drive({
        patch: [OTHER],
        desired: { Other: 'new', [KEY]: declared },
        live: { Other: 'old', [KEY]: live },
        error,
      });
      expect(outcome).toBe(error);
      expect(sent).toHaveLength(1);
    });
  }

  it('a nested document string is never re-sent (top-level keys only)', async () => {
    const error = failed('Invalid spec');
    const desired = { Other: 'new', Outer: { Doc: DECLARED_YAML } };
    const live = { Other: 'old', Outer: { Doc: READ_BACK_JSON } };
    expect(respelledDocumentReplaces([OTHER], desired, live, () => true)).toEqual([]);
    const { sent, outcome } = await drive({ patch: [OTHER], desired, live, error });
    expect(outcome).toBe(error);
    expect(sent).toHaveLength(1);
  });

  it('walks a population, not one case', () => {
    expect(documentCases).toBeGreaterThanOrEqual(60);
    expect(SCALARS.length).toBeGreaterThanOrEqual(7);
  });
});

describe('replaceableKeysOf (go-to-k/cdkd#8168)', () => {
  const SCHEMA = {
    properties: {
      Doc: { type: 'string' },
      Created: { type: 'string' },
      Read: { type: 'string' },
      Secret: { type: 'string' },
      Nested: { type: 'object' },
      Fixed: { type: 'string' },
    },
    createOnlyProperties: ['/properties/Created', '/properties/Nested/Inner'],
    readOnlyProperties: ['/properties/Read'],
    writeOnlyProperties: ['/properties/Secret'],
  };
  const replaceable = replaceableKeysOf(SCHEMA, [['Fixed']]);

  it('allows a plain updatable key only', () => {
    expect(replaceable('Doc')).toBe(true);
    for (const key of ['Created', 'Read', 'Secret', 'Nested', 'Fixed', 'Unknown']) {
      expect(replaceable(key), key).toBe(false);
    }
  });

  it('a guarded key is never re-sent even when respelled', () => {
    const desired = { Created: '{"a":1}', Doc: '{"a":1}' };
    const live = { Created: '{"a": 1}', Doc: '{"a": 1}' };
    expect(respelledDocumentReplaces([], desired, live, replaceable)).toEqual([
      { op: 'replace', path: '/Doc', value: '{"a":1}' },
    ]);
  });
});

describe('CloudControlProvider.update wiring (go-to-k/cdkd#8168)', () => {
  const SCHEMA = {
    properties: {
      Name: { type: 'string' },
      Description: { type: 'string' },
      CustomHeaders: { type: 'string' },
      Doc: { type: 'string' },
      AccessToken: { type: 'string' },
    },
    required: ['Name'],
    writeOnlyProperties: ['/properties/AccessToken'],
    readOnlyProperties: ['/properties/AppId'],
    createOnlyProperties: [],
  };
  const commandName = (c: unknown): string => (c as { constructor: { name: string } }).constructor.name;
  const sentPatches = (): JsonPatchOp[][] =>
    mockCloudControlSend.mock.calls
      .map(([c]) => c as { input: { PatchDocument?: string } })
      .filter((c) => commandName(c) === 'UpdateResourceCommand')
      .map((c) => JSON.parse(c.input.PatchDocument!) as JsonPatchOp[]);

  function mockAws(live: Bag, failFirst: boolean): void {
    vi.clearAllMocks();
    clearWriteOnlyPropertiesCache();
    clearReadOnlyPropertiesCache();
    clearCreateOnlyPropertiesCache();
    clearRemovableMembersCache();
    mockCloudFormationSend.mockResolvedValue({ Schema: JSON.stringify(SCHEMA) });
    let updates = 0;
    mockCloudControlSend.mockImplementation((cmd: unknown) => {
      switch (commandName(cmd)) {
        case 'UpdateResourceCommand':
          updates++;
          return Promise.resolve({ ProgressEvent: { RequestToken: `tok${updates}` } });
        case 'GetResourceRequestStatusCommand': {
          const token = (cmd as { input: { RequestToken: string } }).input.RequestToken;
          return Promise.resolve({
            ProgressEvent:
              failFirst && token === 'tok1'
                ? { OperationStatus: 'FAILED', ErrorCode: 'InvalidRequest', StatusMessage: AMPLIFY_MESSAGE }
                : { OperationStatus: 'SUCCESS', Identifier: 'app' },
          });
        }
        case 'GetResourceCommand':
          return Promise.resolve({
            ResourceDescription: { Identifier: 'app', Properties: JSON.stringify(live) },
          });
        default:
          return Promise.resolve({});
      }
    });
  }

  beforeEach(() => mockAws(LIVE, true));

  it('an Amplify deploy sends the declared CustomHeaders on the FIRST update', async () => {
    mockAws(LIVE, false);
    await new CloudControlProvider().update('App', 'app', AMPLIFY, DESIRED, {
      ...DESIRED,
      Description: 'd0',
    });
    const patches = sentPatches();
    expect(patches).toHaveLength(1);
    expect(patches[0]).toContainEqual(DECLARED);
  });

  it('a rollback replay does too (its bag is the previous template)', async () => {
    mockAws(LIVE, false);
    await new CloudControlProvider().update(
      'App',
      'app',
      AMPLIFY,
      DESIRED,
      { ...DESIRED, Description: 'd0' },
      { replayingState: true }
    );
    expect(sentPatches()[0]).toContainEqual(DECLARED);
  });

  it('drift --revert never sends the row, even where its bag spells the key differently', async () => {
    // The revert bag (its baseline) holds a spelling the live read lacks and
    // the patch leaves alone: a deploy would send it; a revert must not.
    mockAws(LIVE, false);
    const baseline = { ...LIVE, CustomHeaders: DECLARED_YAML };
    await new CloudControlProvider().update(
      'App',
      'app',
      AMPLIFY,
      { ...baseline, Description: 'd1' },
      baseline,
      { desiredFromAwsReadback: true }
    ).catch(() => undefined); // the mocked read never applies Description (#7099's check)
    const patches = sentPatches();
    expect(patches).toHaveLength(1);
    expect(patches[0]!.some((op) => op.path === '/CustomHeaders')).toBe(false);
  });

  it('a type with no row: the refused deploy is re-sent once with the declared document', async () => {
    const TYPE = 'AWS::Example::Respelled';
    const live = { Name: 'n', Description: 'd0', Doc: READ_BACK_JSON };
    mockAws(live, true);
    const desired = { Name: 'n', Description: 'd1', Doc: DECLARED_YAML };
    await new CloudControlProvider().update('R', 'app', TYPE, desired, {
      ...desired,
      Description: 'd0',
    });
    const patches = sentPatches();
    expect(patches).toHaveLength(2);
    expect(patches[0]!.some((op) => op.path === '/Doc')).toBe(false);
    expect(patches[1]).toContainEqual({ op: 'replace', path: '/Doc', value: DECLARED_YAML });
    const { getLogger } = await import('../../../src/utils/logger.js');
    const warn = getLogger().child('x').warn as ReturnType<typeof vi.fn>;
    expect(warn.mock.calls.some(([line]) => String(line).includes('go-to-k/cdkd#8168'))).toBe(true);
  });

  it('the schema guard keeps write-only and create-only keys off the re-send', async () => {
    const TYPE = 'AWS::Example::Guarded';
    const live = {
      Name: 'n',
      Description: 'd0',
      Doc: READ_BACK_JSON,
      AccessToken: READ_BACK_JSON,
      Fixed: READ_BACK_JSON,
    };
    mockAws(live, true);
    mockCloudFormationSend.mockResolvedValue({
      Schema: JSON.stringify({
        ...SCHEMA,
        properties: { ...SCHEMA.properties, Fixed: { type: 'string' } },
        createOnlyProperties: ['/properties/Fixed'],
      }),
    });
    const desired = {
      Name: 'n',
      Description: 'd1',
      Doc: DECLARED_YAML,
      AccessToken: DECLARED_YAML,
      Fixed: DECLARED_YAML,
    };
    await new CloudControlProvider()
      .update('R', 'app', TYPE, desired, { ...desired, Description: 'd0' })
      .catch(() => undefined);
    const patches = sentPatches();
    expect(patches).toHaveLength(2);
    const respelled = patches[1]!.filter((op) => op.op === 'replace' && op.path !== '/Description');
    expect(respelled).toEqual([{ op: 'replace', path: '/Doc', value: DECLARED_YAML }]);
  });

  it('a key only immutablePathsBeyondSchema guards stays off the re-send (#8145 list)', async () => {
    // AWS::Cognito::UserPool's AliasAttributes is in CC_UPDATE_REFUSED_PATHS,
    // not in the (mocked) schema's create-only list.
    const TYPE = 'AWS::Cognito::UserPool';
    const live = { Name: 'n', Description: 'd0', Doc: READ_BACK_JSON, AliasAttributes: READ_BACK_JSON };
    mockAws(live, true);
    mockCloudFormationSend.mockResolvedValue({
      Schema: JSON.stringify({
        ...SCHEMA,
        properties: { ...SCHEMA.properties, AliasAttributes: { type: 'string' } },
      }),
    });
    const desired = { Name: 'n', Description: 'd1', Doc: DECLARED_YAML, AliasAttributes: DECLARED_YAML };
    await new CloudControlProvider()
      .update('R', 'app', TYPE, desired, { ...desired, Description: 'd0' })
      .catch(() => undefined);
    const patches = sentPatches();
    expect(patches).toHaveLength(2);
    const respelled = patches[1]!.filter((op) => op.op === 'replace' && op.path !== '/Description');
    expect(respelled).toEqual([{ op: 'replace', path: '/Doc', value: DECLARED_YAML }]);
  });

  it("a protection flip's bag is empty, so a refused flip is sent once", async () => {
    const TYPE = 'AWS::Example::Respelled';
    mockAws({ Name: 'n', Doc: READ_BACK_JSON, DeletionProtectionEnabled: true }, true);
    await new CloudControlProvider()
      .disableCcProtection('R', 'app', TYPE, {
        property: 'DeletionProtectionEnabled',
        offValue: false,
        onValue: true,
      })
      .catch(() => undefined);
    expect(sentPatches()).toHaveLength(1);
  });
});
