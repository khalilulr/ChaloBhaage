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
  // Create a fresh session per iteration so parallel VUs rotate independent token families cleanly.
  const guest = http.post(
    `${BASE_URL}/v1/guests`,
    JSON.stringify({ device_id: `k6-rt-${__VU}-${__ITER}-${Date.now()}` }),
    { headers: { 'Content-Type': 'application/json' } },
  );
  const rt = guest.json('data.refresh_token');
  const res = http.post(`${BASE_URL}/v1/auth/refresh`, JSON.stringify({ refresh_token: rt }), {
    headers: { 'Content-Type': 'application/json' },
  });
  check(res, {
    'refresh status 200': (r) => r.status === 200,
    'rotated token present': (r) => Boolean(r.json('data.refresh_token')),
  });
}
