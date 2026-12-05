import http from 'k6/http';
import { check } from 'k6';

export const options = {
  vus: Number(__ENV.VUS || 10),
  duration: __ENV.DURATION || '15s',
  thresholds: {
    http_req_failed: ['rate<0.01'],
    http_req_duration: ['p(95)<1500'],
  },
};

const BASE_URL = __ENV.BASE_URL || 'http://localhost:3001';
const PASSWORD = 'Password123!';

export function setup() {
  const email = `k6_login_${Date.now()}@example.com`;
  const signup = http.post(
    `${BASE_URL}/v1/auth/signup`,
    JSON.stringify({
      provider: 'email',
      email,
      password: PASSWORD,
      display_name: 'K6 Login Bench',
    }),
    { headers: { 'Content-Type': 'application/json' } },
  );
  check(signup, { 'setup signup 201': (r) => r.status === 201 });
  return { email };
}

export default function (data) {
  const res = http.post(
    `${BASE_URL}/v1/auth/login`,
    JSON.stringify({ provider: 'email', email: data.email, password: PASSWORD }),
    { headers: { 'Content-Type': 'application/json' } },
  );
  check(res, {
    'login status 200': (r) => r.status === 200,
    'has access_token': (r) => Boolean(r.json('data.access_token')),
  });
}
