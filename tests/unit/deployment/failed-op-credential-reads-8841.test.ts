/**
 * go-to-k/cdkd#8841: a failed replacement's journaled CREATE (an orphan recovered from the error,
 * or an abandoned Cloud Control request) records the credentials its template reads.
 */
import { describe, it, expect } from 'vite-plus/test';
import { replacementOrphanOpFor } from '../../../src/deployment/deploy-engine/execute/helpers.js';
import { pendingReplacementOpFor } from '../../../src/deployment/deploy-engine/execute/provision-node.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

const READ = { producer: 'Key', attribute: 'SecretAccessKey' };
const template = {
  Resources: {
    Key: { Type: 'AWS::IAM::AccessKey', Properties: { UserName: 'u' } },
    Reader: {
      Type: 'AWS::SSM::Parameter',
      Properties: { Value: { 'Fn::GetAtt': ['Key', 'SecretAccessKey'] } },
    },
    Plain: { Type: 'AWS::SSM::Parameter', Properties: { Value: 'x' } },
  },
} as unknown as CloudFormationTemplate;
const engine = {
  replacementRun: { oldDeletedBeforeCreate: new Set<string>() },
  attemptedResolvedProps: new Map<string, Record<string, unknown>>(),
};
const record = { physicalId: '/old', resourceType: 'AWS::SSM::Parameter', properties: {} } as ResourceState;

describe('a failed replacement journals its credential reads', () => {
  it.each(['Reader', 'Plain'])('the orphan recovered from the error: %s', (id) => {
    const op = replacementOrphanOpFor(engine as never, template, id, 'AWS::SSM::Parameter', record, '/new', false);
    expect(op.credentialReads).toEqual(id === 'Reader' ? [READ] : []);
  });

  it.each(['Reader', 'Plain'])('the abandoned Cloud Control request: %s', (id) => {
    const op = pendingReplacementOpFor(
      engine as never,
      template,
      id,
      'AWS::SSM::Parameter',
      record,
      'token',
      false,
      undefined
    );
    expect(op.credentialReads).toEqual(id === 'Reader' ? [READ] : []);
  });
});
