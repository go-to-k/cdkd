// Must use the Node global WebSocket: like a browser it cannot set headers, which proves the
// bridge injects the session-id.

const url = process.argv[2];
if (!url) {
  console.error('usage: node ws-probe.mjs <ws-url>');
  process.exit(1);
}

const fail = (msg) => {
  console.error(`PROBE_FAIL: ${msg}`);
  process.exit(1);
};

const timer = setTimeout(() => fail('timed out after 15s'), 15000);

const ws = new WebSocket(url);
let stage = 0;

ws.addEventListener('open', () => {
  ws.send(JSON.stringify({ loop: true }));
});

ws.addEventListener('message', (ev) => {
  const text = typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf-8');
  if (stage === 0) {
    let reply;
    try {
      reply = JSON.parse(text);
    } catch {
      return fail(`first frame was not JSON: ${text}`);
    }
    if (reply.ws !== true) return fail(`first frame missing ws:true: ${text}`);
    if (!reply.sessionId) return fail(`bridge did not inject a session id: ${text}`);
    stage = 1;
    ws.send('hello-2');
    return;
  }
  if (stage === 1) {
    if (text !== 'loop-echo:hello-2') return fail(`expected loop-echo:hello-2, got: ${text}`);
    clearTimeout(timer);
    console.log('PROBE_OK');
    ws.close();
    process.exit(0);
  }
});

ws.addEventListener('error', (ev) => fail(`socket error: ${ev.message ?? ev.type ?? 'unknown'}`));
ws.addEventListener('close', () => {
  if (stage < 2) fail('socket closed before the probe completed');
});
