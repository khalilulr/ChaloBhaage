import * as crypto from 'node:crypto';
import * as http from 'node:http';
import * as zlib from 'node:zlib';

const port = Number(process.env.MOCK_ACTIVITY_PORT || process.env.PORT || 3002);
const expectedToken = process.env.INTERNAL_API_TOKEN || 'change-me-in-production';

function tokenMatches(provided) {
  if (typeof provided !== 'string' || !provided) return false;
  const a = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const b = crypto.createHash('sha256').update(expectedToken, 'utf8').digest();
  return crypto.timingSafeEqual(a, b) && provided.length === expectedToken.length;
}

function buildSteadyTrack(pointCount = 120, speedMs = 3.2) {
  const pts = [];
  let lat = 12.9716;
  const lng = 77.5946;
  const metersPerDegLat = 111_132;
  for (let i = 0; i < pointCount; i++) {
    const t = i * 5;
    lat += (speedMs * 5) / metersPerDegLat;
    pts.push({
      t,
      lat: Number(lat.toFixed(6)),
      lng,
      alt: 920 + Math.sin(i / 10) * 1.5,
      acc: 5,
    });
  }
  return pts;
}

const server = http.createServer((req, res) => {
  const url = req.url || '/';

  if (req.method === 'GET' && url === '/health/live') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: { status: 'ok' }, error: null }));
    return;
  }

  if (url.startsWith('/internal/')) {
    if (!tokenMatches(req.headers['x-internal-token'])) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          data: null,
          error: { code: 'UNAUTHORIZED', message: 'Invalid internal token', details: null, trace_id: '' },
        }),
      );
      return;
    }

    const trackMatch = url.match(/^\/internal\/activities\/([^/]+)\/track$/);
    if (req.method === 'GET' && trackMatch) {
      const id = trackMatch[1];
      if (id.includes('fail_500')) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'simulated internal failure' }));
        return;
      }
      if (id.includes('404')) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: null, error: { code: 'NOT_FOUND', message: 'Not found', details: null, trace_id: '' } }));
        return;
      }

      const speedMs = id.includes('cheat') ? 16 : 3.2;
      const track = buildSteadyTrack(120, speedMs);
      const gz = zlib.gzipSync(Buffer.from(JSON.stringify(track), 'utf-8'));
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Encoding': 'gzip',
      });
      res.end(gz);
      return;
    }

    const metaMatch = url.match(/^\/internal\/activities\/([^/]+)$/);
    if (req.method === 'GET' && metaMatch) {
      const id = metaMatch[1];
      if (id.includes('404')) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: null, error: { code: 'NOT_FOUND', message: 'Not found', details: null, trace_id: '' } }));
        return;
      }
      const isTreadmill = id.includes('treadmill');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          data: {
            id,
            owner_id: 'u_mock_owner',
            owner_type: 'user',
            type: isTreadmill ? 'treadmill' : 'run',
            status: 'pending',
            started_at: new Date(Date.now() - 1200_000).toISOString(),
            ended_at: new Date(Date.now() - 600_000).toISOString(),
            duration_s: 600,
            computed_distance_m: 1920,
            reported_distance_m: 1920,
            point_count: isTreadmill ? 0 : 120,
            dropped_points: 0,
            elevation_gain_m: isTreadmill ? null : 12,
            avg_pace_s_per_km: 312,
            payload_hash: 'mockhash',
            splits: [{ km: 1, seconds: 312 }],
            device: { model: 'Pixel 8', app_version: '1.0.0' },
            track_ref: isTreadmill ? null : `tracks/mock/${id}.json.gz`,
            room_id: null,
            source: isTreadmill ? 'phone_sensor' : 'gps',
          },
          error: null,
        }),
      );
      return;
    }
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ data: null, error: { code: 'NOT_FOUND', message: 'Route not found', details: null, trace_id: '' } }));
});

server.listen(port, '0.0.0.0', () => {
  console.log(`mock-activity-service listening on port ${port}`);
});
