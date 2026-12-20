/**
 * go-to-k/cdkd#8704: a failed SDK-to-Cloud Control move (#6976) whose send
 * moved the identifier (#8695) keeps `provisionedBy: 'sdk'` and records the
 * SDK id at the moved values. Class: every type with an SDK provider and an
 * updatable Cloud Control identifier field has a former, and over the record
 * set's identifier input space the record left behind (a) carries the id the
 * SDK provider's own update forms and (b) is addressed by Cloud Control at the
 * identifier the send moved it to, so a revert through Cloud Control reaches it.
 */
import { describe, it, expect, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/aws-clients.js', () => {
  const clients = (region: string): Record<string, unknown> => ({
    credentialConfig: {},
    config: { region: () => Promise.resolve(region) },
    withRegion: (target: string) => clients(target),
  });
  return { getAwsClients: () => clients('us-east-1') };
});
vi.mock('@aws-sdk/client-cloudformation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-cloudformation')>();
  return {
    ...actual,
    // DescribeType unavailable: the committed snapshot's order answers (#8359).
    CloudFormationClient: vi.fn(() => ({
      send: () => Promise.reject(new Error('DescribeType unavailable in this test')),
    })),
  };
});

import {
  UPDATABLE_IDENTIFIER_FIELDS,
  identifierAfterUpdate,
  markMovedIdentifier,
  recordAfterMovedFailure,
} from '../../../src/provisioning/cloud-control/moved-identifier.js';
import { SDK_ID_AT_MOVED_IDENTIFIER } from '../../../src/provisioning/sdk-id-at-moved-identifier.js';
import { ccIdentifierFromSdkRecord } from '../../../src/provisioning/cc-identifier-from-sdk.js';
import { PROPERTY_COVERAGE_BY_TYPE } from '../../../src/provisioning/property-coverage.js';
import { recordSetCompositeId } from '../../../src/provisioning/providers/route53/shared.js';
import type { ResourceState } from '../../../src/types/state.js';

describe('the population (go-to-k/cdkd#8704)', () => {
  it('every type with an SDK provider and an updatable identifier field has an SDK id former', () => {
    const population = [...UPDATABLE_IDENTIFIER_FIELDS.keys()].filter((type) =>
      PROPERTY_COVERAGE_BY_TYPE.has(type)
    );
    // A literal, so a population that drops to nothing fails.
    expect(population).toEqual(['AWS::Route53::RecordSet']);
    expect(population.filter((type) => !SDK_ID_AT_MOVED_IDENTIFIER.has(type))).toEqual([]);
    // No stale former for a type that left the population.
    expect([...SDK_ID_AT_MOVED_IDENTIFIER.keys()].filter((t) => !population.includes(t))).toEqual(
      []
    );
  });
});

const TYPE = 'AWS::Route53::RecordSet';
const ZONE = 'Z0000000000000000001';
const NAMES = ['a.e8704.example.com.', 'b.e8704.example.com.', 'A.E8704.example.com'];
const TYPES = ['A', 'TXT'];
const SET_IDS = [undefined, 's1', 's2'];

function bags(): Array<Record<string, unknown>> {
  return NAMES.flatMap((Name) =>
    TYPES.flatMap((Type) =>
      SET_IDS.map((SetIdentifier) => ({
        HostedZoneId: ZONE,
        Name,
        Type,
        TTL: '60',
        ResourceRecords: ['"x"'],
        ...(SetIdentifier !== undefined && { SetIdentifier, Weight: 10 }),
      }))
    )
  );
}

describe('a failed SDK-to-Cloud Control move over the record set identifier space (#8704)', () => {
  it('records the SDK provider id at the moved values, addressed by Cloud Control where it now is', async () => {
    let moved = 0;
    for (const previous of bags()) {
      const record = {
        physicalId: recordSetCompositeId(ZONE, previous['Name'], previous['Type']),
        resourceType: TYPE,
        provisionedBy: 'sdk',
        properties: previous,
        attributes: {},
        dependencies: [],
      } as unknown as ResourceState;
      // The id the move sends to (#6976), then where the send left the record (#8695).
      const sentTo = await ccIdentifierFromSdkRecord(record);
      for (const sent of bags()) {
        const after = await identifierAfterUpdate({
          resourceType: TYPE,
          physicalId: sentTo,
          previous,
          desired: sent,
        });
        if (after === undefined) continue;
        expect(after.kind).toBe('moved');
        if (after.kind !== 'moved') continue;
        moved++;
        const error = markMovedIdentifier(new Error('failed after the send'), 'RW', TYPE, after.id);
        const left = recordAfterMovedFailure(record, error, 'RW', { ...sent, TTL: '300' });
        const label = `${JSON.stringify(previous)} -> ${JSON.stringify(sent)}`;
        expect(left.provisionedBy, label).toBe('sdk');
        // (a) As `updateRecordSet` forms it from the sent values.
        expect(left.physicalId, label).toBe(recordSetCompositeId(ZONE, sent['Name'], sent['Type']));
        // (b) A revert through Cloud Control addresses the moved identifier.
        expect(await ccIdentifierFromSdkRecord(left), label).toBe(after.id);
        // Only the identifier fields are rebased; the rest keeps the previous values (as #8700's branch).
        expect(left.properties?.['TTL'], label).toBe('60');
        // A CloudFormation-imported scalar id (the record name) is kept: the SDK
        // provider addresses it by the properties, which name the moved record.
        const scalar = { ...record, physicalId: String(previous['Name']) } as ResourceState;
        const leftScalar = recordAfterMovedFailure(scalar, error, 'RW', sent);
        expect(leftScalar.physicalId, label).toBe(previous['Name']);
        for (const field of ['Name', 'Type', 'SetIdentifier']) {
          expect(leftScalar.properties?.[field], `${label} ${field}`).toBe(sent[field]);
        }
      }
    }
    // 18 bags: every ordered pair but the 18 identical ones moves the identifier.
    expect(moved).toBe(18 * 18 - 18);
  });
});
