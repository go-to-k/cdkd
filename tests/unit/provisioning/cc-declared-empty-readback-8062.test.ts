import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

// go-to-k/cdkd#8062 (class of #8052): an update refused over a member the
// template declares non-empty but the Cloud Control read model holds empty.
// The retry declines it (the declared gate), and the refusal now names that
// cause after AWS's own text. Every other decline propagates byte-identical.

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
import { CloudControlOperationFailedError } from '../../../src/provisioning/cloud-control/shared.js';
import {
  declaredEmptyReadBackCause,
  emptyMemberRetryPatch,
  parseEmptyMemberRefusals,
  sendWithEmptyKeyRetry,
} from '../../../src/provisioning/cc-model-validation-empty-key-retry.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';
import {
  isExplicitDenyError,
  isIamPropagationError,
  isRetryableTransientError,
} from '../../../src/deployment/retryable-errors/transient.js';
import {
  isNameCollisionError,
  isNameCooldownError,
  isRecreateRetryableError,
} from '../../../src/deployment/retryable-errors/name-collision.js';
import { clearWriteOnlyPropertiesCache } from '../../../src/provisioning/write-only-properties.js';
import { clearReadOnlyPropertiesCache } from '../../../src/provisioning/read-only-properties.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';

// A value that must never reach the message: the declared value may be secret-derived.
const SECRET = 'hunter2-declared-value';
const CAUSE_HEAD = "\ncdkd: the template declares ";

const validation = (message: string): Error =>
  Object.assign(new Error(message), { name: 'ValidationException' });

const failedUpdate = (body: string): Error =>
  new CloudControlOperationFailedError(
    `UPDATE failed for R: ${body}`,
    'AWS::Test::Thing',
    'R',
    'r-1',
    'InvalidRequest',
    'UPDATE'
  );

// The refusal input space: every model-validation constraint, and the service
// shape for every empty token, top-level and nested. `declared` is a non-empty
// value of the same shape, carrying the secret; `shown` the rendered path.
interface Form {
  name: string;
  error: () => Error;
  empty: unknown;
  declared: unknown;
  path: string[];
  shown: string;
}

function nest(path: readonly string[], leaf: unknown): Record<string, unknown> {
  return path.reduceRight<unknown>((acc, key) => ({ [key]: acc }), leaf) as Record<string, unknown>;
}

const SERVICE_TAIL = '(Service: X, Status Code: 400, Request ID: abc) (SDK Attempt Count: 1)';
const FORMS: Form[] = [];
for (const path of [['Requires'], ['Config', 'Inner', 'Requires']]) {
  const pointer = `#/${path.join('/')}`;
  const camel = path.map((p) => p[0]!.toLowerCase() + p.slice(1)).join('.');
  const shown = path.join('.');
  FORMS.push(
    {
      name: `minItems ${shown}`,
      error: () =>
        validation(`Model validation failed (${pointer}: expected minimum item count: 1, found: 0)`),
      empty: [],
      declared: [{ Name: SECRET }],
      path,
      shown,
    },
    {
      name: `minLength ${shown}`,
      error: () => validation(`Model validation failed (${pointer}: expected minLength: 1, actual: 0)`),
      empty: '',
      declared: SECRET,
      path,
      shown,
    },
    {
      name: `minProperties ${shown}`,
      error: () =>
        validation(`Model validation failed (${pointer}: expected minimum property count: 1, found: 0)`),
      empty: {},
      declared: { Key: SECRET },
      path,
      shown,
    },
    {
      name: `pattern ${shown}`,
      error: () =>
        validation(`Model validation failed (${pointer}: failed validation constraint for keyword [pattern])`),
      empty: '',
      declared: SECRET,
      path,
      shown,
    },
    {
      name: `service list ${shown}`,
      error: () =>
        failedUpdate(
          `1 validation error detected: Value '[]' at '${camel}' failed to satisfy constraint: Member must have length greater than or equal to 1 ${SERVICE_TAIL}`
        ),
      empty: [],
      declared: [SECRET],
      path,
      shown,
    },
    {
      name: `service string ${shown}`,
      error: () =>
        validation(
          `1 validation error detected: Value '' at '${camel}' failed to satisfy constraint: Member must satisfy regular expression pattern: .+`
        ),
      empty: '',
      declared: SECRET,
      path,
      shown,
    }
  );
}

const PATCH: JsonPatchOp[] = [{ op: 'replace', path: '/Other', value: 2 }];

