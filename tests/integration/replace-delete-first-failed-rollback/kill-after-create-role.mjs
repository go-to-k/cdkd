// Preloaded into `cdkd rollback` (NODE_OPTIONS --import): SIGKILLs the process the moment AWS has
// answered CreateRole for CDKD_INTEG_KILL_ROLE, before cdkd can save anything about it.
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';

const role = process.env.CDKD_INTEG_KILL_ROLE;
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
    const body = new URLSearchParams(sent.join(''));
    if (
      role &&
      res.statusCode === 200 &&
      body.get('Action') === 'CreateRole' &&
      body.get('RoleName') === role
    ) {
      process.kill(process.pid, 'SIGKILL');
    }
  });
  return req;
};
syncBuiltinESMExports();
