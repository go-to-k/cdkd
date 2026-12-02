import { describe, it, expect, vi } from 'vite-plus/test';

/**
 * go-to-k/cdkd#7575: after a kept `Path` removal (#7538) the record names no
 * `Path` while the principal still lives at the old one. Re-declaring that
 * path leaves the ARN where it is, so neither the diff's in-place promotion
 * nor the export guard may treat the principal's `Arn` as moving; another
 * path still does. Both read the path in the RECORDED `Arn`.
 *
 * DescribeType is refused (the registry-only fallback), so no AWS call is made.
 */
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudFormation: {
      send: () =>
        Promise.reject(
          Object.assign(new Error('not authorized to perform: cloudformation:DescribeType'), {
            name: 'AccessDeniedException',
            $metadata: { httpStatusCode: 403, requestId: 'test-request-id' },
          })
        ),
    },
  }),
}));

import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { findAffectedExports } from '../../../src/deployment/export-change-guard.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';

const EXPORT = 'Producer:ExportsOutputFnGetAttPrincipalArn';

describe.each([
  ['AWS::IAM::User', 'user', 'UserName'],
  ['AWS::IAM::Group', 'group', 'GroupName'],
])('%s re-declaring a kept Path (#7575)', (type, kind, nameKey) => {
  const arnAt = (path: string) => `arn:aws:iam::123456789012:${kind}${path}p`;

  const stateAt = (livePath: string): StackState =>
    ({
      version: STATE_SCHEMA_VERSION_CURRENT,
      stackName: 'Producer',
      region: 'us-east-1',
      resources: {
        Principal: {
          physicalId: 'p',
          resourceType: type,
          // The kept removal: the record names no Path.
          properties: { [nameKey]: 'p' },
          attributes: { Arn: arnAt(livePath) },
          dependencies: [],
        },
        Reader: {
          physicalId: '/reader',
          resourceType: 'AWS::SSM::Parameter',
          properties: { Name: '/reader', Type: 'String', Value: arnAt(livePath) },
          attributes: {},
          dependencies: ['Principal'],
        },
      },
      outputs: { ExportsOutputFnGetAttPrincipalArn: arnAt(livePath), [EXPORT]: arnAt(livePath) },
      exportNames: [EXPORT],
      lastModified: 0,
    }) as StackState;

  const templateWith = (path: string): CloudFormationTemplate => ({
    Resources: {
      Principal: { Type: type, Properties: { [nameKey]: 'p', Path: path } },
      Reader: {
        Type: 'AWS::SSM::Parameter',
        Properties: {
          Name: '/reader',
          Type: 'String',
          Value: { 'Fn::GetAtt': ['Principal', 'Arn'] },
        },
      },
    },
    Outputs: {
      ExportsOutputFnGetAttPrincipalArn: {
        Value: { 'Fn::GetAtt': ['Principal', 'Arn'] },
        Export: { Name: EXPORT },
      },
    },
  });

  const resolverFor =
    (state: StackState) =>
    async (value: unknown): Promise<unknown> => {
      if (value !== null && typeof value === 'object' && 'Fn::GetAtt' in value) {
        const [id, attr] = (value as { 'Fn::GetAtt': [string, string] })['Fn::GetAtt'];
        return state.resources[id]?.attributes?.[attr];
      }
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value)) out[k] = await resolverFor(state)(v);
        return out;
      }
      return value;
    };

  const plan = async (livePath: string, declared: string) => {
    const state = stateAt(livePath);
    const template = templateWith(declared);
    const changes = await new DiffCalculator().calculateDiff(state, template, resolverFor(state));
    const affected = await findAffectedExports({
      template,
      conditions: {},
      changes,
      currentState: state,
      resolve: resolverFor(state),
      replaces: () => false,
    });
    return { changes, affected };
  };

  it('the kept path, declared again: the reader stays and the export is unaffected', async () => {
    const { changes, affected } = await plan('/a/', '/a/');
    expect(changes.get('Principal')?.changeType).toBe('UPDATE');
    expect(changes.get('Reader')?.changeType).toBe('NO_CHANGE');
    expect(affected).toEqual([]);
  });

  it('another path: the reader is promoted and the export counts as changed', async () => {
    const { changes, affected } = await plan('/a/', '/b/');
    expect(changes.get('Principal')?.changeType).toBe('UPDATE');
    expect(changes.get('Reader')?.changeType).toBe('UPDATE');
    expect(affected).toEqual([{ exportName: EXPORT, reason: 'changed' }]);
  });
});
