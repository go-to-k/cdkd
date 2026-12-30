// Preloaded into `cdkd rollback` (NODE_OPTIONS --import): SIGKILLs the process the moment S3 has
// taken a rollback-journal.json PUT holding fewer than CDKD_INTEG_KILL_SEGMENTS_BELOW segments (a
// pop landed), before cdkd can act on the older segment.
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';

const below = Number(process.env.CDKD_INTEG_KILL_SEGMENTS_BELOW ?? '');
const send = https.request;

function segmentCount(body) {
  try {
    const parsed = JSON.parse(body.slice(body.indexOf('{'), body.lastIndexOf('}') + 1));
    return Array.isArray(parsed?.segments) ? parsed.segments.length : undefined;
  } catch {
    return undefined;
  }
}

https.request = function request(...args) {
  const req = send.apply(this, args);
  const sent = [];
  for (const method of ['write', 'end']) {
    const original = req[method];
    req[method] = function record(chunk, ...rest) {
      if (typeof chunk === 'string' || chunk instanceof Uint8Array) {
        sent.push(Buffer.from(chunk).toString('utf8'));
      }
      return original.call(this, chunk, ...rest);
    };
  }
  req.prependListener('response', (res) => {
    const path = String(req.path ?? '').split('?')[0];
    if (req.method !== 'PUT' || !path.endsWith('/rollback-journal.json') || res.statusCode !== 200) return;
    const n = segmentCount(sent.join(''));
    if (Number.isInteger(below) && n !== undefined && n < below) {
      process.stderr.write(`[kill-after-pop] rollback-journal.json PUT with ${n} segment(s) landed; killing\n`);
      process.kill(process.pid, 'SIGKILL');
    }
  });
  return req;
};
syncBuiltinESMExports();
