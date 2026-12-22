import { describe, it, expect } from 'vite-plus/test';
import {
  STATE_SCHEMA_VERSION_CURRENT,
  STATE_SCHEMA_VERSIONS_READABLE,
  type StackState,
  type StateOutputReadEntry,
} from '../../../src/types/state.js';

describe('State schema v8 — outputReads for Fn::GetStackOutput enumeration', () => {
  it('current schema version is at least 8 (subsequent bumps may carry this forward)', () => {
    expect(STATE_SCHEMA_VERSION_CURRENT).toBeGreaterThanOrEqual(8);
  });

  it('readers accept every prior version + v8', () => {
    expect(STATE_SCHEMA_VERSIONS_READABLE).toContain(1);
    expect(STATE_SCHEMA_VERSIONS_READABLE).toContain(2);
    expect(STATE_SCHEMA_VERSIONS_READABLE).toContain(3);
    expect(STATE_SCHEMA_VERSIONS_READABLE).toContain(4);
    expect(STATE_SCHEMA_VERSIONS_READABLE).toContain(5);
    expect(STATE_SCHEMA_VERSIONS_READABLE).toContain(6);
    expect(STATE_SCHEMA_VERSIONS_READABLE).toContain(7);
    expect(STATE_SCHEMA_VERSIONS_READABLE).toContain(8);
  });

  it('a v7 state blob (no outputReads) deserializes cleanly and the field is undefined', () => {
    const v7Blob = JSON.stringify({
      version: 7,
      stackName: 'LegacyV7Stack',
      region: 'us-east-1',
      resources: {
        MyParam: {
          physicalId: '/legacy/param',
          resourceType: 'AWS::SSM::Parameter',
          properties: {},
          attributes: {},
          dependencies: [],
          provisionedBy: 'sdk',
        },
      },
      outputs: { ParamArn: 'arn:aws:ssm:us-east-1:1234567890:parameter/legacy/param' },
      imports: [
        { sourceStack: 'Producer', sourceRegion: 'us-east-1', exportName: 'ProducerArn' },
      ],
      lastModified: 1717024800000,
    });
    const parsed = JSON.parse(v7Blob) as StackState;
    expect(parsed.version).toBe(7);
    expect(parsed.outputReads).toBeUndefined();
    expect(parsed.imports).toBeDefined();
  });

  it('a v8 state blob round-trips outputReads through JSON', () => {
    const entry: StateOutputReadEntry = {
      sourceStack: 'Producer',
      sourceRegion: 'us-west-2',
      outputName: 'ProducerArn',
    };
    const v8State: StackState = {
      version: 8,
      stackName: 'ConsumerStack',
      region: 'us-east-1',
      resources: {},
      outputs: {},
      outputReads: [entry],
      lastModified: 1717024800000,
    };
    const round = JSON.parse(JSON.stringify(v8State)) as StackState;
    expect(round.version).toBe(8);
    expect(round.outputReads).toEqual([entry]);
  });

  it('a v8 state blob with both imports and outputReads serializes both', () => {
    const v8State: StackState = {
      version: 8,
      stackName: 'MixedConsumer',
      region: 'us-east-1',
      resources: {},
      outputs: {},
      imports: [
        { sourceStack: 'Producer', sourceRegion: 'us-east-1', exportName: 'ProducerExportName' },
      ],
      outputReads: [
        { sourceStack: 'Producer', sourceRegion: 'us-east-1', outputName: 'ProducerOutputName' },
      ],
      lastModified: 0,
    };
    const round = JSON.parse(JSON.stringify(v8State)) as StackState;
    expect(round.imports).toHaveLength(1);
    expect(round.outputReads).toHaveLength(1);
    expect(round.outputReads?.[0]?.outputName).toBe('ProducerOutputName');
  });

  it('JSON.stringify omits undefined outputReads (legacy v7 shape stays v7-shaped on rewrite of an empty consumer)', () => {
    const v8State: StackState = {
      version: 8,
      stackName: 'NoGetStackOutputRefs',
      region: 'us-east-1',
      resources: {},
      outputs: {},
      lastModified: 0,
    };
    const serialized = JSON.stringify(v8State);
    expect(serialized).not.toContain('outputReads');
  });

  it('a single producer with multiple distinct output names yields multiple StateOutputReadEntry rows', () => {
    const entries: StateOutputReadEntry[] = [
      { sourceStack: 'Producer', sourceRegion: 'us-east-1', outputName: 'OutA' },
      { sourceStack: 'Producer', sourceRegion: 'us-east-1', outputName: 'OutB' },
    ];
    const v8State: StackState = {
      version: 8,
      stackName: 'C',
      region: 'us-east-1',
      resources: {},
      outputs: {},
      outputReads: entries,
      lastModified: 0,
    };
    const round = JSON.parse(JSON.stringify(v8State)) as StackState;
    expect(round.outputReads).toHaveLength(2);
    expect(round.outputReads?.map((e) => e.outputName)).toEqual(['OutA', 'OutB']);
  });
});
