// Preloaded into cdkd (NODE_OPTIONS --import): AWS gets each first matching create and answers it,
// and cdkd sees a 500 in place of that answer.
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';

const creates = {
  CreateEnvironment: /^\/applications\/[^/]+\/environments$/,
  CreateDistribution: /^\/2020-05-31\/distribution$/,
};
const lost = new Set();
const send = https.request;

https.request = function request(options, ...rest) {
  const req = send.call(this, options, ...rest);
  const path = String(options?.path ?? '').split('?')[0];
  const name = Object.keys(creates).find((key) => creates[key].test(path));
  if (options?.method === 'POST' && name !== undefined) {
    req.prependListener('response', (res) => {
      if (lost.has(name)) return;
      lost.add(name);
      process.stderr.write(`[lose-answer] ${name} answered ${res.statusCode}, shown as 500\n`);
      res.statusCode = 500;
    });
  }
  return req;
};
syncBuiltinESMExports();
