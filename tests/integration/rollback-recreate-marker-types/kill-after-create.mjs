// Preloaded into `cdkd rollback` (NODE_OPTIONS --import): SIGKILLs the process the moment AWS has
// answered the create call CDKD_INTEG_KILL_ACTION for CDKD_INTEG_KILL_NAME, before cdkd can save
// anything about it.
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';

const action = process.env.CDKD_INTEG_KILL_ACTION;
const name = process.env.CDKD_INTEG_KILL_NAME;
const send = https.request;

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
    const body = sent.join('');
    const target = String(req.getHeader('x-amz-target') ?? '');
    const called = target.split('.').pop() || new URLSearchParams(body).get('Action');
    if (action && name && res.statusCode === 200 && called === action && body.includes(name)) {
      process.kill(process.pid, 'SIGKILL');
    }
  });
  return req;
};
syncBuiltinESMExports();
