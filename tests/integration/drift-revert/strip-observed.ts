#!/usr/bin/env node
/** Writes state.json with no lock: the fixture must be the only writer. */
import { S3Client, GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';

const REGION = process.env['AWS_REGION'] ?? 'us-east-1';
const STACK = process.env['STACK'] ?? 'CdkdDriftRevertExample';
const BUCKET = process.env['STATE_BUCKET'];
const [argPrefix, argType, argProperty] = process.argv.slice(2);
if (argPrefix !== undefined && (argType === undefined || argProperty === undefined)) {
  throw new Error('usage: strip-observed.ts [<logical-id prefix> <resource type> <required property>]');
}
const TARGET_PREFIX = argPrefix ?? 'DriftBucket';
const TARGET_TYPE = argType ?? 'AWS::S3::Bucket';
const REQUIRED_PROPERTY = argProperty ?? 'Tags';

if (!BUCKET) {
  throw new Error('STATE_BUCKET must be set');
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

// The state bucket may be in another region than the stack.
const s3 = new S3Client({ region: REGION, followRegionRedirects: true });
const key = `cdkd/${STACK}/${REGION}/state.json`;

const got = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));
const body = await got.Body?.transformToString();
if (!body) {
  throw new Error(`state.json at s3://${BUCKET}/${key} is empty`);
}
const state: unknown = JSON.parse(body);
if (!isRecord(state) || !isRecord(state['resources'])) {
  throw new Error('state.json has no resources map');
}
const resources = state['resources'];

const matches = Object.keys(resources).filter(
  (id) => id.startsWith(TARGET_PREFIX) && isRecord(resources[id])
);
const target = matches.filter((id) => {
  const r = resources[id];
  return isRecord(r) && r['resourceType'] === TARGET_TYPE;
});
if (target.length !== 1) {
  throw new Error(
    `expected exactly one ${TARGET_TYPE} logical id starting with '${TARGET_PREFIX}', ` +
      `found ${target.length}: ${target.join(', ') || '(none)'} (candidates: ${matches.join(', ')})`
  );
}
const logicalId = target[0]!;
const record = resources[logicalId];
if (!isRecord(record)) {
  throw new Error(`resource ${logicalId} is not an object`);
}
if (record['observedProperties'] === undefined) {
  throw new Error(
    `resource ${logicalId} already has no observedProperties — the strip would be a no-op, ` +
      `so the assertion downstream would pass vacuously`
  );
}
if (!isRecord(record['properties']) || record['properties'][REQUIRED_PROPERTY] === undefined) {
  throw new Error(
    `resource ${logicalId} has no template-recorded ${REQUIRED_PROPERTY} — the downstream ` +
      `assertion needs it DECLARED in the baseline the revert falls back to`
  );
}

delete record['observedProperties'];

await s3.send(
  new PutObjectCommand({
    Bucket: BUCKET,
    Key: key,
    Body: JSON.stringify(state, null, 2),
    ContentType: 'application/json',
  })
);

console.log(`[strip-observed] removed observedProperties from ${logicalId}`);
