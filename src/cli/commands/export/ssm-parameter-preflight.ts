import { displayIdent, safeMsg } from '../../../utils/display-safe.js';
import { getLogger } from '../../../utils/logger.js';
import { isSsmParameterType, rootParameterValues, type SsmParameterReader } from './parameters.js';
import { boundParameterText } from '../../../utils/parameter-types.js';
import {
  plainOrNotShown,
  quotedOrNotShown,
  quotedRegion,
  recordValueOrNotShown,
} from './render.js';

export interface MissingSsmParameter {
  parameterKey: string;
  ssmName: string;
}

const CDK_BOOTSTRAP_VERSION_PATH = /^\/cdk-bootstrap\/([A-Za-z0-9_-]+)\/version$/;
const DEFAULT_CDK_QUALIFIER = 'hnb659fds';

export async function findMissingSsmParameters(
  template: Record<string, unknown>,
  parameterFlags: string[] | undefined,
  read: SsmParameterReader
): Promise<MissingSsmParameter[]> {
  const declared = template['Parameters'];
  if (!declared || typeof declared !== 'object' || Array.isArray(declared)) return [];
  const values = rootParameterValues(template, parameterFlags);
  const candidates: MissingSsmParameter[] = [];
  for (const [parameterKey, def] of Object.entries(declared as Record<string, unknown>)) {
    if (!def || typeof def !== 'object') continue;
    if (!isSsmParameterType((def as { Type?: unknown }).Type)) continue;
    const given = values[parameterKey];
    // CloudFormation looks the name up trimmed.
    const ssmName = typeof given === 'string' ? boundParameterText(given) : given;
    if (typeof ssmName !== 'string' || ssmName === '') continue;
    candidates.push({ parameterKey, ssmName });
  }
  const logger = getLogger();
  const missing = await Promise.all(
    candidates.map(async (candidate) => {
      try {
        await read(candidate.ssmName);
        return undefined;
      } catch (err) {
        const errName = err instanceof Error ? err.name : undefined;
        if (errName === 'ParameterNotFound') return candidate;
        // Log only the error name: its message can quote the parameter name back.
        const key = quotedOrNotShown(candidate.parameterKey);
        const reason = errName === undefined ? 'an unknown error' : displayIdent(errName);
        logger.debug(
          safeMsg`SSM parameter of template parameter ${key} could not be read (${reason}); CloudFormation decides when it creates the changeset.`
        );
        return undefined;
      }
    })
  );
  return missing.filter((m): m is MissingSsmParameter => m !== undefined);
}

export function missingSsmParametersMessage(
  missing: readonly MissingSsmParameter[],
  region: string
): string {
  const lines = missing.map(({ parameterKey, ssmName }) => {
    const head = `  ${quotedOrNotShown(parameterKey)}: SSM parameter ${recordValueOrNotShown(ssmName)}`;
    const qualifier = CDK_BOOTSTRAP_VERSION_PATH.exec(ssmName)?.[1];
    if (qualifier !== undefined) {
      const withQualifier =
        qualifier === DEFAULT_CDK_QUALIFIER
          ? ''
          : ` with --qualifier ${quotedOrNotShown(qualifier)}`;
      return (
        `${head} is created by 'cdk bootstrap', which the exported stack's next ` +
        `'cdk deploy' needs too. Run it${withQualifier} for this account and region.`
      );
    }
    const key = plainOrNotShown(parameterKey) === parameterKey ? parameterKey : '<Key>';
    return `${head}: create it, or pass --parameter ${key}=<an existing SSM parameter name>.`;
  });
  return (
    `Refusing to export: CloudFormation reads the SSM parameter each template parameter below ` +
    `names when it creates the IMPORT changeset, and ${missing.length === 1 ? 'it does' : 'they do'} ` +
    `not exist in ${quotedRegion(region)}. Nothing was changed; re-run after:\n` +
    lines.join('\n')
  );
}
