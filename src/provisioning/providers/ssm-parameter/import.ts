import { GetParameterCommand, ParameterNotFound } from '@aws-sdk/client-ssm';
import { definedAttributes } from '../../attribute-map.js';
import { mentionsDynamicReference } from '../../../deployment/secret-redaction/recorded-secrecy.js';
import {
  displayIdent,
  isPasteableIdent,
  SECRET_REF_MAX_CODE_POINTS,
} from '../../../utils/display-safe.js';
import { commandHole } from '../../../utils/pasteable-command.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { remedyLogicalId, resolveExplicitPhysicalId } from '../../import-helpers.js';
import { renderDisableCommand } from '../../replacement-protection-advice.js';
import type { ResourceImportInput, ResourceImportResult } from '../../../types/resource.js';
import type { SSMParameterProvider } from '../ssm-parameter-provider.js';

/**
 * Refuse, don't normalize, ARNs and selectors: GetParameter accepts them, writes don't, and an ARN
 * cannot tell 'foo' from '/foo'.
 */
export function refuseUnwritableParameterId(
  this: SSMParameterProvider,
  input: ResourceImportInput,
  explicit: string
): void {
  if (!explicit.includes(':')) return;

  const isArn = explicit.startsWith('arn:');
  const shape = isArn ? 'an ARN' : 'a version / label selector';
  // --resource splits on the first '=', and shell quoting cannot protect an id containing '=', so
  // use isPasteableIdent.
  const resourceArg = `${remedyLogicalId(input.logicalId)}=` + commandHole('parameterName');
  const remedy =
    input.knownPhysicalId === explicit
      ? `pass the parameter NAME instead: --resource ${resourceArg}`
      : `set Properties.Name to the parameter NAME rather than ${shape}`;
  const whyNotDerived = isArn
    ? ' cdkd deliberately does NOT derive the name from the ARN: the leading "/" is not ' +
      'recoverable (arn:...:parameter/foo is the ARN of BOTH the simple name "foo" and the ' +
      'hierarchical name "/foo"), and a parameter shared from another account has no name ' +
      'form at all — so a derived name could silently address a DIFFERENT parameter.'
    : '';

  // User-controlled text: show or put it in a pasteable command only when plain, else describe it.
  const explicitPlain =
    !/\s/.test(explicit) &&
    displayIdent(explicit, { maxCodePoints: SECRET_REF_MAX_CODE_POINTS }) === explicit;
  const readCommand = explicitPlain
    ? renderDisableCommand({
        before: 'aws ssm get-parameter --name',
        identifier: explicit,
        after: '--query Parameter.Name --output text',
      })
    : '';
  const subject = isPasteableIdent(input.logicalId)
    ? `SSM parameter ${input.logicalId}`
    : 'an SSM parameter whose logical id is not a plain identifier';
  const shown = explicitPlain ? explicit : 'not shown: it is not a plain identifier';
  const howToRead = readCommand
    ? ` Read the name AWS holds with: ${readCommand}`
    : ' Read the name AWS holds via the console: the value cdkd was given cannot be reproduced ' +
      'safely on a command line (sanitizing would change it, so a command would read a ' +
      'different parameter, or it holds a character or prefix a pasted shell line, or the ' +
      'AWS CLI itself, would act on).';
  throw new ProvisioningError(
    `Cannot adopt ${subject} from ${shape} (${shown}): cdkd records ` +
      `a parameter's NAME as its physical id, because SSM's write APIs accept only the name ` +
      `(PutParameter and DeleteParameter both reject an ARN, and a name cannot contain ':'), ` +
      `so the next cdkd deploy and cdkd destroy would fail with a ValidationException. ` +
      `${remedy}.${whyNotDerived}${howToRead}`,
    input.resourceType,
    input.logicalId
  );
}

export async function importImpl(
  this: SSMParameterProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  const explicit = resolveExplicitPhysicalId(input, 'Name');
  if (explicit) {
    this.refuseUnwritableParameterId(input, explicit);
    try {
      const resp = await this.ssmClient.send(new GetParameterCommand({ Name: explicit }));
      const arn = resp.Parameter?.ARN;
      // Record Value only for a plain literal: GetParameter returns the plaintext behind dynamic
      // references and NoEcho Refs.
      const declared = input.properties?.['Value'];
      const literalValue = typeof declared === 'string' && !mentionsDynamicReference(declared);
      return {
        physicalId: explicit,
        attributes: definedAttributes({
          Type: resp.Parameter?.Type,
          ...(literalValue && { Value: resp.Parameter?.Value }),
          Arn: arn,
        }),
      };
    } catch (err) {
      if (err instanceof ParameterNotFound) return null;
      throw err;
    }
  }

  return null;
}
