import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

// go-to-k/cdkd#8033 (recurrence of #6676 / #7799): a SERVICE-API validation
// refusal of a member the Cloud Control read model spells empty, at any
// depth, arriving as the update's async FAILED event (or a synchronous
// ValidationException), is re-sent once with that member removed.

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
  clearRemovableMembersCache,
  emptyMemberRetryPatch,
  parseEmptyMemberRefusals,
  parseModelValidationRefusal,
  parseServiceEmptyValueRefusals,
  sendWithEmptyKeyRetry,
  type EmptyMemberRefusal,
} from '../../../src/provisioning/cc-model-validation-empty-key-retry.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';
import { clearWriteOnlyPropertiesCache } from '../../../src/provisioning/write-only-properties.js';
import { clearReadOnlyPropertiesCache } from '../../../src/provisioning/read-only-properties.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';

// The measured refusal (run r104431378), as cdkd's FAILED wait throws it.
const LATTICE_BODY =
  "1 validation error detected: Value '[]' at 'match.httpMatch.headerMatches' failed to satisfy constraint: Member must have length greater than or equal to 1 (Service: VpcLattice, Status Code: 400, Request ID: 241e1cbe-e763-49c9-b009-31835bc67b09) (SDK Attempt Count: 1)";

function failedUpdate(body: string, operation = 'UPDATE'): Error {
  return new CloudControlOperationFailedError(
    `${operation} failed for Rule: ${body}`,
    'AWS::VpcLattice::Rule',
    'Rule',
    'rule-1',
    'InvalidRequest',
    operation
  );
}

function validation(message: string): Error {
  return Object.assign(new Error(message), { name: 'ValidationException' });
}

const HEADER_MATCHES: EmptyMemberRefusal = {
  path: ['match', 'httpMatch', 'headerMatches'],
  exact: false,
  empty: 'list',
};

