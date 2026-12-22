import { describe, it, expect, vi } from 'vite-plus/test';

vi.mock('../../../src/provisioning/cc-top-level-removals.js', async (importOriginal) => {
  const real =
    await importOriginal<typeof import('../../../src/provisioning/cc-top-level-removals.js')>();
  const table = new Map(real.CC_TOP_LEVEL_REMOVALS);
  table.set('AWS::Test::Resets', {
    Options: { verdict: 'reset', measuredOn: '2026-12-22', evidence: 'test' } as never,
  });
  return { ...real, CC_TOP_LEVEL_REMOVALS: table };
});

import { sendWithEmptyKeyRetry } from '../../../src/provisioning/cc-model-validation-empty-key-retry.js';
import { keptUndeclaredLog } from '../../../src/provisioning/cc-kept-undeclared-retry.js';
import { readModelSchemaOf } from '../../../src/provisioning/cc-read-model-refusals.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';

type Bag = Record<string, unknown>;

/** The B2BI partnership as measured on us-east-1: only InboundEdi is declared. */
const INBOUND = { X12: { AcknowledgmentOptions: { FunctionalAcknowledgment: 'NONE' } } };
const LIVE: Bag = {
  Name: 'n',
  CapabilityOptions: {
    InboundEdi: INBOUND,
    OutboundEdi: { X12: { Common: { Delimiters: {}, ValidateEdi: true } } },
  },
};
const DESIRED: Bag = { Name: 'n', CapabilityOptions: { InboundEdi: INBOUND } };
const PATCH: JsonPatchOp[] = [{ op: 'remove', path: '/Tags' }];
const REMOVAL: JsonPatchOp = { op: 'remove', path: '/CapabilityOptions/OutboundEdi' };
const COMMON = {
  type: 'object',
  properties: { Delimiters: { type: 'object', properties: { ComponentSeparator: {} } } },
};
const SCHEMA: Bag = {
  properties: {
    Name: { type: 'string' },
    Options: { type: 'object', properties: { Inner: { type: 'object', properties: { On: {} } } } },
    CapabilityOptions: {
      type: 'object',
      properties: { InboundEdi: { type: 'object' }, OutboundEdi: { $ref: '#/definitions/Edi' } },
    },
    Tags: { type: 'array' },
    Response: {
      type: 'object',
      properties: {
        Status: { type: 'string' },
        Action: {
          oneOf: [
            { properties: { Count: { type: 'object', additionalProperties: false } } },
            { properties: { Block: { type: 'object', additionalProperties: false } } },
          ],
        },
      },
    },
  },
  definitions: {
    // The registry spells this union without `properties` of its own.
    Edi: { type: 'object', oneOf: [{ required: ['X12'], properties: { X12: { type: 'object', properties: { Common: COMMON } } } }] },
  },
};
const refused = (text = 'componentSeparator is required', ccErrorCode = 'InvalidRequest'): Error =>
  Object.assign(new Error(`UPDATE failed for R: ${text}`), {
    name: 'CloudControlOperationFailedError',
    ccOperation: 'UPDATE',
    ccErrorCode,
  });

async function drive(over: Bag = {}, errors: Error[] = [refused()]) {
  const sent: JsonPatchOp[][] = [];
  const warn = vi.fn();
  const { live = LIVE, schema = SCHEMA, ...rest } = over as { live?: Bag; schema?: Bag };
  const outcome = await sendWithEmptyKeyRetry({
    patch: PATCH,
    desired: DESIRED,
    resourceType: 'AWS::B2BI::Partnership',
    removable: () => Promise.resolve(undefined),
    namedRemovable: () => Promise.resolve(undefined),
    replaceable: () => Promise.resolve(undefined),
    retryNamedUndeclaredMembers: true,
    readLiveModel: () => Promise.resolve(structuredClone(live)),
    send: (patch: readonly JsonPatchOp[]) => {
      sent.push([...patch]);
      const error = errors[sent.length - 1];
      return error === undefined ? Promise.resolve('done') : Promise.reject(error);
    },
    onRetry: () => undefined,
    ...keptUndeclaredLog('R', warn),
    ...{ readModelSchema: () => Promise.resolve(readModelSchemaOf('AWS::Test::T', schema)) },
    ...rest,
  }).catch((error: unknown) => error);
  return { sent, outcome, warn };
}

describe('the last re-send leaves out undeclared settings AWS reads back unset', () => {
  it('re-sends once without the subtree and warns with its name, not its value', async () => {
    const { sent, outcome, warn } = await drive();
    expect(outcome).toBe('done');
    expect(sent).toEqual([PATCH, [...PATCH, REMOVAL]]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain('/CapabilityOptions/OutboundEdi');
    expect(warn.mock.calls[0]![0]).not.toContain('ValidateEdi');
  });

  it('a second refusal propagates and carries the first', async () => {
    const second = refused('still refused');
    const { sent, outcome } = await drive({}, [refused(), second]);
    expect(sent).toHaveLength(2);
    expect(outcome).toBe(second);
    expect(second.message).toContain('componentSeparator is required');
  });

  const outbound = { OutboundEdi: { X12: { Common: { Delimiters: {} } } } };
  it.each([
    ['the subtree is declared', { desired: { CapabilityOptions: { InboundEdi: {}, ...outbound } } }],
    ['the patch writes it', { patch: [{ op: 'add', path: '/CapabilityOptions', value: outbound }] }],
    ['it holds no unset member', { live: { CapabilityOptions: { InboundEdi: {}, OutboundEdi: { A: 1 } } } }],
    ['its removal would empty the parent', { live: { CapabilityOptions: outbound } }],
    [
      'it holds a create-only path',
      {
        schema: {
          ...SCHEMA,
          createOnlyProperties: ['/properties/CapabilityOptions/OutboundEdi/X12'],
        },
      },
    ],
    ['the bag was read back from AWS', { desiredIsReadBack: true }],
    ['the caller did not opt in', { retryNamedUndeclaredMembers: undefined }],
  ])('sends once when %s', async (_label, over) => {
    const error = refused();
    const { sent, outcome, warn } = await drive(over as Bag, [error]);
    expect(outcome).toBe(error);
    expect(sent).toHaveLength(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it('keeps an empty object that is a choice, as Shield spells Block', async () => {
    const live = { Response: { Status: 'ENABLED', Action: { Block: {} } } };
    const { sent, warn } = await drive({ live, desired: {} });
    expect(sent).toHaveLength(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it('sends once when the schema or the model cannot be read', async () => {
    const error = refused();
    const schemaless = await drive({ readModelSchema: () => Promise.resolve(undefined) }, [error]);
    expect(schemaless.outcome).toBe(error);
    expect(schemaless.sent).toHaveLength(1);
    const blind = await drive({ readLiveModel: () => Promise.reject(new Error('denied')) }, [error]);
    expect(blind.outcome).toBe(error);
    expect(blind.sent).toHaveLength(1);
  });

  it('sends once after a denial', async () => {
    const { sent } = await drive({}, [refused('no', 'AccessDenied')]);
    expect(sent).toHaveLength(1);
  });

  it('keeps a top-level member whose removal is measured to reset it', async () => {
    const live = { Options: { Inner: {} } };
    const over = { live, desired: {} };
    const reset = await drive({ ...over, resourceType: 'AWS::Test::Resets' });
    expect(reset.sent).toHaveLength(1);
    const unmeasured = await drive({ ...over, resourceType: 'AWS::Test::Unmeasured' });
    expect(unmeasured.sent[1]).toEqual([...PATCH, { op: 'remove', path: '/Options' }]);
  });
});
