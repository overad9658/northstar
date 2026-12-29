import { timingSafeEqual } from 'node:crypto';

const methods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const bounds = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, Infinity];

// Keep long-lived event streams separate from ordinary API latency. Never label by raw URL.
function group(path) {
  if (path === '/api/events') return 'events';
  return path.startsWith('/api/') ? 'api' : 'web';
}

export function createPrometheus(token) {
  const expected = Buffer.from(`Bearer ${token}`);
  const requests = new Map();
  const durations = new Map();
  let active = 0;
  let aborted = 0;

  function observe(req, res, path) {
    const start = performance.now();
    const route = group(path);
    const method = methods.has(req.method) ? req.method : 'OTHER';
    active++;
    // close fires after a normal finish as well as on a premature disconnect.
    res.once('close', () => {
      active--;
      if (!res.writableFinished) {
        aborted++;
        return;
      }
      const seconds = (performance.now() - start) / 1000;
      const labels = `route="${route}",method="${method}",status="${res.statusCode}"`;
      requests.set(labels, (requests.get(labels) || 0) + 1);
      if (!durations.has(route)) durations.set(route, { sum: 0, buckets: bounds.map(() => 0) });
      const histogram = durations.get(route);
      histogram.sum += seconds;
      bounds.forEach((bound, index) => {
        if (seconds <= bound) histogram.buckets[index]++;
      });
    });
  }

  function render() {
    const lines = [];
    function metric(name, type, help, value) {
      lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
      if (value !== undefined) lines.push(`${name} ${value}`);
    }
    const memory = process.memoryUsage();
    const cpu = process.cpuUsage();
    metric('northstar_process_uptime_seconds', 'gauge', 'Process uptime in seconds.', process.uptime());
    metric('northstar_process_cpu_seconds_total', 'counter', 'User and system CPU time in seconds.', (cpu.user + cpu.system) / 1e6);
    metric('northstar_process_resident_memory_bytes', 'gauge', 'Resident memory in bytes.', memory.rss);
    metric('northstar_nodejs_heap_used_bytes', 'gauge', 'Used JavaScript heap in bytes.', memory.heapUsed);
    metric('northstar_http_requests_in_flight', 'gauge', 'Currently open HTTP requests.', active);
    metric('northstar_http_requests_aborted_total', 'counter', 'HTTP requests closed before completion.', aborted);
    metric('northstar_http_requests_total', 'counter', 'Completed HTTP requests.');
    for (const [labels, count] of requests) lines.push(`northstar_http_requests_total{${labels}} ${count}`);
    const name = 'northstar_http_request_duration_seconds';
    metric(name, 'histogram', 'Time until HTTP response completion in seconds.');
    for (const [route, { sum, buckets }] of durations) {
      bounds.forEach((bound, index) => {
        lines.push(`${name}_bucket{route="${route}",le="${bound === Infinity ? '+Inf' : bound}"} ${buckets[index]}`);
      });
      lines.push(`${name}_sum{route="${route}"} ${sum}`, `${name}_count{route="${route}"} ${buckets.at(-1)}`);
    }
    return lines.join('\n') + '\n';
  }

  function scrape(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    const given = Buffer.from(req.headers.authorization || '');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      res.writeHead(401, { 'WWW-Authenticate': 'Bearer' });
    } else if (!['GET', 'HEAD'].includes(req.method)) {
      res.writeHead(405, { Allow: 'GET, HEAD' });
    } else {
      res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' });
      if (req.method === 'GET') return res.end(render());
    }
    res.end();
  }

  return { observe, scrape };
}
