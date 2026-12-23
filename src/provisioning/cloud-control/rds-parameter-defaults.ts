import {
  DescribeDBClusterParametersCommand,
  DescribeDBParametersCommand,
  type Parameter,
  RDSClient,
} from '@aws-sdk/client-rds';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { safeMsg } from '../../utils/display-safe.js';
import { isPlainObject } from '../cc-patch-model.js';
import { driftLookupsBarred } from '../drift-lookup-scope.js';

const NAME_KEYS: Readonly<Record<string, string>> = {
  'AWS::RDS::DBClusterParameterGroup': 'DBClusterParameterGroupName',
  'AWS::RDS::DBParameterGroup': 'DBParameterGroupName',
};

export function isRdsParameterGroup(resourceType: string): boolean {
  return Object.hasOwn(NAME_KEYS, resourceType);
}

/**
 * RDS keeps a parameter set to its engine default as a system one, which the read handler leaves
 * out. Looks up the live value of a baseline parameter only when the read lacks it.
 */
export async function withSystemParameterValues(
  io: { region: () => Promise<string | undefined>; warn: (message: string) => void },
  resourceType: string,
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const sent = baseline['Parameters'];
  const read = aws['Parameters'] ?? {};
  const name = aws[NAME_KEYS[resourceType]!];
  if (!isPlainObject(sent) || !isPlainObject(read) || typeof name !== 'string') return aws;
  const missing = new Set(
    Object.keys(sent).filter((key) => sent[key] != null && !Object.hasOwn(read, key))
  );
  if (missing.size === 0 || driftLookupsBarred()) return aws;
  const found: Record<string, unknown> = {};
  let rds: RDSClient | undefined;
  try {
    const region = await io.region();
    rds = new RDSClient({ ...ambientClientDefaults(), ...(region && { region }) });
    let Marker: string | undefined;
    do {
      const page = await describe(rds, resourceType, name, Marker);
      for (const { ParameterName, ParameterValue } of page.Parameters ?? []) {
        if (ParameterName === undefined || !missing.delete(ParameterName)) continue;
        if (ParameterValue !== undefined) found[ParameterName] = ParameterValue;
      }
      Marker = page.Marker;
    } while (Marker && missing.size > 0);
  } catch (error) {
    io.warn(
      safeMsg`Could not read the parameters of ${name} that its read handler leaves out (${describeAwsFailure(error).summary}), so cdkd drift reports the ones set to an engine default as drifted.`
    );
    return aws;
  } finally {
    rds?.destroy();
  }
  return Object.keys(found).length === 0 ? aws : { ...aws, Parameters: { ...read, ...found } };
}

function describe(
  rds: RDSClient,
  resourceType: string,
  name: string,
  Marker: string | undefined
): Promise<{ Parameters?: Parameter[] | undefined; Marker?: string | undefined }> {
  return resourceType === 'AWS::RDS::DBClusterParameterGroup'
    ? rds.send(
        new DescribeDBClusterParametersCommand({ DBClusterParameterGroupName: name, Marker })
      )
    : rds.send(new DescribeDBParametersCommand({ DBParameterGroupName: name, Marker }));
}
