/**
 * go-to-k/cdkd#8038 review: a delete's bag is converted to its schema's scalar
 * types, while the sibling records a holder check reads are as an older cdkd
 * wrote them. A string member recorded as a number (`123456789012`) or a
 * boolean spelled `'False'` must still pair, or the delete removes what
 * another record of the stack holds. Each case pairs a converted bag with a
 * record holding the other representation.
 */
import { describe, it, expect } from 'vite-plus/test';
import { withStackRecords, type StackRecordsView } from '../../../src/deployment/stack-records-scope.js';
import { stackIngressRuleHolder } from '../../../src/provisioning/providers/ec2/sg-support.js';
import { membersHeldBySurvivors, sharedSlot } from '../../../src/provisioning/surviving-holders.js';
import { stackOwnHolders } from '../../../src/provisioning/stack-own-holders.js';
import { stackRecordHoldingKey } from '../../../src/provisioning/foreign-create-holder.js';
import { comparableBag, scalarText } from '../../../src/provisioning/comparable-scalars.js';
import type { ResourceState } from '../../../src/types/state.js';

const record = (
  resourceType: string,
  physicalId: string,
  properties: Record<string, unknown>
): ResourceState => ({ resourceType, physicalId, properties, attributes: {}, dependencies: [] });

const view = (records: Record<string, ResourceState>): StackRecordsView =>
  ({
    live: () => Object.entries(records),
    survivors: () => Object.entries(records),
  }) as unknown as StackRecordsView;

describe('holder checks compare one representation (go-to-k/cdkd#8038)', () => {
  it('an ingress rule whose owner id a sibling records as a number is held', () => {
    const sibling = record('AWS::EC2::SecurityGroupIngress', 'sg-1|tcp|443|443', {
      GroupId: 'sg-1',
      IpProtocol: 'tcp',
      FromPort: 443,
      ToPort: 443,
      SourceSecurityGroupId: 'sg-2',
      SourceSecurityGroupOwnerId: 123456789012,
    });
    const converted = {
      GroupId: 'sg-1',
      IpProtocol: 'tcp',
      FromPort: 443,
      ToPort: 443,
      SourceSecurityGroupId: 'sg-2',
      SourceSecurityGroupOwnerId: '123456789012',
    };
    expect(stackIngressRuleHolder([['Other', sibling]], 'Self', 'sg-1', converted)).toBe('Other');
    // ...and the other way round.
    const stringSibling = record('AWS::EC2::SecurityGroupIngress', 'x', converted);
    expect(
      stackIngressRuleHolder([['Other', stringSibling]], 'Self', 'sg-1', sibling.properties!)
    ).toBe('Other');
  });

  it("a shared slot whose holder records 'False' / '5432' is the deleted bag's: left", () => {
    const holder = record('AWS::Lambda::EventInvokeConfig', 'fn|$LATEST', {
      FunctionName: 'fn',
      MaximumRetryAttempts: '2',
      Flag: 'False',
    });
    const slot = withStackRecords(view({ Other: holder }), () =>
      sharedSlot('AWS::Lambda::EventInvokeConfig', 'Self', 'fn|$LATEST', {
        FunctionName: 'fn',
        MaximumRetryAttempts: 2,
        Flag: false,
      })
    );
    expect(slot).toEqual({ kind: 'leave', holder: 'Other' });
  });

  it('a member a survivor records as a number is held', () => {
    const holder = record('AWS::IAM::UserToGroupAddition', 'x', { GroupName: 'g', Users: [12345] });
    const held = withStackRecords(view({ Other: holder }), () =>
      membersHeldBySurvivors('AWS::IAM::UserToGroupAddition', 'Self', (r) =>
        ((r.properties?.['Users'] as unknown[]) ?? []).filter(
          (u): u is string => typeof u === 'string'
        )
      )
    );
    expect(held.get('12345')).toBe('Other');
  });

  it("a group a stack user names as a number is the group's own holder", () => {
    const user = record('AWS::IAM::User', 'alice', { Groups: [12345] });
    const holders = withStackRecords(view({ Alice: user }), () =>
      stackOwnHolders('AWS::IAM::Group', '12345')
    );
    expect(holders.map((h) => h.name)).toEqual(['alice']);
  });

  it('a create-path holder check reads a record member as its text', () => {
    const sibling = record('AWS::Some::Thing', 'id-1', { Port: 8080 });
    const found = withStackRecords(view({ Other: sibling }), () =>
      stackRecordHoldingKey(false, (w) => w.properties?.['Port'] === '8080')
    );
    expect(found).toBeDefined();
  });

  it('the representations', () => {
    expect(scalarText({ a: [1, true, 'x'], b: null })).toEqual({ a: ['1', 'true', 'x'], b: null });
    expect(comparableBag({ a: 'False', b: false, c: 'TRUE', d: 'Truex' })).toEqual({
      a: 'false',
      b: 'false',
      c: 'true',
      d: 'Truex',
    });
  });
});
