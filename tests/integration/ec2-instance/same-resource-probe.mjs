#!/usr/bin/env node
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const [region, liveId, otherLiveId, terminatedId, neverId] = process.argv.slice(2);
if (!region || !liveId || !otherLiveId || !terminatedId || !neverId) {
  console.error(
    'usage: node same-resource-probe.mjs <region> <live-id> <other-live-id> <terminated-id> <never-existed-id>'
  );
  process.exit(2);
}

const dist = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'dist');
// The global client bag must be created with the stack's region before the provider's constructor
// reads it.
const { getAwsClients } = await import(pathToFileURL(join(dist, 'index.js')).href);
getAwsClients({ region });
const chunks = readdirSync(dist).filter((f) => /^provider-classes-[^.]+\.js$/.test(f));
if (chunks.length !== 1) {
  console.error(`[probe] FAIL: expected one dist/provider-classes-*.js chunk, found ${chunks.length}`);
  process.exit(1);
}
const { EC2Provider } = await import(pathToFileURL(join(dist, chunks[0])).href);
if (typeof EC2Provider !== 'function') {
  console.error(`[probe] FAIL: ${chunks[0]} does not export EC2Provider`);
  process.exit(1);
}
const provider = new EC2Provider();
if (typeof provider.isSameResource !== 'function') {
  console.error('[probe] FAIL: EC2Provider has no isSameResource');
  process.exit(1);
}

const TYPE = 'AWS::EC2::Instance';
const CTX = { expectedRegion: region };
let passed = 0;
let failed = 0;

async function expectVerdict(label, journaled, recorded, expected, ctx = CTX) {
  let got;
  try {
    got = await provider.isSameResource(journaled, { physicalId: recorded }, TYPE, ctx);
  } catch (err) {
    got = `threw ${err?.name ?? typeof err}: ${err?.message ?? String(err)}`;
  }
  if (got === expected) {
    passed += 1;
    console.log(`[probe] PASS ${passed}: ${label} -> ${got}`);
  } else {
    failed += 1;
    console.error(`[probe] FAIL: ${label} -> ${got} (expected ${expected})`);
  }
}

await expectVerdict('own id vs its record', liveId, liveId, 'same');
await expectVerdict('other live instance vs the record', otherLiveId, liveId, 'different');
await expectVerdict('terminated journaled instance vs a live record', terminatedId, liveId, 'different');
await expectVerdict('live journaled instance vs a terminated record', liveId, terminatedId, 'unknown');
// The never-existed id must be 8-hex: a synthetic 17-hex one answers Malformed, which the provider
// throws on.
await expectVerdict('never-existed journaled id vs a live record', neverId, liveId, 'different');
await expectVerdict('live journaled instance vs a never-existed record', liveId, neverId, 'unknown');
await expectVerdict('another region', otherLiveId, liveId, 'unknown', {
  expectedRegion: region === 'us-west-2' ? 'us-east-1' : 'us-west-2',
});

try {
  await provider.delete('ProbeOrphan', terminatedId, TYPE, {}, {
    expectedRegion: region,
    failedCreateOrphan: true,
  });
  passed += 1;
  console.log(`[probe] PASS ${passed}: delete of the terminated journaled instance completed`);
} catch (err) {
  failed += 1;
  console.error(
    `[probe] FAIL: delete of the terminated journaled instance threw ${err?.name}: ${err?.message}`
  );
}

const infoLines = [];
const logger = provider.logger;
const originalInfo = logger?.info;
if (typeof originalInfo === 'function') {
  logger.info = (...args) => {
    infoLines.push(args.map(String).join(' '));
    return originalInfo.apply(logger, args);
  };
}
try {
  await provider.delete('ProbeOrphan', neverId, TYPE, {}, {
    expectedRegion: region,
    failedCreateOrphan: true,
  });
  if (typeof originalInfo === 'function') logger.info = originalInfo;
  const named = infoLines.filter((l) => l.includes(neverId) && l.includes('already gone'));
  if (named.length === 1) {
    passed += 1;
    console.log(`[probe] PASS ${passed}: delete of a never-existed journaled instance completed and was named once at info`);
  } else {
    failed += 1;
    console.error(
      `[probe] FAIL: delete of a never-existed journaled instance printed ${named.length} 'already gone' info line(s) naming it (expected 1): ${JSON.stringify(infoLines)}`
    );
  }
} catch (err) {
  if (typeof originalInfo === 'function') logger.info = originalInfo;
  failed += 1;
  console.error(
    `[probe] FAIL: delete of a never-existed journaled instance threw ${err?.name}: ${err?.message}`
  );
}

if (failed > 0) {
  console.error(`[probe] ${failed} case(s) FAILED, ${passed} passed`);
  process.exit(1);
}
console.log(`[probe] ALL ${passed} PASSED`);
