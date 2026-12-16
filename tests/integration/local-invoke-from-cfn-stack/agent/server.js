// Minimal AgentCore Runtime container, copied from local-invoke-agentcore-from-state.
// The #8382 arm only needs it to start and answer: it checks which role a bare
// --assume-role resolved under --from-cfn-stack; the #8431 arm reads TABLE_ARN.
const http = require('node:http');

const server = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/ping') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'Healthy' }));
    return;
  }
  if (req.method === 'POST' && req.url === '/invocations') {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      let event;
      try {
        event = JSON.parse(body || '{}');
      } catch {
        event = {};
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          echoed: event,
          env: {
            BUCKET_NAME: process.env.BUCKET_NAME ?? 'unset',
            BUCKET_ARN: process.env.BUCKET_ARN ?? 'unset',
            STATIC_VALUE: process.env.STATIC_VALUE ?? 'unset',
            TABLE_ARN: process.env.TABLE_ARN ?? 'unset',
          },
        })
      );
    });
    return;
  }
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'not found' }));
});

server.listen(8080, '0.0.0.0', () => {
  console.error('agent listening on 0.0.0.0:8080');
});
