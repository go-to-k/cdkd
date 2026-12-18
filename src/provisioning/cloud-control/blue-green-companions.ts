import { GetResourceCommand } from '@aws-sdk/client-cloudcontrol';
import { DescribeDBInstancesCommand } from '@aws-sdk/client-rds';
import { pasteableAwsCommand } from '../replacement-protection-advice.js';
import type {
  CompanionSink,
  DeleteCompanionDeps,
  DeleteCompanionRow,
} from './delete-companions.js';

/**
 * go-to-k/cdkd#8558: what deleting an `AWS::RDS::Deployment` (a blue/green
 * deployment) leaves. Measured on Cloud Control, the route cdkd deletes it
 * through, and on a CloudFormation stack delete (a MySQL instance, us-east-1):
 *
 * - before a switchover, the handler sends `DeleteBlueGreenDeployment` with
 *   `DeleteTarget`, and the green copy goes with it: nothing is left;
 * - after a switchover, RDS refuses `DeleteTarget`
 *   (`InvalidBlueGreenDeploymentStateFault`), the handler resends without it,
 *   and the old blue instance, which the switchover renamed (`<name>-old1`),
 *   stays and keeps billing. The deployment's `SwitchoverDetails` name it as the
 *   source member.
 *
 * The old instance holds the data from before the switchover, so it is named
 * to check before deleting, and its command keeps a final snapshot.
 */

const SWITCHED_OVER = 'SWITCHOVER_COMPLETED';

interface Member {
  kind: 'db' | 'cluster';
  id: string;
  region: string;
}

/** `arn:<partition>:rds:<region>:<account>:(db|cluster):<id>` */
function memberOf(arn: unknown): Member | undefined {
  if (typeof arn !== 'string') return undefined;
  const parts = arn.split(':');
  if (parts.length !== 7 || parts[2] !== 'rds' || !parts[3]) return undefined;
  const kind = parts[5];
  const id = parts[6];
  if ((kind !== 'db' && kind !== 'cluster') || !id) return undefined;
  return { kind, id, region: parts[3] };
}

/**
 * The old blue members a switched-over deployment's model names, instances
 * first. Backstop: a member that is the deployment's `Target` or any pair's
 * `TargetMember` (now production) is never named. `Source` is NOT excluded:
 * after a switchover the model's `Source` is the renamed old instance itself
 * (measured), the very survivor.
 */
export function oldBlueMembers(model: Record<string, unknown> | undefined): Member[] {
  if (model?.['Status'] !== SWITCHED_OVER) return [];
  const details = model['SwitchoverDetails'];
  if (!Array.isArray(details)) return [];
  const production = new Set<unknown>([
    model['Target'],
    ...details.map((d) => (d as { TargetMember?: unknown } | null)?.TargetMember),
  ]);
  const members = details
    .map((d) => (d as { SourceMember?: unknown } | null)?.SourceMember)
    .filter((arn) => !production.has(arn))
    .map(memberOf)
    // Fail closed: only the switchover's own rename (`<name>-old1`) is named,
    // so a stale model naming production as a source names nothing.
    .filter((m): m is Member => m !== undefined && /-old\d+$/.test(m.id));
  // Instances first: a cluster refuses its delete while it has instances.
  return members.sort((a, b) => Number(a.kind === 'cluster') - Number(b.kind === 'cluster'));
}

async function blueGreenCompanions(
  physicalId: string,
  _properties: Record<string, unknown> | undefined,
  deps: DeleteCompanionDeps,
  sink: CompanionSink
): Promise<void> {
  let response: { ResourceDescription?: { Properties?: unknown } };
  try {
    response = (await deps.clients.cloudControl.send(
      new GetResourceCommand({ TypeName: 'AWS::RDS::Deployment', Identifier: physicalId }),
      deps.signal !== undefined ? { abortSignal: deps.signal } : undefined
    )) as typeof response;
  } catch (error) {
    if ((error as { name?: unknown } | null)?.name === 'ResourceNotFoundException') return;
    throw error;
  }
  const raw = response.ResourceDescription?.Properties;
  const model = typeof raw === 'string' ? (JSON.parse(raw) as Record<string, unknown>) : undefined;
  const members = oldBlueMembers(model);
  if (members.length === 0) return;
  const cmd = pasteableAwsCommand(deps.mask);
  sink.billing = 'the old instances keep billing until they are deleted';
  // An instance of a cluster takes no final snapshot of its own (RDS refuses
  // one on a cluster member): the cluster's keeps the data.
  const clustered = members.some((m) => m.kind === 'cluster');
  if (clustered) {
    sink.order = "Delete a cluster's instances before the cluster.";
  }
  for (const m of members) {
    const final = `${m.id}-final`;
    // A read replica takes no final snapshot either (RDS refuses one): read
    // whether the member is one; unread, the advice says to drop the flag.
    const replica = m.kind === 'db' && !clustered ? await isReadReplica(m.id, deps) : undefined;
    const plain = clustered || replica === true;
    sink.survivors.push(
      m.kind === 'db'
        ? {
            what:
              `RDS DB instance ${m.id} in ${m.region}, the old blue instance the switchover ` +
              `renamed, which holds the data from before it: check it before deleting it` +
              (replica === undefined && !clustered
                ? ` (if it is a read replica, drop --final-db-snapshot-identifier: RDS refuses it for one)`
                : ''),
            commands: [
              plain
                ? cmd`aws rds delete-db-instance --db-instance-identifier ${m.id} --region ${m.region}`
                : cmd`aws rds delete-db-instance --db-instance-identifier ${m.id} --final-db-snapshot-identifier ${final} --region ${m.region}`,
            ],
          }
        : {
            what:
              `RDS DB cluster ${m.id} in ${m.region}, the old blue cluster the switchover ` +
              `renamed, which holds the data from before it: check it before deleting it`,
            commands: [
              cmd`aws rds delete-db-cluster --db-cluster-identifier ${m.id} --final-db-snapshot-identifier ${final} --region ${m.region}`,
            ],
          }
    );
  }
}

/** Whether the instance is a read replica; `undefined` when the read failed. */
async function isReadReplica(id: string, deps: DeleteCompanionDeps): Promise<boolean | undefined> {
  try {
    const response = (await deps.clients
      .rds()
      .send(
        new DescribeDBInstancesCommand({ DBInstanceIdentifier: id }),
        deps.signal !== undefined ? { abortSignal: deps.signal } : undefined
      )) as { DBInstances?: Array<{ ReadReplicaSourceDBInstanceIdentifier?: string }> };
    const source = response.DBInstances?.[0]?.ReadReplicaSourceDBInstanceIdentifier;
    return typeof source === 'string' && source !== '';
  } catch {
    return undefined;
  }
}

const hint = pasteableAwsCommand();

/** The #8558 row, spread into `DELETE_COMPANION_ROWS`. */
export const BLUE_GREEN_ROWS: Readonly<Record<string, DeleteCompanionRow>> = {
  'AWS::RDS::Deployment': {
    service: 'RDS',
    read: blueGreenCompanions,
    findBy: (region) =>
      `the old blue instances a switchover renamed with an -old suffix ` +
      `(${hint`aws rds describe-db-instances --region ${region}`.render()})`,
    evidence:
      '#8558: before a switchover the Cloud Control delete sent DeleteBlueGreenDeployment ' +
      'DeleteTarget=true and the green instance went; after one, Cloud Control and ' +
      'CloudFormation deletes both left the renamed <name>-old1 instance',
    namesSameServiceCopy: true,
    survivorsMayBeTheUsers: true,
  },
};
