// Preloaded into cdkd (NODE_OPTIONS=--import): from the Nth PUT of a state.json on, sends it with a
// broken signature, so S3 itself refuses the write (403) and nothing else changes.
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';

const from = Number(process.env.CDKD_TEST_STATE_PUT_FAULT_FROM ?? '');
if (Number.isInteger(from) && from > 0) {
  const request = https.request;
  let puts = 0;
  https.request = function (options, ...rest) {
    const path = String(options?.path ?? '').split('?')[0];
    if (options?.method === 'PUT' && path.endsWith('/state.json') && ++puts >= from) {
      process.stderr.write(`[state-write-fault] refusing state.json PUT ${puts}\n`);
      const headers = { ...options.headers };
      for (const name of Object.keys(headers)) {
        if (name.toLowerCase() === 'authorization') headers[name] = `${headers[name].slice(0, -8)}00000000`;
      }
      return request.call(this, { ...options, headers }, ...rest);
    }
    return request.call(this, options, ...rest);
  };
  syncBuiltinESMExports();
}
