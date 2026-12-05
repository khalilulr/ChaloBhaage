import http from 'k6/http';
import { check } from 'k6';

export const options = {
  vus: Number(__ENV.VUS || 10),
  duration: __ENV.DURATION || '15s',
  thresholds: {
    http_req_failed: ['rate<0.01'],
    http_req_duration: ['p(95)<250'],
  },
};

const BASE_URL = __ENV.BASE_URL || 'http://localhost:3001';

export default function () {
  const deviceId = `k6-guest-${__VU}-${__ITER}-${Date.now()}`;
  const res = http.post(`${BASE_URL}/v1/guests`, JSON.stringify({ device_id: deviceId }), {
    headers: { 'Content-Type': 'application/json' },
  });
  check(res, {
    'status is 201 or 200': (r) => r.status === 201 || r.status === 200,
    'has access_token': (r) => Boolean(r.json('data.access_token')),
  });
}
