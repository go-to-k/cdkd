/**
 * go-to-k/cdkd#8832: `cdkd diff` warns (exit 0) with the deploy's plan
 * refusals of a create-only credential read: the same-stack read, the
 * create-only-property (identity) read, and the cross-stack read of a value
 * another stack holds only as `***`. The allowed reader UPDATE warns nothing.
 */
import { describe, it, expect } from 'vite-plus/test';
import { deployRefusalWarnings } from '../../../src/cli/commands/diff-recursive/refusals.js';
import { maskedPropertyFingerprint } from '../../../src/deployment/masked-property-fingerprints.js';
import type { RedactedAttributeRead } from '../../../src/deployment/intrinsic-resolver/context/refusals.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState } from '../../../src/types/state.js';

const OBJ = { 'Fn::GetAtt': ['Key', 'SecretAccessKey'] };
const KEY: ResourceState = {
  physicalId: 'AKIAEXAMPLE',
  resourceType: 'AWS::IAM::AccessKey',
  properties: { UserName: 'u' },
  attributes: { SecretAccessKey: '***', Id: 'AKIAEXAMPLE' },
} as ResourceState;

function warnings(
  props: Record<string, unknown>,
  opts: {
    changeType?: ResourceChange['changeType'];
    record?: ResourceState;
    knownConditions?: Record<string, boolean>;
    resolveForRedactedReads?: (node: unknown, reads: RedactedAttributeRead[]) => Promise<unknown>;
  } = {}
): Promise<string[]> {
  const template: CloudFormationTemplate = {
    Resources: {
      Key: { Type: 'AWS::IAM::AccessKey', Properties: { UserName: 'u' } },
      Secret: { Type: 'AWS::SecretsManager::Secret', Properties: props },
    },
  };
  const changeType = opts.changeType ?? 'UPDATE';
  return deployRefusalWarnings(
    new Map<string, ResourceChange>([
      [
        'Secret',
        {
          logicalId: 'Secret',
          changeType,
          resourceType: 'AWS::SecretsManager::Secret',
          desiredProperties: props,
          propertyChanges: [
            { path: 'Description', oldValue: 'd1', newValue: 'd2', requiresReplacement: false },
          ],
        } as ResourceChange,
      ],
    ]),
    { Key: KEY, ...(opts.record && changeType !== 'CREATE' ? { Secret: opts.record } : {}) },
    {
      template,
      ccRouteUnavailableReason: undefined,
      conditionSettled: () => true,
      stackRegion: 'us-east-1',
      knownConditions: opts.knownConditions,
      resolveForRedactedReads: opts.resolveForRedactedReads,
    }
  );
}

const FP = maskedPropertyFingerprint(OBJ);
const SECRET_RECORD: ResourceState = {
  physicalId: 'arn:secret',
  resourceType: 'AWS::SecretsManager::Secret',
  properties: { Name: 'k', SecretString: '***', Description: 'd1' },
  maskedPropertyFingerprints: { SecretString: FP },
  maskedPropertyInputFingerprints: { SecretString: `inputs-sha256:${'a'.repeat(64)}+${FP}` },
} as ResourceState;

describe('cdkd diff: create-only credential warnings (go-to-k/cdkd#8832)', () => {
  it('warns of a new reader', async () => {
    const out = await warnings({ Name: 'k', SecretString: OBJ }, { changeType: 'CREATE' });
    expect(out.join('\n')).toContain('Key.SecretAccessKey');
  });

  it('warns nothing for the allowed Description-only UPDATE on the SDK route', async () => {
    const out = await warnings(
      { Name: 'k', SecretString: OBJ, Description: 'd2' },
      { record: SECRET_RECORD }
    );
    expect(out).toEqual([]);
  });

  it('warns the allowed shape on a Cloud Control record', async () => {
    const out = await warnings(
      { Name: 'k', SecretString: OBJ, Description: 'd2' },
      { record: { ...SECRET_RECORD, provisionedBy: 'cc-api' } }
    );
    expect(out.join('\n')).toContain('stays unchanged');
  });

  it('follows a settled Fn::If', async () => {
    const props = { Name: 'k', Description: { 'Fn::If': ['C', OBJ, 'none'] } };
    expect(await warnings(props, { changeType: 'CREATE', knownConditions: { C: false } })).toEqual(
      []
    );
    expect(
      (await warnings(props, { changeType: 'CREATE', knownConditions: { C: true } })).length
    ).toBe(1);
  });

  it('warns of a Name built from the key (identity)', async () => {
    const out = await warnings({ Name: { 'Fn::Sub': 'n-${Key.SecretAccessKey}' } }, {
      changeType: 'CREATE',
    });
    expect(out.join('\n')).toContain('Secret.Name reads Key.SecretAccessKey');
  });

  it('warns of a cross-stack read the producer holds only masked', async () => {
    const out = await warnings(
      { Name: 'k', SecretString: { 'Fn::ImportValue': 'key-secret' } },
      {
        changeType: 'CREATE',
        resolveForRedactedReads: (_node, reads) => {
          reads.push({
            kind: 'cross-stack',
            display: "Fn::ImportValue 'key-secret'",
          } as RedactedAttributeRead);
          return Promise.resolve('***');
        },
      }
    );
    const text = out.join('\n');
    expect(text).toContain('unless the same run creates the value again');
    expect(text).toContain("Secret reads Fn::ImportValue 'key-secret'");
    expect(text).toContain('--all');
  });
});
