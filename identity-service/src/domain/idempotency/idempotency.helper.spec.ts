import { hashRequest, IDEMPOTENCY_KEY_HEADER } from './idempotency.helper';

describe('idempotency.helper', () => {
  it('should export idempotency-key header constant', () => {
    expect(IDEMPOTENCY_KEY_HEADER).toBe('idempotency-key');
  });

  it('should generate same hash regardless of JSON object key ordering', () => {
    const obj1 = { b: 2, a: 1, nested: { y: 'bar', x: 'foo' } };
    const obj2 = { a: 1, b: 2, nested: { x: 'foo', y: 'bar' } };

    expect(hashRequest(obj1)).toBe(hashRequest(obj2));
  });

  it('should generate different hash for different payloads', () => {
    const obj1 = { device_id: 'd-1' };
    const obj2 = { device_id: 'd-2' };

    expect(hashRequest(obj1)).not.toBe(hashRequest(obj2));
  });

  it('should handle null and undefined safely', () => {
    expect(typeof hashRequest(null)).toBe('string');
    expect(typeof hashRequest(undefined)).toBe('string');
    expect(hashRequest(null)).toBe(hashRequest(undefined));
  });
});
