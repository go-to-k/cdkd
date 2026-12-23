import type { DiagnosisTarget } from '../../types/deployment-events.js';

export interface FailureToDiagnose {
  logicalId: string;
  resourceType: string;
  target: DiagnosisTarget;
  startedAt: number;
  failedAt: number;
  /** Raw provider message: read for log stream and function names only, never printed. */
  message?: string;
  /** The stack's own function names: the only ones the message may lead to. */
  stackFunctions?: readonly string[];
}

/** Refuses a mask, a `{{resolve:...}}` reference and an unresolved intrinsic. */
const PLAIN_ID = /^[A-Za-z0-9_:/.-]{1,512}$/;
/** Cloud Control's id for an ECS service is `<service ARN>|<cluster>`. */
const PLAIN_SERVICE_ID = /^[A-Za-z0-9_:/.|-]{1,1024}$/;
const LAMBDA_ARN =
  /^arn:[a-z0-9-]+:lambda:[a-z0-9-]+:\d{12}:function:[A-Za-z0-9_-]{1,64}(?::[A-Za-z0-9$_-]+)?$/;

/** `accepts` must refuse a value holding a known secret: the target is persisted and printed. */
export function diagnosisTargetOf(
  resourceType: string,
  properties: Readonly<Record<string, unknown>> | undefined,
  physicalId: string | undefined,
  accepts: (value: string) => boolean = () => true
): DiagnosisTarget | undefined {
  const plain = (value: unknown): string | undefined =>
    typeof value === 'string' && PLAIN_ID.test(value) && accepts(value) ? value : undefined;

  if (resourceType === 'AWS::ECS::Service') {
    const fromId = parseEcsServiceId(
      physicalId !== undefined && PLAIN_SERVICE_ID.test(physicalId) && accepts(physicalId)
        ? physicalId
        : undefined
    );
    // A declared cluster that cannot be used must not fall back to the default cluster.
    const declaredCluster = properties?.['Cluster'];
    const cluster = plain(declaredCluster) ?? fromId.cluster;
    if (declaredCluster !== undefined && cluster === undefined) return undefined;
    const service = fromId.service ?? plain(properties?.['ServiceName']);
    const taskDefinition = plain(properties?.['TaskDefinition']);
    if (service === undefined && taskDefinition === undefined) return undefined;
    return {
      kind: 'ecs-service',
      ...(cluster !== undefined && { cluster }),
      ...(service !== undefined && { service }),
      ...(taskDefinition !== undefined && { taskDefinition }),
    };
  }
  if (
    resourceType === 'AWS::CloudFormation::CustomResource' ||
    resourceType.startsWith('Custom::')
  ) {
    const token = properties?.['ServiceToken'];
    return typeof token === 'string' && LAMBDA_ARN.test(token) && accepts(token)
      ? { kind: 'custom-resource', functionArn: token }
      : undefined;
  }
  return undefined;
}

/** A target read back from an event file is untrusted: rebuild it through the same checks. */
export function readDiagnosisTarget(
  resourceType: string | undefined,
  stored: unknown
): DiagnosisTarget | undefined {
  if (resourceType === undefined || typeof stored !== 'object' || stored === null) return undefined;
  const raw = stored as Record<string, unknown>;
  return raw['kind'] === 'ecs-service'
    ? diagnosisTargetOf(
        resourceType,
        {
          ...(raw['cluster'] !== undefined && { Cluster: raw['cluster'] }),
          ServiceName: raw['service'],
          TaskDefinition: raw['taskDefinition'],
        },
        undefined
      )
    : diagnosisTargetOf(resourceType, { ServiceToken: raw['functionArn'] }, undefined);
}

export function parseEcsServiceId(id: string | undefined): { cluster?: string; service?: string } {
  if (id === undefined) return {};
  const arn = /^(arn:[^|]*:service\/[^/|]+(?:\/[^/|]+)?)/.exec(id)?.[1];
  const parts = arn === undefined ? id.split('/') : arn.split(':service/')[1]!.split('/');
  const service = parts.at(-1);
  if (parts.length > 2 || !service || /[:|]/.test(service)) return {};
  return parts.length === 2 ? { cluster: parts[0]!, service } : { service };
}

/** The name a provider put on its error: a failed create has no recorded physical id. */
export function failedPhysicalId(error: unknown, logicalId: string): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 10 && current instanceof Error; depth++) {
    const found = current as Error & { physicalId?: unknown; logicalId?: unknown };
    if (found.logicalId === logicalId && typeof found.physicalId === 'string') {
      return found.physicalId;
    }
    current = current.cause;
  }
  return undefined;
}

const noted = new WeakMap<Error, FailureToDiagnose>();

export function noteFailureToDiagnose<E extends Error>(
  error: E,
  failure: FailureToDiagnose | undefined
): E {
  if (failure !== undefined) noted.set(error, failure);
  return error;
}

export function failureToDiagnose(error: unknown): FailureToDiagnose | undefined {
  return error instanceof Error ? noted.get(error) : undefined;
}
