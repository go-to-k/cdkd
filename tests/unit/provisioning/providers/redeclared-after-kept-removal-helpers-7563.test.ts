import { describe, it, expect } from 'vite-plus/test';
import { handlerToSend } from '../../../../src/provisioning/providers/lambda-function/handler-restore.js';
import { endpointSecurityGroupsToSend } from '../../../../src/provisioning/providers/rds-dbproxy/endpoint-security-groups.js';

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