describe('parseServiceEmptyValueRefusals', () => {
  it('reads the measured async FAILED refusal of a nested empty list', () => {
    expect(parseServiceEmptyValueRefusals(failedUpdate(LATTICE_BODY))).toEqual([HEADER_MATCHES]);
  });

  it('reads the same shape from a synchronous ValidationException', () => {
    expect(parseServiceEmptyValueRefusals(validation(LATTICE_BODY))).toEqual([HEADER_MATCHES]);
  });

  it('reads every entry of a multi-error message, each an empty value', () => {
    const body =
      "3 validation errors detected: Value '' at 'description' failed to satisfy constraint: Member must satisfy regular expression pattern: ^[a-z;]+$; " +
      "Value '{}' at 'tags' failed to satisfy constraint: Member must have length greater than or equal to 1; " +
      "Value null at 'schedule.scheduleExpression' failed to satisfy constraint: Member must not be null";
    expect(parseServiceEmptyValueRefusals(failedUpdate(body))).toEqual([
      { path: ['description'], exact: false, empty: 'string' },
      { path: ['tags'], exact: false, empty: 'map' },
      { path: ['schedule', 'scheduleExpression'], exact: false, empty: 'null' },
    ]);
  });

  it.each([
    // A non-empty value: not a read-back empty member.
    "1 validation error detected: Value 'ab' at 'name' failed to satisfy constraint: Member must have length greater than or equal to 3",
    // One entry of a multi-error message is not this class: none retried.
    "2 validation errors detected: Value '[]' at 'tags' failed to satisfy constraint: Member must have length greater than or equal to 1; Value 'x' at 'mode' failed to satisfy constraint: Member must satisfy enum value set: [A, B]",
    // The count disagrees with the entries read.
    "2 validation errors detected: Value '[]' at 'tags' failed to satisfy constraint: Member must have length greater than or equal to 1",
    // Another constraint over an empty value.
    "1 validation error detected: Value '[]' at 'tags' failed to satisfy constraint: Member must have length less than or equal to 0",
    "1 validation error detected: Value '[]' at 'tags' failed to satisfy constraint: Member must satisfy regular expression pattern: .*",
    "1 validation error detected: Value '' at 'name' failed to satisfy constraint: Member must not be null",
    // An indexed member cannot be mapped.
    "1 validation error detected: Value '' at 'rules.1.name' failed to satisfy constraint: Member must have length greater than or equal to 1",
    "1 validation error detected: Value '' at 'rules[0].name' failed to satisfy constraint: Member must have length greater than or equal to 1",
    // A pattern quoting the entry separator splits into a miscount: refused, not guessed.
    "1 validation error detected: Value '' at 'name' failed to satisfy constraint: Member must satisfy regular expression pattern: ^(a; Value b)$",
    // A zero minimum admits the empty value: not a refusal of it.
    "1 validation error detected: Value '[]' at 'tags' failed to satisfy constraint: Member must have length greater than or equal to 0",
    // A handler quote left unclosed, or text after the closing quote.
    `Resource handler returned message: "${LATTICE_BODY}`,
    `Resource handler returned message: "${LATTICE_BODY}" and more`,
    // Unknown trailing text.
    `${LATTICE_BODY} and something else`,
    'Resource handler returned message: "Invalid request"',
  ])('ignores %s', (body) => {
    expect(parseServiceEmptyValueRefusals(failedUpdate(body))).toBeUndefined();
  });

  it('ignores a FAILED create or delete, and other error classes', () => {
    expect(parseServiceEmptyValueRefusals(failedUpdate(LATTICE_BODY, 'CREATE'))).toBeUndefined();
    expect(parseServiceEmptyValueRefusals(failedUpdate(LATTICE_BODY, 'DELETE'))).toBeUndefined();
    expect(parseServiceEmptyValueRefusals(new Error(LATTICE_BODY))).toBeUndefined();
    expect(
      parseServiceEmptyValueRefusals(Object.assign(new Error(LATTICE_BODY), { name: 'ThrottlingException' }))
    ).toBeUndefined();
    expect(parseServiceEmptyValueRefusals(undefined)).toBeUndefined();
  });

  it('reads a nested Cloud Control model-validation pointer, exact keys', () => {
    expect(
      parseModelValidationRefusal(
        validation('Model validation failed (#/Config/Name: expected minLength: 1, actual: 0)')
      )
    ).toEqual({ path: ['Config', 'Name'], exact: true, empty: 'string' });
  });

  it.each([
    // An array index or an RFC 6901 escape cannot be mapped.
    'Model validation failed (#/NetworkInterfaces/0/Name: expected minLength: 1, actual: 0)',
    'Model validation failed (#/A~1B/Name: expected minLength: 1, actual: 0)',
    'Model validation failed (#/Config/Name: expected minLength: 3, actual: 2)',
  ])('ignores the model-validation pointer %s', (message) => {
    expect(parseModelValidationRefusal(validation(message))).toBeUndefined();
  });

  it('keeps reading the Cloud Control model-validation shape', () => {
    expect(
      parseEmptyMemberRefusals(
        validation('Model validation failed (#/Tags: expected minimum item count: 1, found: 0)')
      )
    ).toEqual([{ path: ['Tags'], exact: true, empty: 'list' }]);
  });
});

const LIVE_RULE = {
  Arn: 'arn:rule',
  Id: 'rule-1',
  Name: 'r',
  Priority: 20,
  Action: { FixedResponse: { StatusCode: 404 } },
  Match: {
    HttpMatch: {
      Method: 'POST',
      PathMatch: { Match: { Prefix: '/v2' }, CaseSensitive: true },
      HeaderMatches: [],
    },
  },
};
const TEMPLATE_RULE = {
  Name: 'r',
  Priority: 25,
  Action: { FixedResponse: { StatusCode: 404 } },
  Match: {
    HttpMatch: { Method: 'POST', PathMatch: { Match: { Prefix: '/v2' }, CaseSensitive: true } },
  },
};
const PRIORITY: JsonPatchOp = { op: 'add', path: '/Priority', value: 25 };
const REMOVE_HEADERS: JsonPatchOp = { op: 'remove', path: '/Match/HttpMatch/HeaderMatches' };

