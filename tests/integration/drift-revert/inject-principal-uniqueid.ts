#!/usr/bin/env node
/** AWS may render a role principal as ARN or unique id (AROA…). Writes state.json with no lock. */
import {
  S3Client,
  GetObjectCommand,
  PutObjectCommand,
} from '@aws-sdk/client-s3';
import { IAMClient, GetRoleCommand } from '@aws-sdk/client-iam';

const REGION = process.env['AWS_REGION'] ?? 'us-east-1';
const STACK = process.env['STACK'] ?? 'CdkdDriftRevertExample';
const BUCKET = process.env['STATE_BUCKET'];
const MODE = process.argv[2];

const BOGUS_UNIQUE_ID = 'AROAZZZZZZZZZZZZZZZZZ';

if (MODE !== 'real' && MODE !== 'bogus') {
  throw new Error(`usage: node inject-principal-uniqueid.ts <real|bogus> (got ${MODE ?? 'nothing'})`);
}
if (!BUCKET) {
  throw new Error('STATE_BUCKET must be set');
}

// The state bucket may be in another region than the stack.
const s3 = new S3Client({ region: REGION, followRegionRedirects: true });
const iam = new IAMClient({ region: REGION });
const key = `cdkd/${STACK}/${REGION}/state.json`;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function principalSlots(
  value: unknown,
  out: Array<{ get: () => string; set: (next: string) => void }>
): void {
  if (Array.isArray(value)) {
    for (const element of value) principalSlots(element, out);
    return;
  }
  if (!isRecord(value)) return;
  for (const [k, member] of Object.entries(value)) {
    if (k === 'Principal' && isRecord(member)) {
      const aws = member['AWS'];
      if (typeof aws === 'string') {
        out.push({ get: () => aws, set: (next) => (member['AWS'] = next) });
      } else if (Array.isArray(aws)) {
        aws.forEach((entry, i) => {
          if (typeof entry === 'string')
            out.push({ get: () => entry, set: (next) => (aws[i] = next) });
        });
      }
    }
    principalSlots(member, out);
  }
}

const body = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));
const state = JSON.parse(await body.Body!.transformToString()) as {
  resources: Record<string, Record<string, unknown>>;
};

let rewritten = 0;
for (const [logicalId, resource] of Object.entries(state.resources ?? {})) {
  if (resource['resourceType'] !== 'AWS::S3::BucketPolicy') continue;
  // Search both bags: `--revert` rewrites `properties` from AWS, so the template side may already
  // hold `AROA…`.
  const slots: Array<{ get: () => string; set: (next: string) => void }> = [];
  principalSlots(resource['properties'], slots);
  principalSlots(resource['observedProperties'], slots);
  const roleArn = slots.map((s) => s.get()).find((v) => /^arn:[a-z0-9-]+:iam::\d{12}:role\//.test(v));
  if (!roleArn) continue;

  let replacement = BOGUS_UNIQUE_ID;
  if (MODE === 'real') {
    const roleName = roleArn.split('/').pop()!;
    const role = await iam.send(new GetRoleCommand({ RoleName: roleName }));
    if (!role.Role?.RoleId) throw new Error(`GetRole(${roleName}) returned no RoleId`);
    replacement = role.Role.RoleId;
  }

  const observedSlots: Array<{ get: () => string; set: (next: string) => void }> = [];
  principalSlots(resource['observedProperties'], observedSlots);
  for (const slot of observedSlots) {
    const current = slot.get();
    if (current !== roleArn && !/^AROA[A-Z0-9]+$/.test(current)) continue;
    slot.set(replacement);
    rewritten += 1;
  }
  console.log(`[inject-principal] ${logicalId}: ${roleArn} -> ${replacement} (${MODE})`);
}

if (rewritten === 0) {
  throw new Error(
    'no AWS::S3::BucketPolicy role principal found in the observed baseline — ' +
      'the #1515 assertions below would pass vacuously, so this is a hard failure'
  );
}

await s3.send(
  new PutObjectCommand({
    Bucket: BUCKET,
    Key: key,
    Body: JSON.stringify(state),
    ContentType: 'application/json',
  })
);
console.log(`[inject-principal] state baseline updated (${rewritten} principal(s), mode=${MODE})`);
