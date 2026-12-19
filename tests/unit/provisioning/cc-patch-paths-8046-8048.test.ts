/**
 * The Cloud Control update patch never reaches a path AWS refuses to see
 * touched (go-to-k/cdkd#8046, go-to-k/cdkd#8048), over each class's whole
 * input space:
 *
 * - every measured exclusive read-back pair × every op kind on the written
 *   key gets the read-back spelling removed;
 * - every dotted read-only path of every type in cdkd's registry snapshot,
 *   added, changed or removed by the template, produces no op on, under or
 *   above it.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { GetResourceCommand, UpdateResourceCommand } from '@aws-sdk/client-cloudcontrol';

const mockCcSend = vi.fn();
const schemas: Record<string, { readOnlyProperties?: string[]; writeOnlyProperties?: string[] }> =
  {};

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: mockCcSend, config: { region: () => Promise.resolve('us-east-1') } },
    cloudFormation: {
      send: vi.fn(async (command: { input: { TypeName?: string } }) => {
        const schema = schemas[command.input.TypeName ?? ''];
        return schema === undefined ? {} : { Schema: JSON.stringify(schema) };
      }),
    },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => {
    const child = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      child: vi.fn(() => child),
    };
    return { child: () => child, debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  },
}));

vi.mock('../../../src/provisioning/create-only-properties.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/provisioning/create-only-properties.js')>()),
  getCreateOnlyPropertyPaths: () => Promise.resolve([]),
}));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import {
  CC_READ_BACK_EXCLUSIVE_KEYS,
  withCcReadBackExclusiveKeyRemovals,
} from '../../../src/provisioning/cc-read-back-exclusive-keys.js';
import { dropDeclaredReadOnlyPaths } from '../../../src/provisioning/cc-declared-read-only-paths.js';
import { JsonPatchGenerator, type JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';
import { READ_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/read-only-snapshot.generated.js';
import { WRITE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/write-only-snapshot.generated.js';
import { readOnlyPathsFromSegments } from '../../../src/provisioning/read-only-paths.js';
import { clearReadOnlyPropertiesCache } from '../../../src/provisioning/read-only-properties.js';
import { clearWriteOnlyPropertiesCache } from '../../../src/provisioning/write-only-properties.js';

describe('exclusive read-back pairs, every pair × every op kind (go-to-k/cdkd#8046)', () => {
  const pairs = Object.entries(CC_READ_BACK_EXCLUSIVE_KEYS).flatMap(([type, list]) =>
    list.flatMap(({ readBack, writtenAs }) => writtenAs.map((key) => ({ type, readBack, key })))
  );

  it('covers every measured pair (a literal floor: a dropped entry fails here)', () => {
    expect(Object.keys(CC_READ_BACK_EXCLUSIVE_KEYS)).toHaveLength(6);
    expect(pairs).toHaveLength(13);
  });

  it('holds the mechanism premise: each written key is write-only, each read-back key is readable', () => {
    for (const { type, readBack, key } of pairs) {
      const writeOnly = WRITE_ONLY_PATHS_SNAPSHOT.get(type);
      const readOnly = READ_ONLY_PATHS_SNAPSHOT.get(type);
      expect(writeOnly, type).toBeDefined();
      expect(writeOnly!.some((p) => p.length === 1 && p[0] === key), `${type} ${key}`).toBe(true);
      // The read-back key itself is readable; a write-only member under it
      // (Firehose's ExtendedS3DestinationConfiguration.CustomTimeZone) is not it.
      const isTop = (p: readonly string[]) => p.length === 1 && p[0] === readBack;
      expect(writeOnly!.some(isTop), `${type} ${readBack}`).toBe(false);
      expect(readOnly!.some(isTop), `${type} ${readBack}`).toBe(false);
    }
  });

  it('removes the read-back key whatever the op does to the written key', async () => {
    let cases = 0;
    for (const { type, readBack, key } of pairs) {
      const live = { [readBack]: 'read-back' };
      for (const op of [
        { op: 'add', path: `/${key}`, value: 'v' },
        { op: 'replace', path: `/${key}`, value: 'v' },
        { op: 'remove', path: `/${key}` },
        { op: 'replace', path: `/${key}/Member`, value: 'v' },
      ] as JsonPatchOp[]) {
        const removal = { op: 'remove', path: `/${readBack}` };
        expect(
          await withCcReadBackExclusiveKeyRemovals(type, [op], {}, () => Promise.resolve(live)),
          `${type} ${op.op} ${op.path}`
        ).toEqual([op, removal]);
        // The template declaring the read-back key keeps it.
        expect(
          await withCcReadBackExclusiveKeyRemovals(type, [op], { [readBack]: 'x' }, () =>
            Promise.resolve(live)
          )
        ).toEqual([op]);
        cases++;
      }
    }
    expect(cases).toBe(52);
  });
});

describe('declared read-only paths, every snapshot path × add / change / remove (go-to-k/cdkd#8048)', () => {
  /** A bag declaring `value` at dotted `path`. */
  function declaring(path: string, value: unknown): Record<string, unknown> {
    const segments = path.split('.');
    let node: unknown = value;
    for (let i = segments.length - 1; i >= 1; i--) node = { [segments[i]!]: node };
    return { [segments[0]!]: node };
  }

  /** Whether an op path is `pointer`, under it, or above it. */
  function reaches(opPath: string, pointer: string): boolean {
    return (
      opPath === pointer || opPath.startsWith(`${pointer}/`) || pointer.startsWith(`${opPath}/`)
    );
  }

  it('sends no op reaching any read-only path, where the bags without the drop did', () => {
    const generator = new JsonPatchGenerator();
    let arms = 0;
    let nested = 0;
    for (const [type, segments] of READ_ONLY_PATHS_SNAPSHOT) {
      const paths = readOnlyPathsFromSegments(segments).paths;
      for (const path of paths) {
        const pointer = `/${path.split('.').join('/')}`;
        // A writable change beside it keeps the patch non-empty.
        const sibling = { ZzWritable: 1 };
        const changed = { ZzWritable: 2 };
        for (const [previous, desired] of [
          [{ ...sibling }, { ...changed, ...declaring(path, 'arn:new') }],
          [{ ...sibling, ...declaring(path, 'arn:old') }, { ...changed, ...declaring(path, 'arn:new') }],
          [{ ...sibling, ...declaring(path, 'arn:old') }, { ...changed }],
        ] as Array<[Record<string, unknown>, Record<string, unknown>]>) {
          // Vacuity floor: without the drop, the patch reaches the path.
          expect(
            generator.generatePatch(previous, desired).some((op) => reaches(op.path, pointer)),
            `${type} ${path} (pre-drop)`
          ).toBe(true);
          dropDeclaredReadOnlyPaths([previous, desired], paths);
          const patch = generator.generatePatch(previous, desired);
          expect(
            patch.filter((op) => reaches(op.path, pointer)),
            `${type} ${path}`
          ).toEqual([]);
          expect(patch).toEqual([{ op: 'add', path: '/ZzWritable', value: 2 }]);
          arms++;
        }
        if (path.includes('.')) nested++;
      }
    }
    // Literal floors (a snapshot refresh may raise them, never drop below).
    expect(arms).toBeGreaterThanOrEqual(18000);
    expect(nested).toBeGreaterThanOrEqual(400);
  });

  it('keeps `{}` on a side the drop emptied while the other side still holds the object', () => {
    const generator = new JsonPatchGenerator();
    // Removing the writable sibling must not become a removal of the whole
    // object, which would reach the read-only member AWS holds there.
    for (const [previous, desired] of [
      [{ Foo: { RO: 'arn', W: 1 } }, { Foo: { RO: 'arn' } }],
      [{ Foo: { RO: 'arn' } }, { Foo: { RO: 'arn', W: 1 } }],
      [{ A: { B: { RO: 'arn', W: 1 } } }, { A: { B: { RO: 'arn' } } }],
    ] as Array<[Record<string, unknown>, Record<string, unknown>]>) {
      const paths = ['Foo.RO', 'A.B.RO'];
      expect(dropDeclaredReadOnlyPaths([previous, desired], paths)).toBe(true);
      const patch = generator.generatePatch(previous, desired);
      expect(patch.some((op) => op.op === 'remove'), JSON.stringify(patch)).toBe(false);
      expect(patch).toHaveLength(1);
      expect(JSON.stringify(patch)).not.toContain('"RO"');
    }
  });

  it('keeps a writable sibling of a dropped member, and an object the template declared empty', () => {
    const bag: Record<string, unknown> = {
      FunctionMetadata: { FunctionARN: 'arn', Other: 1 },
      Empty: {},
    };
    const original = bag['FunctionMetadata'];
    expect(dropDeclaredReadOnlyPaths([bag], ['FunctionMetadata.FunctionARN', 'Empty.X'])).toBe(true);
    expect(bag).toEqual({ FunctionMetadata: { Other: 1 }, Empty: {} });
    // The caller's nested object is never mutated.
    expect(original).toEqual({ FunctionARN: 'arn', Other: 1 });
    expect(dropDeclaredReadOnlyPaths([bag], undefined)).toBe(false);
  });
});