describe('emptyMemberRetryPatch over a nested member', () => {
  it('removes the live empty member the template omits (deploy)', () => {
    expect(emptyMemberRetryPatch([PRIORITY], TEMPLATE_RULE, LIVE_RULE, [HEADER_MATCHES])).toEqual([
      PRIORITY,
      REMOVE_HEADERS,
    ]);
  });

  it('removes it when the desired bag is the read-back holding the same empty value (drift --revert)', () => {
    const revert: JsonPatchOp = { op: 'add', path: '/Priority', value: 20 };
    expect(
      emptyMemberRetryPatch([revert], { ...LIVE_RULE, Priority: 20 }, { ...LIVE_RULE, Priority: 30 }, [
        HEADER_MATCHES,
      ])
    ).toEqual([revert, REMOVE_HEADERS]);
  });

  it('deletes the member from an ancestor op that carries it (revert of a Match drift)', () => {
    const match = structuredClone(LIVE_RULE.Match);
    const op: JsonPatchOp = { op: 'add', path: '/Match', value: match };
    const retry = emptyMemberRetryPatch([op], LIVE_RULE, { ...LIVE_RULE, Match: {} }, [HEADER_MATCHES]);
    expect(retry).toEqual([{ op: 'add', path: '/Match', value: TEMPLATE_RULE.Match }]);
    // The caller's op is not mutated.
    expect(match.HttpMatch.HeaderMatches).toEqual([]);
  });

  it('does not retry when the live member is not empty', () => {
    const live = structuredClone(LIVE_RULE);
    (live.Match.HttpMatch as Record<string, unknown>).HeaderMatches = [{ Name: 'x' }];
    expect(emptyMemberRetryPatch([PRIORITY], TEMPLATE_RULE, live, [HEADER_MATCHES])).toBeUndefined();
    (live.Match.HttpMatch as Record<string, unknown>).HeaderMatches = {};
    expect(emptyMemberRetryPatch([PRIORITY], TEMPLATE_RULE, live, [HEADER_MATCHES])).toBeUndefined();
  });

  it('does not retry when the template declares a value there', () => {
    const declared = structuredClone(TEMPLATE_RULE);
    (declared.Match.HttpMatch as Record<string, unknown>).HeaderMatches = [{ Name: 'x' }];
    expect(emptyMemberRetryPatch([PRIORITY], declared, LIVE_RULE, [HEADER_MATCHES])).toBeUndefined();
    // An ancestor the template sets to a non-object is not walked through.
    expect(
      emptyMemberRetryPatch([PRIORITY], { ...TEMPLATE_RULE, Match: 'x' }, LIVE_RULE, [HEADER_MATCHES])
    ).toBeUndefined();
  });

  it('does not retry when the path maps to no member, several, or crosses an array', () => {
    const missing = structuredClone(LIVE_RULE);
    delete (missing.Match.HttpMatch as Record<string, unknown>).HeaderMatches;
    expect(emptyMemberRetryPatch([PRIORITY], TEMPLATE_RULE, missing, [HEADER_MATCHES])).toBeUndefined();
    const ambiguous = structuredClone(LIVE_RULE) as Record<string, unknown>;
    ambiguous.match = {};
    expect(emptyMemberRetryPatch([PRIORITY], TEMPLATE_RULE, ambiguous, [HEADER_MATCHES])).toBeUndefined();
    const arrayed = { ...LIVE_RULE, Match: [LIVE_RULE.Match] };
    expect(emptyMemberRetryPatch([PRIORITY], TEMPLATE_RULE, arrayed, [HEADER_MATCHES])).toBeUndefined();
    expect(emptyMemberRetryPatch([PRIORITY], TEMPLATE_RULE, undefined, [HEADER_MATCHES])).toBeUndefined();
  });

  it('does not retry when an op writes below the member, or a second op reaches it', () => {
    for (const ops of [
      [PRIORITY, { op: 'add', path: '/Match/HttpMatch/HeaderMatches/0', value: { Name: 'x' } }],
      [
        { op: 'add', path: '/Match', value: LIVE_RULE.Match },
        { op: 'add', path: '/Match/HttpMatch/HeaderMatches', value: [] },
      ],
    ] as JsonPatchOp[][]) {
      expect(emptyMemberRetryPatch(ops, LIVE_RULE, LIVE_RULE, [HEADER_MATCHES])).toBeUndefined();
    }
    // The patch itself emptied the list: the template's request, not a read-back.
    const one = structuredClone(LIVE_RULE);
    (one.Match.HttpMatch as Record<string, unknown>).HeaderMatches = [{ Name: 'x' }];
    expect(
      emptyMemberRetryPatch(
        [{ op: 'remove', path: '/Match/HttpMatch/HeaderMatches/0' }],
        TEMPLATE_RULE,
        one,
        [HEADER_MATCHES]
      )
    ).toBeUndefined();
  });

  it('does not turn an op adding the empty value into a remove of a member the read model lacks', () => {
    const missing = structuredClone(LIVE_RULE);
    delete (missing.Match.HttpMatch as Record<string, unknown>).HeaderMatches;
    expect(
      emptyMemberRetryPatch(
        [PRIORITY, { op: 'add', path: '/Match/HttpMatch/HeaderMatches', value: [] }],
        TEMPLATE_RULE,
        missing,
        [HEADER_MATCHES]
      )
    ).toBeUndefined();
  });

  it('does not retry two refusals of one member, or one inside the other', () => {
    const { Match: _omit, ...NO_MATCH } = TEMPLATE_RULE;
    const match: EmptyMemberRefusal = { path: ['match'], exact: false, empty: 'map' };
    const live = { ...LIVE_RULE, Match: {} };
    expect(emptyMemberRetryPatch([PRIORITY], NO_MATCH, live, [match])).toEqual([
      PRIORITY,
      { op: 'remove', path: '/Match' },
    ]);
    expect(emptyMemberRetryPatch([PRIORITY], NO_MATCH, live, [match, match])).toBeUndefined();
    const nested = { ...LIVE_RULE, Match: { HttpMatch: {} } };
    const httpMatch: EmptyMemberRefusal = { path: ['match', 'httpMatch'], exact: false, empty: 'map' };
    const matchAsNull: EmptyMemberRefusal = { path: ['match', 'httpMatch', 'x'], exact: false, empty: 'null' };
    expect(emptyMemberRetryPatch([PRIORITY], NO_MATCH, nested, [httpMatch])).toBeDefined();
    expect(
      emptyMemberRetryPatch([PRIORITY], NO_MATCH, nested, [httpMatch, matchAsNull])
    ).toBeUndefined();
  });

  it('does not retry a patch it cannot apply to the read model', () => {
    // Each op sits AWAY from the refused member, so only the applier can refuse it.
    const live = { ...LIVE_RULE, Other: [1, 2] };
    for (const op of [
      { op: 'add', path: '', value: LIVE_RULE },
      { op: 'test', path: '/Priority', value: 20 },
      { op: 'add', path: '/Other/x', value: 1 },
      { op: 'replace', path: '/Other/5', value: 1 },
      { op: 'add', path: '/Other/3', value: 1 },
      { op: 'add', path: '/Missing/Child', value: 1 },
    ] as JsonPatchOp[]) {
      expect(emptyMemberRetryPatch([op], TEMPLATE_RULE, live, [HEADER_MATCHES])).toBeUndefined();
    }
    // An in-range index op elsewhere applies: the refusal is still decided.
    const indexOp: JsonPatchOp = { op: 'replace', path: '/Other/1', value: 3 };
    expect(emptyMemberRetryPatch([indexOp], TEMPLATE_RULE, live, [HEADER_MATCHES])).toEqual([
      indexOp,
      REMOVE_HEADERS,
    ]);
  });

  it('never maps a null member onto the whole model', () => {
    const refusal: EmptyMemberRefusal = { path: ['schedule'], exact: false, empty: 'null' };
    expect(emptyMemberRetryPatch([], {}, {}, [refusal])).toBeUndefined();
  });

  it('maps a null member under an empty map onto that map', () => {
    const live = { Name: 't', Schedule: {} };
    const refusal: EmptyMemberRefusal = {
      path: ['schedule', 'scheduleExpression'],
      exact: false,
      empty: 'null',
    };
    const change: JsonPatchOp = { op: 'add', path: '/Name', value: 'u' };
    expect(emptyMemberRetryPatch([change], { Name: 'u' }, live, [refusal])).toEqual([
      change,
      { op: 'remove', path: '/Schedule' },
    ]);
    // A non-empty container, or a missing top-level member: not this class.
    expect(
      emptyMemberRetryPatch([change], { Name: 'u' }, { Schedule: { Status: 'ENABLED' } }, [refusal])
    ).toBeUndefined();
    expect(emptyMemberRetryPatch([change], { Name: 'u' }, { Name: 't' }, [refusal])).toBeUndefined();
  });

  it('removes every member of a multi-error refusal, or none', () => {
    const live = { ...LIVE_RULE, Tags: {} };
    const tags: EmptyMemberRefusal = { path: ['tags'], exact: false, empty: 'map' };
    expect(emptyMemberRetryPatch([PRIORITY], TEMPLATE_RULE, live, [HEADER_MATCHES, tags])).toEqual([
      PRIORITY,
      REMOVE_HEADERS,
      { op: 'remove', path: '/Tags' },
    ]);
    expect(
      emptyMemberRetryPatch([PRIORITY], TEMPLATE_RULE, LIVE_RULE, [HEADER_MATCHES, tags])
    ).toBeUndefined();
  });
});

