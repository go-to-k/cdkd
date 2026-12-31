/**
 * One scripted rollback-journal history, run against the real S3StateBackend over an in-memory
 * bucket, the failed-op writers and an older cdkd's links included. Run by main's writer it
 * produced `fixtures/rollback-journal-v1-main.json`; the current writer must PUT the same bytes at
 * every step while no re-create link with an identity exists (#9741).
 */
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  NoSuchKey,
  PutObjectCommand,
  type S3Client,
} from '@aws-sdk/client-s3';
import { S3StateBackend } from '../../../src/state/s3-state-backend.js';

export interface ScenarioStep {
  step: string;
  /** Every S3 call of the step, as `<command> <key>`. */
  calls: string[];
  /** The journal body after the step; null once it is gone. */
  journal: string | null;
}

const TOPIC = 'AWS::SNS::Topic';
const rec = (physicalId: string, v: string) => ({
  physicalId,
  resourceType: TOPIC,
  properties: { DisplayName: v },
  attributes: {},
  dependencies: [],
});
const update = (logicalId: string, from: string, to: string) => ({
  logicalId,
  changeType: 'UPDATE',
  resourceType: TOPIC,
  physicalId: to,
  provisionedBy: 'sdk',
  properties: { DisplayName: 'v2' },
  previousState: rec(from, 'v1'),
  wasReplaced: from !== to,
  oldDeletedBeforeCreate: false,
  oldResourceRetained: false,
});
const segment = (timestamp: number, reason: string, operations: unknown[], extra = {}) => ({
  runId: `run-${timestamp}`,
  timestamp,
  reason,
  initialDeploy: false,
  operations,
  ...extra,
});

export function memoryBucket(): { client: S3Client; objects: Map<string, string>; calls: string[] } {
  const objects = new Map<string, string>();
  const calls: string[] = [];
  const send = async (command: { input: { Key?: string; Body?: string; Prefix?: string } }) => {
    const key = command.input.Key ?? command.input.Prefix ?? '';
    calls.push(`${command.constructor.name} ${key}`);
    if (command instanceof PutObjectCommand) {
      objects.set(key, String(command.input.Body));
      return {};
    }
    if (command instanceof GetObjectCommand || command instanceof HeadObjectCommand) {
      const body = objects.get(key);
      if (body === undefined) throw new NoSuchKey({ message: 'absent', $metadata: {} });
      return { Body: { transformToString: async () => body }, ETag: '"e"' };
    }
    if (command instanceof DeleteObjectCommand) {
      objects.delete(key);
      return {};
    }
    if (command instanceof ListObjectsV2Command) {
      return {
        Contents: [...objects.keys()].filter((k) => k.startsWith(key)).map((Key) => ({ Key })),
      };
    }
    return {};
  };
  const client = {
    send,
    destroy: () => undefined,
    config: {
      region: async () => 'us-east-1',
      credentials: async () => ({ accessKeyId: 'test', secretAccessKey: 'test' }),
    },
  } as unknown as S3Client;
  return { client, objects, calls };
}

