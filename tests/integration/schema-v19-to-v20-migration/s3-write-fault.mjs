// Preloaded into cdkd (NODE_OPTIONS=--import). CDKD_TEST_S3_FAULT picks a fault, triggered by the
// body cdkd sends, never by a count:
//   state-after-token     state.json PUTs after the first landed one carrying `incarnation` are refused
//   state-after-evidence  state.json PUTs after the first landed rollback-journal.json PUT carrying
//                         `provenCopies` are refused
//   pop-ack-lost          a rollback-journal.json PUT holding fewer than CDKD_TEST_S3_FAULT_SEGMENTS_BELOW
//                         segments lands, but cdkd is answered 403; later state.json PUTs are refused
// A refused PUT is sent with a broken signature, so S3 itself rejects it and nothing else changes.
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';

const mode = process.env.CDKD_TEST_S3_FAULT ?? '';
const below = Number(process.env.CDKD_TEST_S3_FAULT_SEGMENTS_BELOW ?? '');
const say = (line) => process.stderr.write(`[s3-write-fault] ${line}\n`);

function segmentCount(body) {
  try {
    const parsed = JSON.parse(body.slice(body.indexOf('{'), body.lastIndexOf('}') + 1));
    return Array.isArray(parsed?.segments) ? parsed.segments.length : undefined;
  } catch {
    return undefined;
  }
}

if (mode !== '') {
  if (!['state-after-token', 'state-after-evidence', 'pop-ack-lost'].includes(mode)) {
    say(`unknown CDKD_TEST_S3_FAULT '${mode}'`);
    process.exit(97);
  }
  if (mode === 'pop-ack-lost' && !(Number.isInteger(below) && below > 0)) {
    say('pop-ack-lost needs CDKD_TEST_S3_FAULT_SEGMENTS_BELOW');
    process.exit(97);
  }
  let tripped = false;
  const request = https.request;
  https.request = function (options, ...rest) {
    const path = String(options?.path ?? '').split('?')[0];
    const isState = path.endsWith('/state.json');
    const isJournal = path.endsWith('/rollback-journal.json');
    if (options?.method !== 'PUT' || !(isState || isJournal)) return request.call(this, options, ...rest);
    if (isState && tripped) {
      say(`refusing state.json PUT (${mode})`);
      const headers = { ...options.headers };
      for (const name of Object.keys(headers)) {
        if (name.toLowerCase() === 'authorization') headers[name] = `${headers[name].slice(0, -8)}00000000`;
      }
      return request.call(this, { ...options, headers }, ...rest);
    }
    let matched = false;
    const onBody = (body) => {
      if (mode === 'state-after-token') matched = isState && body.includes('"incarnation"');
      else if (mode === 'state-after-evidence') matched = isJournal && body.includes('"provenCopies"');
      else {
        const n = isJournal ? segmentCount(body) : undefined;
        matched = n !== undefined && n < below;
        if (matched) say(`rollback-journal.json PUT with ${n} segment(s) lands; answering 403`);
      }
    };
    const onResponse = (res) => {
      if (!matched || res.statusCode >= 300) return;
      tripped = true;
      if (mode === 'pop-ack-lost') res.statusCode = 403;
      else say(`the trigger PUT landed (${mode}); later state.json PUTs are refused`);
    };
    const cbAt = rest.findIndex((arg) => typeof arg === 'function');
    if (cbAt >= 0) {
      const cb = rest[cbAt];
      rest[cbAt] = function (res) {
        onResponse(res);
        return cb.call(this, res);
      };
    }
    const req = request.call(this, options, ...rest);
    if (cbAt < 0) req.prependListener('response', onResponse);
    const chunks = [];
    const write = req.write;
    const end = req.end;
    req.write = function (chunk, ...args) {
      if (chunk !== undefined && chunk !== null && typeof chunk !== 'function') chunks.push(Buffer.from(chunk));
      return write.call(this, chunk, ...args);
    };
    req.end = function (chunk, ...args) {
      if (chunk !== undefined && chunk !== null && typeof chunk !== 'function') chunks.push(Buffer.from(chunk));
      onBody(Buffer.concat(chunks).toString('utf8'));
      return end.call(this, chunk, ...args);
    };
    return req;
  };
  syncBuiltinESMExports();
}