// The class's input space: every empty shape the service spells, at depth 1-3,
// delivered sync or async, through parse -> retry patch. Each case must map
// to a remove at the model's PascalCase pointer, and none may retry once the
// live member holds a value.
describe('generated: service empty-value refusals across shape x depth x delivery', () => {
  const shapes = [
    { token: "'[]'", empty: [] as unknown, full: ['x'] as unknown, constraint: 'length' },
    { token: "'{}'", empty: {}, full: { k: 'v' }, constraint: 'length' },
    { token: "''", empty: '', full: 'x', constraint: 'length' },
    { token: "''", empty: '', full: 'x', constraint: 'pattern' },
  ];
  const paths = [['fooBar'], ['outerThing', 'innerList'], ['aB', 'cD', 'eF']];
  const constraintText = (c: string) =>
    c === 'length'
      ? 'Member must have length greater than or equal to 1'
      : 'Member must satisfy regular expression pattern: ^[a-z]+$';
  const pascal = (s: string) => s[0]!.toUpperCase() + s.slice(1);
  const nest = (keys: string[], leaf: unknown): Record<string, unknown> =>
    keys.reduceRight<unknown>((acc, k) => ({ [k]: acc }), leaf) as Record<string, unknown>;

  const cases = shapes.flatMap((shape) =>
    paths.flatMap((path) =>
      (['sync', 'async', 'async-handler-quoted'] as const).map((delivery) => ({ shape, path, delivery }))
    )
  );
  expect(cases.length).toBe(36);

  it.each(cases)('$shape.token $shape.constraint at $path ($delivery)', ({ shape, path, delivery }) => {
    const body = `1 validation error detected: Value ${shape.token} at '${path.join('.')}' failed to satisfy constraint: ${constraintText(shape.constraint)} (Service: X, Status Code: 400, Request ID: r)`;
    // A handler may quote the service text and append Cloud Control's own trailer.
    const error =
      delivery === 'sync'
        ? validation(body)
        : delivery === 'async'
          ? failedUpdate(body)
          : failedUpdate(
              `Resource handler returned message: "${body}" (RequestToken: t-1, HandlerErrorCode: InvalidRequest)`
            );
    const refusals = parseEmptyMemberRefusals(error);
    expect(refusals).toBeDefined();
    const keys = path.map(pascal);
    const live = { Other: 1, ...nest(keys, shape.empty) };
    const change: JsonPatchOp = { op: 'add', path: '/Other', value: 2 };
    expect(emptyMemberRetryPatch([change], { Other: 2 }, live, refusals!)).toEqual([
      change,
      { op: 'remove', path: `/${keys.join('/')}` },
    ]);
    expect(
      emptyMemberRetryPatch([change], { Other: 2 }, { Other: 1, ...nest(keys, shape.full) }, refusals!)
    ).toBeUndefined();
  });
});

