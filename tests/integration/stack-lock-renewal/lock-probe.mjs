#!/usr/bin/env node
import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { LockManager } from '../../../dist/index.js';

const [bucket, region, stackName] = process.argv.slice(2);
if (!bucket || !region || !stackName) {
  console.error('usage: node lock-probe.mjs <bucket> <region> <stackName>');
  process.exit(2);
}

const PREFIX = 'cdkd';
const KEY = `${PREFIX}/${stackName}/${region}/lock.json`;
const s3 = new S3Client({ region });
const config = { bucket, prefix: PREFIX };

let passed = 0;
const pass = (msg) => {
  passed += 1;
  console.log(`[probe] PASS ${passed}: ${msg}`);
};
const fail = (msg) => {
  console.error(`[probe] FAIL: ${msg}`);
  process.exit(1);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function readLock() {
  try {
    const res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: KEY }));
    return JSON.parse(await res.Body.transformToString());
  } catch (err) {
    if (err?.name === 'NoSuchKey' || err?.$metadata?.httpStatusCode === 404) return null;
    throw err;
  }
}

async function wipeLock() {
  await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: KEY })).catch(() => undefined);
}

async function main() {
  await wipeLock();

  {
    const lm = new LockManager(s3, config, { ttlMinutes: 0.2 });
    if ((await lm.acquireLock(stackName, region, 'probe-owner', 'renewal-probe')) !== true) {
      fail('could not acquire a lock on a clean key');
    }
    const first = await readLock();
    if (!first) fail('lock.json absent right after a successful acquire');
    pass(`acquired; initial expiresAt=${new Date(first.expiresAt).toISOString()}`);

    await sleep(20_000);

    const later = await readLock();
    if (!later) fail('lock.json vanished while the operation was still running');
    if (!(later.expiresAt > first.expiresAt)) {
      fail(`expiresAt did not move (${first.expiresAt} -> ${later.expiresAt}); renewal never ran`);
    }
    if (!(later.expiresAt > Date.now())) {
      fail('lock had already lapsed 20s into a 12s-TTL operation: renewal is not keeping up');
    }
    if (later.owner !== 'probe-owner' || later.operation !== 'renewal-probe') {
      fail(`renewal rewrote the identity fields: ${JSON.stringify(later)}`);
    }
    pass(
      `still held 20s into a 12s TTL; expiresAt advanced to ` +
        `${new Date(later.expiresAt).toISOString()} with owner/operation intact`
    );

    await lm.releaseLock(stackName, region);
    if ((await readLock()) !== null) fail('conditional release left the lock in place');
    pass('conditional release removed the lock this process owned');
  }

  // Renewal stays disabled so the heartbeat cannot mask what is under test: the conditional
  // DELETE.
  {
    const lm = new LockManager(s3, config, { ttlMinutes: 30, disableRenewal: true });
    if ((await lm.acquireLock(stackName, region, 'probe-owner-a', 'cascade-probe')) !== true) {
      fail('could not acquire for the cascade arm');
    }
    const foreign = JSON.stringify(
      { owner: 'probe-owner-b', timestamp: Date.now(), expiresAt: Date.now() + 600_000, operation: 'takeover' },
      null,
      2
    );
    await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: KEY }));
    await s3.send(
      new PutObjectCommand({ Bucket: bucket, Key: KEY, Body: foreign, ContentType: 'application/json' })
    );

    await lm.releaseLock(stackName, region);

    const survivor = await readLock();
    if (!survivor) {
      fail("release deleted the SECOND process's lock -- this is the cascade issue #2168 describes");
    }
    if (survivor.owner !== 'probe-owner-b') {
      fail(`unexpected lock body after release: ${JSON.stringify(survivor)}`);
    }
    pass("release left the replacement owner's lock untouched");

    await lm.forceReleaseLock(stackName, region);
    if ((await readLock()) !== null) fail('force-unlock failed to remove a foreign lock');
    pass('force-unlock removed a foreign lock (still unconditional, by contract)');
  }

  {
    const stale = new LockManager(s3, config, { ttlMinutes: 0.05, disableRenewal: true });
    if ((await stale.acquireLock(stackName, region, 'probe-owner-stale', 'expiry-probe')) !== true) {
      fail('could not seed a short-TTL lock');
    }
    await sleep(6000);

    const taker = new LockManager(s3, config, { ttlMinutes: 30, disableRenewal: true });
    if ((await taker.acquireLock(stackName, region, 'probe-owner-taker', 'takeover')) !== true) {
      fail('could not take over an expired lock');
    }
    const held = await readLock();
    if (held?.owner !== 'probe-owner-taker') {
      fail(`takeover did not install the new owner: ${JSON.stringify(held)}`);
    }
    pass('took over an expired lock (conditional delete accepted by S3, fresh acquire succeeded)');

    await taker.releaseLock(stackName, region);
    if ((await readLock()) !== null) fail('takeover lock was not released');
    pass('takeover lock released');
  }

  {
    const lm = new LockManager(s3, config, { ttlMinutes: 30, disableRenewal: true });
    if ((await lm.acquireLock(stackName, region, 'probe-owner-vanish', 'vanish-probe')) !== true) {
      fail('could not acquire for the vanishing-lock arm');
    }
    await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: KEY }));

    let observed = 'no error';
    try {
      await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: KEY, IfMatch: '"deadbeef"' }));
    } catch (err) {
      observed = `${err?.name ?? 'unknown'} / ${err?.$metadata?.httpStatusCode ?? '?'}`;
    }

    await lm.releaseLock(stackName, region);
    if ((await readLock()) !== null) fail('release re-created a lock that had been removed');

    const next = new LockManager(s3, config, { ttlMinutes: 30, disableRenewal: true });
    if ((await next.acquireLock(stackName, region, 'probe-owner-next', 'after-vanish')) !== true) {
      fail('a stack whose lock was removed underneath its holder was not re-acquirable');
    }
    await next.releaseLock(stackName, region);
    if ((await readLock()) !== null) fail('post-vanish lock was not released');
    // `no error` also passes: a successful delete never reaches releaseLock's catch branch.
    if (!/404|NoSuchKey|NotFound|no error/i.test(observed)) {
      fail(
        `a conditional delete against an absent object answered "${observed}", not a not-found. ` +
          `isGoneError no longer covers this case, so releaseLock will misreport it as a foreign lock.`
      );
    }
    pass(`released cleanly after the lock vanished underneath (S3 answered: ${observed})`);
  }

  if (passed !== 8) fail(`expected 8 receipts, got ${passed}`);
  console.log(`[probe] all ${passed} lock probes passed`);
}

main().catch((err) => {
  console.error('[probe] FAIL: unexpected error');
  console.error(err);
  process.exit(1);
});