async function outcome(args: {
  error: Error;
  desired: Record<string, unknown>;
  live: Record<string, unknown> | undefined | Error;
  patch?: JsonPatchOp[];
  second?: Error;
}): Promise<{ thrown: unknown; sends: number }> {
  const send = vi.fn().mockRejectedValueOnce(args.error);
  if (args.second) send.mockRejectedValueOnce(args.second);
  else send.mockResolvedValueOnce('ok');
  const live = args.live;
  // The pre-send read (go-to-k/cdkd#8078) fails, as under a throttled
  // GetResource, so the refusal and its retry decision are what run here.
  let reads = 0;
  try {
    await sendWithEmptyKeyRetry({
      patch: args.patch ?? PATCH,
      desired: args.desired,
      send,
      readLiveModel: () =>
        reads++ === 0
          ? Promise.resolve(undefined)
          : live instanceof Error
            ? Promise.reject(live)
            : Promise.resolve(live),
      onRetry: vi.fn(),
    });
    return { thrown: undefined, sends: send.mock.calls.length };
  } catch (thrown) {
    return { thrown, sends: send.mock.calls.length };
  }
}

describe('the declared gate names its cause (go-to-k/cdkd#8062)', () => {
  it.each(FORMS.map((f) => [f.name, f] as const))('%s', async (_name, form) => {
    const error = form.error();
    const raw = error.message;
    expect(parseEmptyMemberRefusals(error)).toBeDefined();
    const desired = { Other: 2, ...nest(form.path, form.declared) };
    const live = { Other: 1, ...nest(form.path, form.empty) };
    // The pure decision is unchanged: no retry.
    expect(emptyMemberRetryPatch(PATCH, desired, live, parseEmptyMemberRefusals(error)!)).toBeUndefined();
    const { thrown, sends } = await outcome({ error, desired, live });
    // The same object, AWS's text first and whole, then the cause.
    expect(thrown).toBe(error);
    expect(sends).toBe(1);
    expect(error.message).toBe(raw + declaredEmptyReadBackCause(form.path));
    expect(error.message).toContain(`${CAUSE_HEAD}${form.shown}, but Cloud Control's read model holds it empty`);
    expect(error.message).toContain('go-to-k/cdkd#8062');
    expect(error.message).not.toContain(SECRET);
    expect(error.name).toBe(form.error().name);
  });

  it('renders a map key that is not a plain identifier through displayIdent', () => {
    expect(declaredEmptyReadBackCause(['Vars', 'a b\u001b[31m'])).toContain(
      `${CAUSE_HEAD}Vars."a b [31m", but`
    );
  });

  it('names the second refusal when only it meets the declared gate', async () => {
    const error = failedUpdate(
      "2 validation errors detected: Value '[]' at 'tags' failed to satisfy constraint: Member must have length greater than or equal to 1; Value '' at 'name' failed to satisfy constraint: Member must have length greater than or equal to 1"
    );
    const raw = error.message;
    await outcome({ error, desired: { Name: SECRET }, live: { Tags: [], Name: '' } });
    expect(error.message).toBe(raw + declaredEmptyReadBackCause(['Name']));
  });

  it('leaves every message classifier verdict unchanged', async () => {
    const cause = declaredEmptyReadBackCause(['Requires']);
    expect(isIamPropagationError(cause)).toBe(false);
    expect(isExplicitDenyError(cause)).toBe(false);
    expect(isNameCollisionError(cause)).toBe(false);
    expect(isNameCooldownError(cause)).toBe(false);
    expect(isRecreateRetryableError(cause)).toBe(false);
    for (const form of FORMS) {
      const before = form.error();
      const verdict = isRetryableTransientError(before, before.message);
      const error = form.error();
      await outcome({
        error,
        desired: { Other: 2, ...nest(form.path, form.declared) },
        live: { Other: 1, ...nest(form.path, form.empty) },
      });
      expect(error.message).not.toBe(before.message);
      expect(isRetryableTransientError(error, error.message)).toBe(verdict);
    }
  });

  it('propagates a frozen error as AWS sent it', async () => {
    const error = Object.freeze(validation('Model validation failed (#/Requires: expected minimum item count: 1, found: 0)'));
    const { thrown } = await outcome({
      error,
      desired: { Requires: [{ Name: SECRET }] },
      live: { Requires: [] },
    });
    expect(thrown).toBe(error);
    expect(error.message).toBe('Model validation failed (#/Requires: expected minimum item count: 1, found: 0)');
  });
});

