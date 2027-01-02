import { describe, expect, it } from 'vite-plus/test';
import {
  STATE_SCHEMA_VERSION_CURRENT,
  STATE_SCHEMA_VERSIONS_READABLE,
  classifyStateRecordAccess,
  stateSchemaVersionFor,
} from '../../../src/types/state.js';

describe('FSx route ownership in schema v20 (#9925)', () => {
  it('keeps all earlier versions writable without inferring ownership', () => {
    expect(STATE_SCHEMA_VERSION_CURRENT).toBe(20);
    expect(STATE_SCHEMA_VERSIONS_READABLE).toEqual(Array.from({ length: 20 }, (_, n) => n + 1));
    for (const v of STATE_SCHEMA_VERSIONS_READABLE)
      expect(classifyStateRecordAccess(v, undefined)).toEqual({ kind: 'writable' });
    expect(stateSchemaVersionFor({resources: { Fs: { observedProperties: { OntapConfiguration: { RouteTableIds: ['rtb-abc'] } } } }})).toBe(16);
  });

  it.each(['OntapConfiguration','OpenZFSConfiguration'])('protects interrupted %s restores', key => {
    expect(stateSchemaVersionFor({resources:{Fs:{unsettledProperties:[key],unsettledItems:{[key + '.UpdateMembers']:['ThroughputCapacity']}}}})).toBe(20);
    const state = {unsettledProperties:[key],unsettledItems:{[key + '.RouteTableIds']: ['rtb-aaa']}};
    expect(stateSchemaVersionFor({resources: { Fs: state }})).toBe(20);
    expect(stateSchemaVersionFor({orphans: [{state}]})).toBe(20);
    expect(stateSchemaVersionFor({supersededResources: [{state}]})).toBe(20);
    expect(stateSchemaVersionFor({resources:{Fs:{unsettledItems:{Tags:['x']}}}})).toBe(16);
  });

  it.each([[], ['rtb-abc']].map(ids => ({ ids })))('requires v20 for $ids in every record holder until released', ({ ids }) => {
    const state = { retainedFsxRouteTableIds: ids };
    const held = { state: {}, heldForCredentialReaders: {} };
    expect(stateSchemaVersionFor({resources: { Fs: state }})).toBe(20);
    expect(stateSchemaVersionFor({orphans: [{state}]})).toBe(20);
    expect(stateSchemaVersionFor({supersededResources: [held, {state}]})).toBe(20);
    expect(stateSchemaVersionFor({supersededResources: [held]})).toBe(19);
    expect(stateSchemaVersionFor({resources: {Fs: {}}})).toBe(16);
  });
});