describe('generated: Cloud Control model-validation refusals across constraint x depth', () => {
  const forms = [
    { text: 'expected minimum item count: 1, found: 0', empty: [] as unknown, full: ['x'] as unknown },
    { text: 'expected minLength: 1, actual: 0', empty: '', full: 'x' },
    { text: 'expected minimum property count: 1, found: 0', empty: {}, full: { k: 'v' } },
    { text: 'failed validation constraint for keyword [pattern]', empty: '', full: 'x' },
  ];
  const paths = [['Tags'], ['Config', 'Name'], ['A', 'B', 'C']];
  const nest = (keys: string[], leaf: unknown): Record<string, unknown> =>
    keys.reduceRight<unknown>((acc, k) => ({ [k]: acc }), leaf) as Record<string, unknown>;
  const cases = forms.flatMap((form) => paths.map((path) => ({ form, path })));
  expect(cases.length).toBe(12);

  it.each(cases)('$form.text at $path', ({ form, path }) => {
    const refusals = parseEmptyMemberRefusals(
      validation(`Model validation failed (#/${path.join('/')}: ${form.text})`)
    );
    expect(refusals).toEqual([expect.objectContaining({ path, exact: true })]);
    const change: JsonPatchOp = { op: 'add', path: '/Other', value: 2 };
    expect(
      emptyMemberRetryPatch([change], { Other: 2 }, { Other: 1, ...nest(path, form.empty) }, refusals!)
    ).toEqual([change, { op: 'remove', path: `/${path.join('/')}` }]);
    expect(
      emptyMemberRetryPatch([change], { Other: 2 }, { Other: 1, ...nest(path, form.full) }, refusals!)
    ).toBeUndefined();
    // Exact keys: a differently cased model key is not the schema's member.
    const lower = path.map((k) => k.toLowerCase());
    expect(
      emptyMemberRetryPatch([change], { Other: 2 }, { Other: 1, ...nest(lower, form.empty) }, refusals!)
    ).toBeUndefined();
  });
});