export async function runJournalScenario(): Promise<ScenarioStep[]> {
  const { client, objects, calls } = memoryBucket();
  const backend = new S3StateBackend(client, { bucket: 'state-bucket', prefix: 'cdkd' });
  const steps: ScenarioStep[] = [];
  const stacks = ['S', 'Parent~Child'];
  const record = async (step: string, run: () => Promise<unknown>, stack = 'S') => {
    calls.length = 0;
    await run();
    const key = backend.getRollbackJournalKey(stack, 'us-east-1');
    steps.push({ step: `${stack}: ${step}`, calls: [...calls], journal: objects.get(key) ?? null });
  };
  // A deploy that fails with --no-rollback, twice; the second also leaves a failed op.
  await record('append no-rollback-failure', () =>
    backend.appendRollbackJournalSegment('S', 'us-east-1', segment(1, 'no-rollback-failure', [update('T', 'topic-a', 'topic-b')]) as never)
  );
  await record('append with failed op', () =>
    backend.appendRollbackJournalSegment(
      'S',
      'us-east-1',
      segment(2, 'no-rollback-failure', [update('U', 'topic-u', 'topic-u')], {
        failedOperations: [{ logicalId: 'W', changeType: 'UPDATE', resourceType: TOPIC, physicalId: 'topic-w', previousState: rec('topic-w', 'v1') }],
      }) as never
    )
  );
  // An interrupted rollback: evidence of a re-create, then the failed op settled.
  await record('evidence heldCopies of a newer copy', () =>
    backend.addRollbackJournalEvidence('S', 'us-east-1', { heldCopies: { U: ['topic-u2'] } }, { timestamp: 2, runId: 'run-2' })
  );
  await record('evidence heldCopies', () =>
    backend.addRollbackJournalEvidence('S', 'us-east-1', { leftCopies: {} }, { timestamp: 2, runId: 'run-2' })
  );
  await record('set failed ops empty', () => backend.setRollbackJournalFailedOperations('S', 'us-east-1', []));
  await record('mark superseded', () => backend.markRollbackJournalSuperseded('S', 'us-east-1', ['U']));
  await record('mark imported', () =>
    backend.markRollbackJournalImported('S', 'us-east-1', [{ logicalId: 'T', physicalId: 'topic-b', resourceType: TOPIC }])
  );
  await record('pop newest', () =>
    backend.popRollbackJournalSegment('S', 'us-east-1', { U: { 'topic-u2': 'topic-u' } })
  );
  await record('append after the pop (a later failed deploy)', () =>
    backend.appendRollbackJournalSegment('S', 'us-east-1', segment(3, 'interrupted', [update('X', 'topic-x', 'topic-y')]) as never)
  );
  // A nested child the parent's run left pending.
  await record(
    'append nested-pending-parent',
    () =>
      backend.appendRollbackJournalSegment(
        'Parent~Child',
        'us-east-1',
        segment(4, 'nested-pending-parent', [update('NestedTopic', 'topic-n', 'topic-n2')]) as never
      ),
    'Parent~Child'
  );
  await record(
    'drop nested segment',
    () => backend.dropRollbackJournalSegments('Parent~Child', 'us-east-1', () => true),
    'Parent~Child'
  );
  await record('pop', () => backend.popRollbackJournalSegment('S', 'us-east-1'));
  await record('pop last', () => backend.popRollbackJournalSegment('S', 'us-east-1'));
  // The failed-op writers and a segment carrying an older cdkd's links.
  const failed = (logicalId: string) => ({
    logicalId,
    changeType: 'UPDATE',
    resourceType: TOPIC,
    physicalId: `topic-${logicalId.toLowerCase()}`,
    previousState: rec(`topic-${logicalId.toLowerCase()}`, 'v1'),
  });
  await record(
    'append with legacy recreatedCopies',
    () =>
      backend.appendRollbackJournalSegment(
        'W',
        'us-east-1',
        segment(5, 'no-rollback-failure', [update('L', 'topic-l', 'topic-l2')], {
          recreatedCopies: { L: { 'topic-l0': 'topic-l' } },
          failedOperations: [failed('F'), failed('G'), failed('H')],
        }) as never
      ),
    'W'
  );
  await record(
    'rewrite ops',
    () =>
      backend.rewriteRollbackJournalOperations('W', 'us-east-1', (op) => ({
        ...op,
        properties: { DisplayName: 'v4' },
      })),
    'W'
  );
  await record(
    'rewrite failed ops',
    () =>
      backend.rewriteRollbackJournalFailedOperations('W', 'us-east-1', (op) =>
        op.logicalId === 'H' ? null : { ...op, properties: { DisplayName: 'v3' } }
      ),
    'W'
  );
  await record(
    'drop failed ops',
    () => backend.dropRollbackJournalFailedOperations('W', 'us-east-1', (op) => op.logicalId === 'G'),
    'W'
  );
  await record(
    'reduce to failed ops',
    () => backend.reduceRollbackJournalToFailedOperations('W', 'us-east-1', () => true),
    'W'
  );
  void stacks;
  return steps;
}
