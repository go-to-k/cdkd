import { describe, it, expect } from 'vite-plus/test';
import { handlerToSend } from '../../../../src/provisioning/providers/lambda-function/handler-restore.js';
import { endpointSecurityGroupsToSend } from '../../../../src/provisioning/providers/rds-dbproxy/endpoint-security-groups.js';

/**
 * go-to-k/cdkd#7563: a property a template removed is kept live (CloudFormation
 * parity) and the state record then omits the key. A later deploy that declares
 * it again, even at AWS's default, must still send the write: a record without
 * the key says nothing about the live value.
 */
const common = {
  replayingState: false,
  restoredObservedProperties: undefined,
  logicalId: 'L',
  warn: () => {},
};

describe('Lambda handlerToSend over a record without Handler (#7563)', () => {
  it('sends the declared handler', () => {
    expect(handlerToSend({ ...common, desired: 'index.handler', previous: undefined })).toBe(
      'index.handler'
    );
  });
});

describe('RDS DBProxyEndpoint endpointSecurityGroupsToSend over a record without the list (#7563)', () => {
  // A declared [] over a record without the list sends nothing, the shape
  // CloudFormation measured for Kinesis DesiredShardLevelMetrics (a no-op);
  // left as is, unmeasured for this type (#7563).
  it('sends nothing for a declared empty list', () => {
    expect(
      endpointSecurityGroupsToSend({ ...common, desired: [], previous: undefined })
    ).toBeUndefined();
  });

  it('sends a declared list', () => {
    expect(
      endpointSecurityGroupsToSend({ ...common, desired: ['sg-default'], previous: undefined })
    ).toEqual(['sg-default']);
  });

  it('sends nothing when the list equals the record (negative control)', () => {
    expect(
      endpointSecurityGroupsToSend({ ...common, desired: ['sg-a'], previous: ['sg-a'] })
    ).toBeUndefined();
  });
});
