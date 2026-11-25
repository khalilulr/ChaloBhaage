import http from 'k6/http';
import { check, sleep } from 'k6';

// Placeholder k6 load script – full scenarios in Step 9.
export const options = {
  vus: 50,
  duration: '60s',
};

export default function () {
  const res = http.get('http://localhost:3002/health/live');
  check(res, { 'status is 200': (r) => r.status === 200 });
  sleep(1);
}
