import http from 'k6/http';
import { check } from 'k6';

export const options = {
  vus: Number(__ENV.VUS || 20),
  duration: __ENV.DURATION || '15s',
  thresholds: {
    http_req_failed: ['rate<0.01'],
    http_req_duration: ['p(95)<100'],
  },
};

const BASE_URL = __ENV.BASE_URL || 'http://localhost:3001';

export function setup() {
  const signup = http.post(
    `${BASE_URL}/v1/auth/signup`,
    JSON.stringify({
      provider: 'email',
      email: `k6_me_${Date.now()}@example.com`,
      password: 'Password123!',
      display_name: 'K6 Me Bench',
    }),
    { headers: { 'Content-Type': 'application/json' } },
  );
  return { token: signup.json('data.access_token') };
}

export default function (data) {
  const res = http.get(`${BASE_URL}/v1/me`, {
    headers: { Authorization: `Bearer ${data.token}` },
  });
  check(res, { 'me status 200': (r) => r.status === 200 });
}
