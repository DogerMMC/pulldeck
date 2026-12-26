import http from 'node:http';

const port = Number(process.env.PORT ?? 8080);
const startedAt = Date.now();

const server = http.createServer((request, response) => {
  const url = request.url ?? '/';
  if (url === '/health' || url === '/healthz') {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ status: 'ok', uptimeSeconds: Math.round((Date.now() - startedAt) / 1000) }));
    return;
  }
  if (url === '/env') {
    // Shows injected env keys (values masked) — handy for config-center demos.
    const env = Object.keys(process.env)
      .filter((key) => key.startsWith('APP_') || key.startsWith('DEMO_'))
      .map((key) => `${key}=${'*'.repeat(4)}`);
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ env }));
    return;
  }
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  response.end('<!doctype html><title>PullDeck demo app</title><h1>PullDeck demo app</h1><p>Running on port ' + port + '</p>');
});

server.listen(port, '0.0.0.0', () => {
  console.log(`demo app listening on :${port}`);
});

const shutdown = () => server.close(() => process.exit(0));
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
