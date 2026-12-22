#!/usr/bin/env node
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const [region, phase, idsFile] = process.argv.slice(2);
if (!region || (phase !== 'live' && phase !== 'gone') || !idsFile) {
  console.error('usage: node network-same-resource-probe.mjs <region> <live|gone> <ids.json>');
  process.exit(2);
}
const ids = JSON.parse(readFileSync(idsFile, 'utf8'));
const KEYS = ['vpc', 'subnet', 'sg'];
for (const group of ['stack', 'throwaway', 'never']) {
  for (const key of KEYS) {
    if (typeof ids[group]?.[key] !== 'string' || ids[group][key] === '') {
      console.error(`[probe] FAIL: ids.${group}.${key} is missing`);
      process.exit(2);
    }
  }
}
for (const key of ['otherVpc', 'otherSg']) {
  if (typeof ids[key] !== 'string' || ids[key] === '') {
    console.error(`[probe] FAIL: ids.${key} is missing`);
    process.exit(2);
  }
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

const TYPE = { vpc: 'AWS::EC2::VPC', subnet: 'AWS::EC2::Subnet', sg: 'AWS::EC2::SecurityGroup' };
const CTX = { expectedRegion: region };
const OTHER_REGION = region === 'us-west-2' ? 'us-east-1' : 'us-west-2';
let passed = 0;
let failed = 0;
let executed = 0;

function record(ok, label, detail) {
  executed += 1;
  if (ok) {
    passed += 1;
    console.log(`[probe] PASS ${passed}: ${label}${detail ? ` -> ${detail}` : ''}`);
  } else {
    failed += 1;
    console.error(`[probe] FAIL: ${label} -> ${detail}`);
  }
}

async function expectVerdict(label, key, journaled, recorded, expected, ctx = CTX) {
  let got;
  try {
    got = await provider.isSameResource(journaled, { physicalId: recorded }, TYPE[key], ctx);
  } catch (err) {
    got = `threw ${err?.name ?? typeof err}: ${err?.message ?? String(err)}`;
  }
  record(got === expected, `${TYPE[key]}: ${label}`, got === expected ? got : `${got} (expected ${expected})`);
}

// goneLines: how many "already gone" info lines must name the id.
async function expectDelete(label, key, physicalId, goneLines) {
  const infoLines = [];
  const logger = provider.logger;
  const originalInfo = logger?.info;
  if (typeof originalInfo !== 'function') {
    record(false, `${TYPE[key]}: ${label}`, 'the provider has no logger.info to observe');
    return;
  }
  logger.info = (...args) => {
    infoLines.push(args.map(String).join(' '));
    return originalInfo.apply(logger, args);
  };
  try {
    await provider.delete('ProbeOrphan', physicalId, TYPE[key], {}, {
      expectedRegion: region,
      failedCreateOrphan: true,
    });
    const named = infoLines.filter((l) => l.includes(physicalId) && l.includes('already gone'));
    record(
      named.length === goneLines,
      `${TYPE[key]}: ${label}`,
      named.length === goneLines
        ? `completed, ${goneLines} 'already gone' line(s)`
        : `completed with ${named.length} 'already gone' line(s) naming it (expected ${goneLines}): ${JSON.stringify(infoLines)}`
    );
  } catch (err) {
    record(false, `${TYPE[key]}: ${label}`, `threw ${err?.name}: ${err?.message}`);
  } finally {
    logger.info = originalInfo;
  }
}

let declared;
if (phase === 'live') {
  for (const key of KEYS) {
    const own = ids.stack[key];
    const thr = ids.throwaway[key];
    const never = ids.never[key];
    await expectVerdict('own id vs its record', key, own, own, 'same');
    await expectVerdict('live throwaway vs the record', key, thr, own, 'different');
    await expectVerdict('stack resource vs a live throwaway record', key, own, thr, 'different');
    await expectVerdict('never-existed journaled id vs the record', key, never, own, 'different');
    await expectVerdict('stack resource vs a never-existed record', key, own, never, 'unknown');
    await expectVerdict('another region', key, thr, own, 'unknown', {
      expectedRegion: OTHER_REGION,
    });
  }
  await expectVerdict('the default VPC vs the record', 'vpc', ids.otherVpc, ids.stack.vpc, 'different');
  await expectVerdict('the other stack group vs the record', 'sg', ids.otherSg, ids.stack.sg, 'different');
  for (const key of ['sg', 'subnet', 'vpc']) {
    await expectDelete('delete of the live throwaway', key, ids.throwaway[key], 0);
  }
  declared = 6 * KEYS.length + 2 + KEYS.length;
} else {
  for (const key of KEYS) {
    const own = ids.stack[key];
    const thr = ids.throwaway[key];
    await expectVerdict('deleted throwaway vs the record', key, thr, own, 'different');
    await expectVerdict('stack resource vs a deleted throwaway record', key, own, thr, 'unknown');
    await expectDelete('delete of the already-deleted throwaway', key, thr, 1);
  }
  declared = 3 * KEYS.length;
}

if (executed !== declared) {
  console.error(`[probe] FAIL: ${executed} case(s) ran, ${declared} declared`);
  process.exit(1);
}
if (failed > 0) {
  console.error(`[probe] ${failed} case(s) FAILED, ${passed} passed`);
  process.exit(1);
}
console.log(`[probe] ALL ${passed} PASSED`);