describe('sendWithEmptyKeyRetry over an async FAILED refusal', () => {
  // The pre-send read (go-to-k/cdkd#8078) fails here, so the refusal retry runs.
  it('re-reads after the refusal and re-sends once with the nested remove', async () => {
    const send = vi
      .fn()
      .mockRejectedValueOnce(failedUpdate(LATTICE_BODY))
      .mockResolvedValueOnce('ok');
    const readLiveModel = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValue(LIVE_RULE);
    const onRetry = vi.fn();
    await expect(
      sendWithEmptyKeyRetry({ patch: [PRIORITY], desired: TEMPLATE_RULE, send, readLiveModel, onRetry })
    ).resolves.toBe('ok');
    expect(send.mock.calls.map(([p]) => p)).toEqual([[PRIORITY], [PRIORITY, REMOVE_HEADERS]]);
    expect(readLiveModel).toHaveBeenCalledTimes(2);
    expect(onRetry).toHaveBeenCalledWith([HEADER_MATCHES]);
  });

  it('sends the nested remove up front when the pre-send read succeeds (go-to-k/cdkd#8078)', async () => {
    const send = vi.fn().mockResolvedValueOnce('ok');
    const onRetry = vi.fn();
    await expect(
      sendWithEmptyKeyRetry({
        patch: [PRIORITY],
        desired: TEMPLATE_RULE,
        send,
        readLiveModel: vi.fn().mockResolvedValue(LIVE_RULE),
        removable: () => Promise.resolve(() => true),
        onRetry,
      })
    ).resolves.toBe('ok');
    expect(send.mock.calls.map(([p]) => p)).toEqual([[PRIORITY, REMOVE_HEADERS]]);
    expect(onRetry).not.toHaveBeenCalled();
  });
});

