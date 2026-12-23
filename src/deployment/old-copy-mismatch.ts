import { isMarkedNameTaken } from '../provisioning/name-taken.js';
import { RecordedIdentityMismatchError } from '../provisioning/recorded-identity.js';
import { wholeStackOrphanCommand } from '../provisioning/state-orphan-remedy.js';

/**
 * Types AWS offers no rename or restore-under-the-same-name for, so another resource under the
 * name proves the recorded one gone. A wrong entry leaves a live resource untracked: list a type
 * only after checking its API.
 */
const NAME_NEVER_MOVES_TYPES: ReadonlySet<string> = new Set([
  'AWS::Athena::WorkGroup',
  'AWS::CloudFront::KeyValueStore',
  'AWS::CustomerProfiles::Domain',
  'AWS::CustomerProfiles::ObjectType',
  'AWS::ECR::Repository',
  'AWS::IAM::InstanceProfile',
  'AWS::IAM::ManagedPolicy',
  'AWS::IAM::Role',
  'AWS::Lightsail::DiskSnapshot',
  'AWS::Location::GeofenceCollection',
  'AWS::Location::Tracker',
  'AWS::Pipes::Pipe',
  'AWS::RDS::ClusterSnapshot',
  'AWS::RDS::DBSnapshot',
  'AWS::Redshift::Snapshot',
  'AWS::S3Vectors::Index',
  'AWS::S3Vectors::VectorBucket',
  'AWS::Scheduler::Schedule',
  'AWS::StepFunctions::StateMachine',
]);

/** Why an old copy's entry may be dropped after a refused delete; undefined keeps the entry. */
export function oldCopyGoneCause(error: unknown, resourceType: string): string | undefined {
  if (!(error instanceof RecordedIdentityMismatchError)) return undefined;
  if (error.recordedMayLive || error.resourceType !== resourceType) return undefined;
  if (!NAME_NEVER_MOVES_TYPES.has(resourceType)) return undefined;
  return (
    `the ${resourceType} now holding that name is not the one cdkd created (its ` +
    `${error.attribute} differs from the recorded one), so cdkd sent no delete and left it alone`
  );
}

export function untrackedOldCopyNote(resourceType: string): string {
  return (
    `The replaced resource is gone, and cdkd no longer tracks it in state. Nothing needs to be ` +
    `done if that ${resourceType} belongs to somebody else.`
  );
}

/** For a copy with no entry in state: never advise deleting what holds the name. */
export function unrecordedOldCopyRemedy(error: unknown, otherwise: string): string {
  return isMarkedNameTaken(error)
    ? 'cdkd no longer tracks the old copy in state. Do not delete the resource holding that name unless it is yours; the old copy may still exist under another name'
    : otherwise;
}

/** No closing period. */
export function takenNameKeptRemedy(): string {
  return (
    'cdkd keeps the old copy in state, since it may still exist under another name: each `cdkd deploy` of this stack tries again and is refused ' +
    'while another resource holds that name, and `cdkd destroy` deletes the rest of the stack and ' +
    `keeps this entry. After that destroy, and only then, drop the entry with ${wholeStackOrphanCommand()}`
  );
}

export function takenNameDestroyRemedy(): string {
  return (
    'State preserved: it stays recorded, and a re-run of the destroy is refused again while ' +
    'another resource holds that name. Once the destroy has deleted everything else in this ' +
    `stack, and only then, drop the entry with ${wholeStackOrphanCommand()}.`
  );
}
