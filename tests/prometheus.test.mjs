import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createPrometheus } from '../prometheus.mjs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { freePort, startServer, stopServer } from '../support/server-fixture.mjs';

async function fixture(t, token) {
  const dir = await mkdtemp(join(tmpdir(), 'northstar-prometheus-'));
  const port = await freePort();
  const child = await startServer(dir, port, { METRICS_TOKEN: token, API_TOKEN: 'app-secret' });
  t.after(async () => {
    await stopServer(child);
    await rm(dir, { recursive: true, force: true });
  });
  return (path, options) => fetch(`http://127.0.0.1:${port}${path}`, options);
}

test('Prometheus endpoint is disabled by default', async (t) => {
  const request = await fixture(t, '');
  assert.equal((await request('/metrics')).status, 404);
});

test('Prometheus requires its own token and excludes scrapes and private paths', async (t) => {
  const request = await fixture(t, 'scrape-secret');
  const headers = { authorization: 'Bearer scrape-secret' };
  assert.equal((await request('/metrics')).status, 401);
  assert.equal((await request('/metrics', { headers: { authorization: 'Bearer app-secret' } })).status, 401);
  assert.equal((await request('/metrics', { headers, method: 'POST' })).status, 405);
  assert.equal((await request('/metrics', { headers, method: 'HEAD' })).status, 200);
  assert.equal((await request('/')).status, 200);
  assert.equal((await request('/private-path')).status, 404);
  assert.equal((await request('/api/notes/private-id?q=hidden')).status, 401);
  for (let i = 0; i < 2; i++) {
    const response = await request('/metrics', { headers });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/plain; version=0\.0\.4/);
    const body = await response.text();
    assert.doesNotMatch(body, /private|secret|hidden/);
    assert.match(body, /^northstar_process_resident_memory_bytes [1-9]\d*$/m);
    assert.match(body, /^northstar_http_requests_in_flight 0$/m);
    assert.match(body, /^northstar_http_requests_total\{route="api",method="GET",status="401"\} 1$/m);
    assert.match(body, /^northstar_http_request_duration_seconds_bucket\{route="web",le="\+Inf"\} 2$/m);
    assert.match(body, /^northstar_http_request_duration_seconds_count\{route="web"\} 2$/m);
  }
});

test('disconnects release in-flight requests without recording successful responses', () => {
  const metrics = createPrometheus('test');
  const req = { method: 'GET', headers: { authorization: 'Bearer test' } };
  const snapshot = () => metrics.scrape(req, { setHeader() {}, writeHead() {}, end: (body) => body });
  const stream = new EventEmitter();
  metrics.observe(req, stream, '/api/events');
  assert.match(snapshot(), /^northstar_http_requests_in_flight 1$/m);
  stream.emit('close');
  const body = snapshot();
  assert.match(body, /^northstar_http_requests_in_flight 0$/m);
  assert.match(body, /^northstar_http_requests_aborted_total 1$/m);
  assert.doesNotMatch(body, /route="events"/);
});