describe('CloudControlProvider.update wiring (go-to-k/cdkd#8046, go-to-k/cdkd#8048)', () => {
  let sentPatch: JsonPatchOp[] | undefined;
  let live: Record<string, unknown>;

  beforeEach(() => {
    clearReadOnlyPropertiesCache();
    clearWriteOnlyPropertiesCache();
    mockCcSend.mockReset();
    sentPatch = undefined;
    mockCcSend.mockImplementation((command: unknown) => {
      if (command instanceof GetResourceCommand) {
        return Promise.resolve({ ResourceDescription: { Properties: JSON.stringify(live) } });
      }
      if (command instanceof UpdateResourceCommand) {
        sentPatch = JSON.parse(command.input.PatchDocument as string) as JsonPatchOp[];
        return Promise.reject(new Error('stop after UpdateResource'));
      }
      return Promise.reject(new Error(`unexpected command ${String(command)}`));
    });
  });

  it("sends an EventBusPolicy's Condition removal with the read-back Statement removed", async () => {
    schemas['AWS::Events::EventBusPolicy'] = {
      writeOnlyProperties: ['/properties/Action', '/properties/Condition', '/properties/Principal'],
    };
    // The read model, measured (us-east-1, go-to-k/cdkd#8046).
    live = {
      EventBusName: 'b',
      StatementId: 's1',
      Statement: { Sid: 's1', Effect: 'Allow', Principal: '*', Action: 'events:PutEvents' },
    };
    const base = { EventBusName: 'b', StatementId: 's1', Action: 'events:PutEvents', Principal: '*' };
    const condition = { Type: 'StringEquals', Key: 'aws:PrincipalOrgID', Value: 'o-abcdefghij' };
    await new CloudControlProvider()
      .update('R', 'b|s1', 'AWS::Events::EventBusPolicy', base, { ...base, Condition: condition })
      .catch(() => undefined);

    // The patch measured to succeed, leaving the policy without the condition.
    expect(sentPatch).toEqual([
      { op: 'add', path: '/Action', value: 'events:PutEvents' },
      { op: 'add', path: '/Principal', value: '*' },
      { op: 'remove', path: '/Statement' },
    ]);
  });

  it('sends an AppSync function\'s CodeS3Location update with the read-back Code removed', async () => {
    schemas['AWS::AppSync::FunctionConfiguration'] = {
      writeOnlyProperties: [
        '/properties/CodeS3Location',
        '/properties/RequestMappingTemplateS3Location',
        '/properties/ResponseMappingTemplateS3Location',
      ],
    };
    live = { ApiId: 'a', Name: 'f', DataSourceName: 'd', Code: 'export function request(){}' };
    const base = { ApiId: 'a', Name: 'f', DataSourceName: 'd' };
    await new CloudControlProvider()
      .update(
        'F',
        'arn:f',
        'AWS::AppSync::FunctionConfiguration',
        { ...base, CodeS3Location: 's3://b/new.js' },
        { ...base, CodeS3Location: 's3://b/old.js' }
      )
      .catch(() => undefined);

    expect(sentPatch).toEqual([
      { op: 'add', path: '/CodeS3Location', value: 's3://b/new.js' },
      { op: 'remove', path: '/Code' },
    ]);
  });

  it("sends nothing for a CloudFront function's removed read-only FunctionMetadata", async () => {
    schemas['AWS::CloudFront::Function'] = {
      readOnlyProperties: [
        '/properties/FunctionARN',
        '/properties/FunctionMetadata/FunctionARN',
        '/properties/Stage',
      ],
    };
    const base = { Name: 'fn', AutoPublish: false, FunctionCode: 'x' };
    const metadata = { FunctionMetadata: { FunctionARN: 'arn:aws:cloudfront::1:function/fn' } };
    const provider = new CloudControlProvider();
    const result = await provider.update(
      'R',
      'fn',
      'AWS::CloudFront::Function',
      base,
      { ...base, ...metadata }
    );
    expect(result).toMatchObject({ physicalId: 'fn', sentNothing: true });
    expect(mockCcSend).not.toHaveBeenCalled();

    // Beside another change, only that change is sent.
    await provider
      .update(
        'R',
        'fn',
        'AWS::CloudFront::Function',
        { ...base, FunctionCode: 'y' },
        { ...base, ...metadata }
      )
      .catch(() => undefined);
    expect(sentPatch).toEqual([{ op: 'add', path: '/FunctionCode', value: 'y' }]);
  });
});