describe('every other decline propagates byte-identical (go-to-k/cdkd#8062 pin)', () => {
  // Each arm declines before, or apart from, the declared gate.
  const declines = (form: Form): Array<[string, Parameters<typeof outcome>[0]]> => {
    const desired = { Other: 2 };
    return [
      ['read fails', { error: form.error(), desired, live: new Error('read failed') }],
      ['read model undefined', { error: form.error(), desired, live: undefined }],
      ['read model holds a non-empty value', { error: form.error(), desired, live: { Other: 1, ...nest(form.path, form.declared) } }],
      ['read model lacks the member', { error: form.error(), desired, live: { Other: 1 } }],
      ['read model holds another empty shape', { error: form.error(), desired, live: { Other: 1, ...nest(form.path, 0) } }],
      [
        'two ops reach the member',
        {
          error: form.error(),
          desired,
          live: { Other: 1, ...nest(form.path, form.empty) },
          patch: [
            ...PATCH,
            { op: 'add', path: `/${form.path[0]}`, value: nest(form.path.slice(1), form.empty) },
            { op: 'replace', path: `/${form.path[0]}`, value: nest(form.path.slice(1), form.empty) },
          ],
        },
      ],
      [
        "the retry's own refusal",
        {
          error: form.error(),
          desired,
          live: { Other: 1, ...nest(form.path, form.empty) },
          second: form.error(),
        },
      ],
    ];
  };

  for (const form of FORMS) {
    it.each(declines(form))(`${form.name}: %s`, async (_name, args) => {
      const first = args.error;
      const firstRaw = first.message;
      const secondRaw = args.second?.message;
      const { thrown } = await outcome(args);
      expect(thrown).toBeDefined();
      expect(first.message).toBe(firstRaw);
      if (args.second) {
        expect(thrown).toBe(args.second);
        expect(args.second.message).toBe(secondRaw);
      } else {
        expect(thrown).toBe(first);
      }
      expect((thrown as Error).message).not.toContain('cdkd#8062');
    });
  }

  it('a non-refusal error is never touched', async () => {
    const other = Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' });
    const { thrown } = await outcome({ error: other, desired: { Tags: [SECRET] }, live: { Tags: [] } });
    expect(thrown).toBe(other);
    expect(other.message).toBe('Rate exceeded');
  });

  it('a declared value equal to the empty one still retries', async () => {
    const { thrown, sends } = await outcome({
      error: validation('Model validation failed (#/Tags: expected minimum item count: 1, found: 0)'),
      desired: { Other: 2, Tags: [] },
      live: { Other: 1, Tags: [] },
    });
    expect(thrown).toBeUndefined();
    expect(sends).toBe(2);
  });
});

describe('CloudControlProvider.update wiring (go-to-k/cdkd#8062)', () => {
  const TYPE = 'AWS::Logs::LogGroup';
  const TAGS_MSG = 'Model validation failed (#/Tags: expected minimum item count: 1, found: 0)';
  const TAGS = [{ Key: 'k', Value: SECRET }];
  const commandName = (c: unknown): string => (c as { constructor: { name: string } }).constructor.name;

  beforeEach(() => {
    vi.clearAllMocks();
    clearWriteOnlyPropertiesCache();
    clearReadOnlyPropertiesCache();
    clearCreateOnlyPropertiesCache();
    mockCloudFormationSend.mockResolvedValue({ Schema: JSON.stringify({}) });
    mockCloudControlSend.mockImplementation((cmd: unknown) => {
      switch (commandName(cmd)) {
        case 'UpdateResourceCommand':
          return Promise.reject(validation(TAGS_MSG));
        case 'GetResourceCommand':
          return Promise.resolve({
            ResourceDescription: {
              Identifier: 'grp',
              Properties: JSON.stringify({ LogGroupName: 'grp', RetentionInDays: 1, Tags: [] }),
            },
          });
        default:
          return Promise.resolve({});
      }
    });
  });

  it('fails with AWS text plus the cause, and never the declared value', async () => {
    const run = new CloudControlProvider().update(
      'Grp',
      'grp',
      TYPE,
      { LogGroupName: 'grp', RetentionInDays: 7, Tags: TAGS },
      { LogGroupName: 'grp', RetentionInDays: 1, Tags: TAGS }
    );
    const error = (await run.catch((e: unknown) => e)) as Error;
    expect(error.message).toContain(`${TAGS_MSG}${CAUSE_HEAD}Tags, but`);
    expect(error.message).not.toContain(SECRET);
    expect(
      mockCloudControlSend.mock.calls.filter(([c]) => commandName(c) === 'UpdateResourceCommand')
    ).toHaveLength(1);
  });
});