describe('CloudControlProvider.update wiring (go-to-k/cdkd#8033)', () => {
  const TYPE = 'AWS::VpcLattice::Rule';
  // What each UpdateResource's request settles as.
  let outcomes: Array<'failed' | 'ok'>;
  let liveReads: number;
  // The first GetResource (the pre-send read, go-to-k/cdkd#8078) is refused.
  let preReadRefused: boolean;

  const commandName = (c: unknown): string => (c as { constructor: { name: string } }).constructor.name;
  const sentPatches = (): JsonPatchOp[][] =>
    mockCloudControlSend.mock.calls
      .map(([c]) => c as { input: { PatchDocument?: string } })
      .filter((c) => commandName(c) === 'UpdateResourceCommand')
      .map((c) => JSON.parse(c.input.PatchDocument!) as JsonPatchOp[]);

  beforeEach(() => {
    vi.clearAllMocks();
    clearWriteOnlyPropertiesCache();
    clearReadOnlyPropertiesCache();
    clearCreateOnlyPropertiesCache();
    clearRemovableMembersCache();
    outcomes = [];
    liveReads = 0;
    preReadRefused = false;
    let pending: 'failed' | 'ok' = 'ok';
    mockCloudFormationSend.mockResolvedValue({
      Schema: JSON.stringify({
        properties: { Priority: { type: 'integer' }, Match: { $ref: '#/definitions/Match' } },
        definitions: {
          Match: { type: 'object', properties: { HttpMatch: { $ref: '#/definitions/HttpMatch' } } },
          HttpMatch: {
            type: 'object',
            properties: {
              Method: { type: 'string' },
              PathMatch: { type: 'object' },
              HeaderMatches: { type: 'array' },
            },
          },
        },
      }),
    });
    mockCloudControlSend.mockImplementation((cmd: unknown) => {
      switch (commandName(cmd)) {
        case 'UpdateResourceCommand':
          pending = outcomes.shift() ?? 'ok';
          return Promise.resolve({ ProgressEvent: { RequestToken: 'tok' } });
        case 'GetResourceRequestStatusCommand':
          return Promise.resolve({
            ProgressEvent:
              pending === 'failed'
                ? {
                    OperationStatus: 'FAILED',
                    TypeName: TYPE,
                    Identifier: 'rule-1',
                    ErrorCode: 'InvalidRequest',
                    StatusMessage: LATTICE_BODY,
                  }
                : {
                    OperationStatus: 'SUCCESS',
                    Identifier: 'rule-1',
                    ResourceModel: JSON.stringify({ ...LIVE_RULE, Priority: 25 }),
                  },
          });
        case 'GetResourceCommand':
          liveReads++;
          if (preReadRefused) {
            preReadRefused = false;
            return Promise.reject(
              Object.assign(new Error('not authorized to perform cloudformation:GetResource'), {
                name: 'AccessDeniedException',
              })
            );
          }
          return Promise.resolve({
            ResourceDescription: { Identifier: 'rule-1', Properties: JSON.stringify(LIVE_RULE) },
          });
        default:
          return Promise.resolve({});
      }
    });
  });

  const run = () =>
    new CloudControlProvider().update('Rule', 'rule-1', TYPE, TEMPLATE_RULE, {
      ...TEMPLATE_RULE,
      Priority: 20,
    });

  it('sends one UpdateResource, already with the nested remove (go-to-k/cdkd#8078)', async () => {
    await run();
    expect(sentPatches()).toEqual([[PRIORITY, REMOVE_HEADERS]]);
    const names = mockCloudControlSend.mock.calls.map(([c]) => commandName(c));
    expect(
      names.slice(0, names.indexOf('UpdateResourceCommand')).filter((n) => n === 'GetResourceCommand')
    ).toHaveLength(1);
  });

  it('re-sends once with the nested remove after the async FAILED refusal', async () => {
    preReadRefused = true;
    outcomes = ['failed'];
    await expect(run()).resolves.toMatchObject({ physicalId: 'rule-1', wasReplaced: false });
    expect(sentPatches()).toEqual([[PRIORITY], [PRIORITY, REMOVE_HEADERS]]);
    expect(liveReads).toBeGreaterThanOrEqual(1);
  });

  it('fails with the retry\'s own refusal, without a third send', async () => {
    preReadRefused = true;
    outcomes = ['failed', 'failed'];
    await expect(run()).rejects.toThrow("Value '[]' at 'match.httpMatch.headerMatches'");
    expect(sentPatches()).toHaveLength(2);
  });
});

describe('update reads the live model afresh after an accepted write (#8033)', () => {
  // A type whose update reads the live model BEFORE sending (it is in
  // CC_READ_BACK_EMPTY_KEYS): that cached read predates the failed attempt.
  const TYPE = 'AWS::KinesisVideo::Stream';
  const BODY =
    "1 validation error detected: Value '[]' at 'extra.items' failed to satisfy constraint: Member must have length greater than or equal to 1";
  const commandName = (c: unknown): string => (c as { constructor: { name: string } }).constructor.name;

  it('decides the retry on the model read after the FAILED attempt, not the cached one', async () => {
    vi.clearAllMocks();
    clearWriteOnlyPropertiesCache();
    clearReadOnlyPropertiesCache();
    clearCreateOnlyPropertiesCache();
    mockCloudFormationSend.mockResolvedValue({ Schema: JSON.stringify({}) });
    // The pre-send read sees a non-empty member; the failed attempt left it empty.
    const reads = [
      { Name: 's', DataRetentionInHours: 24, Extra: { Items: ['x'] } },
      { Name: 's', DataRetentionInHours: 24, Extra: { Items: [] } },
    ];
    let updates = 0;
    mockCloudControlSend.mockImplementation((cmd: unknown) => {
      switch (commandName(cmd)) {
        case 'UpdateResourceCommand':
          updates++;
          return Promise.resolve({ ProgressEvent: { RequestToken: `tok${updates}` } });
        case 'GetResourceRequestStatusCommand':
          return Promise.resolve({
            ProgressEvent:
              updates === 1
                ? { OperationStatus: 'FAILED', TypeName: TYPE, Identifier: 's', ErrorCode: 'InvalidRequest', StatusMessage: BODY }
                : { OperationStatus: 'SUCCESS', Identifier: 's', ResourceModel: JSON.stringify(reads[1]) },
          });
        case 'GetResourceCommand': {
          const model = reads.length > 1 ? reads.shift()! : reads[0]!;
          return Promise.resolve({
            ResourceDescription: { Identifier: 's', Properties: JSON.stringify(model) },
          });
        }
        default:
          return Promise.resolve({});
      }
    });
    await new CloudControlProvider().update(
      'Stream',
      's',
      TYPE,
      { Name: 's', DataRetentionInHours: 48 },
      { Name: 's', DataRetentionInHours: 24 }
    );
    const patches = mockCloudControlSend.mock.calls
      .map(([c]) => c as { input: { PatchDocument?: string } })
      .filter((c) => commandName(c) === 'UpdateResourceCommand')
      .map((c) => JSON.parse(c.input.PatchDocument!) as JsonPatchOp[]);
    expect(patches).toEqual([
      [{ op: 'add', path: '/DataRetentionInHours', value: 48 }],
      [
        { op: 'add', path: '/DataRetentionInHours', value: 48 },
        { op: 'remove', path: '/Extra/Items' },
      ],
    ]);
  });
});

describe('--remove-protection flip over an async FAILED refusal (#8033 sibling site)', () => {
  const TYPE = 'AWS::DSQL::Cluster';
  const ENTRY = { property: 'DeletionProtectionEnabled', offValue: false, onValue: true };
  const BODY =
    "1 validation error detected: Value '[]' at 'tags' failed to satisfy constraint: Member must have length greater than or equal to 1";
  let failFirst: boolean;
  // The first GetResource (the pre-send read, go-to-k/cdkd#8078) is refused.
  let preReadRefused: boolean;

  const commandName = (c: unknown): string => (c as { constructor: { name: string } }).constructor.name;
  const sentPatches = (): JsonPatchOp[][] =>
    mockCloudControlSend.mock.calls
      .map(([c]) => c as { input: { PatchDocument?: string } })
      .filter((c) => commandName(c) === 'UpdateResourceCommand')
      .map((c) => JSON.parse(c.input.PatchDocument!) as JsonPatchOp[]);

  beforeEach(() => {
    vi.clearAllMocks();
    failFirst = false;
    preReadRefused = true;
    clearRemovableMembersCache();
    mockCloudFormationSend.mockResolvedValue({
      Schema: JSON.stringify({
        properties: { DeletionProtectionEnabled: { type: 'boolean' }, Tags: { type: 'array' } },
      }),
    });
    let pendingFail = false;
    mockCloudControlSend.mockImplementation((cmd: unknown) => {
      switch (commandName(cmd)) {
        case 'UpdateResourceCommand':
          pendingFail = failFirst;
          failFirst = false;
          return Promise.resolve({ ProgressEvent: { RequestToken: 'tok' } });
        case 'GetResourceRequestStatusCommand':
          return Promise.resolve({
            ProgressEvent: pendingFail
              ? { OperationStatus: 'FAILED', TypeName: TYPE, Identifier: 'c1', ErrorCode: 'InvalidRequest', StatusMessage: BODY }
              : { OperationStatus: 'SUCCESS', Identifier: 'c1' },
          });
        case 'GetResourceCommand':
          if (preReadRefused) {
            preReadRefused = false;
            return Promise.reject(
              Object.assign(new Error('not authorized to perform cloudformation:GetResource'), {
                name: 'AccessDeniedException',
              })
            );
          }
          return Promise.resolve({
            ResourceDescription: {
              Identifier: 'c1',
              Properties: JSON.stringify({ DeletionProtectionEnabled: true, Tags: [] }),
            },
          });
        default:
          return Promise.resolve({});
      }
    });
  });

  it('re-sends the flip-off once with remove /Tags and reports it landed', async () => {
    failFirst = true;
    await expect(new CloudControlProvider().disableCcProtection('C', 'c1', TYPE, ENTRY)).resolves.toBe(
      true
    );
    expect(sentPatches()).toEqual([
      [{ op: 'add', path: '/DeletionProtectionEnabled', value: false }],
      [
        { op: 'add', path: '/DeletionProtectionEnabled', value: false },
        { op: 'remove', path: '/Tags' },
      ],
    ]);
  });

  it('re-sends the re-enable once with remove /Tags', async () => {
    failFirst = true;
    await new CloudControlProvider().reEnableCcProtection('C', 'c1', TYPE, ENTRY);
    expect(sentPatches()).toEqual([
      [{ op: 'add', path: '/DeletionProtectionEnabled', value: true }],
      [
        { op: 'add', path: '/DeletionProtectionEnabled', value: true },
        { op: 'remove', path: '/Tags' },
      ],
    ]);
  });
});
