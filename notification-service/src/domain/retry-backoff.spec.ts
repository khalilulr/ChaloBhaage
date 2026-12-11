import { computeExponentialBackoffMs, sanitizeDeliveryError } from './retry-backoff';

describe('Retry Backoff & Error Sanitization', () => {
  it('computes exponential backoff bounded by maxMs and respects Retry-After', () => {
    expect(computeExponentialBackoffMs(1, 1000, 60_000)).toBe(1000);
    expect(computeExponentialBackoffMs(2, 1000, 60_000)).toBe(2000);
    expect(computeExponentialBackoffMs(3, 1000, 60_000)).toBe(4000);
    expect(computeExponentialBackoffMs(4, 1000, 60_000)).toBe(8000);
    expect(computeExponentialBackoffMs(10, 1000, 60_000)).toBe(60_000);
    expect(computeExponentialBackoffMs(0)).toBe(1000);

    expect(computeExponentialBackoffMs(1, 1000, 60_000, 15_000)).toBe(15_000);
    expect(computeExponentialBackoffMs(1, 1000, 10_000, 30_000)).toBe(10_000);
  });

  it('sanitizes last_error so device tokens and payload text never leak', () => {
    const secretToken = 'fcm_secret_device_token_xyz';
    const msg = {
      token: secretToken,
      title: 'ChaloBhaage',
      body: 'Run needs review',
    };

    expect(sanitizeDeliveryError({ status: 'sent', messageId: 'm1' }, [msg])).toBe('');

    expect(
      sanitizeDeliveryError(
        {
          status: 'invalid_token',
          error: `UNREGISTERED for token ${secretToken} body "Run needs review"`,
        },
        [msg],
      ),
    ).toBe('invalid_token');

    const retryErr = sanitizeDeliveryError(
      {
        status: 'retryable_error',
        error: `UNAVAILABLE: upstream failed for ${secretToken} and ChaloBhaage`,
      },
      [msg],
    );
    expect(retryErr).toBe('retryable_error:unavailable');
    expect(retryErr).not.toContain(secretToken);
    expect(retryErr).not.toContain('Run needs review');
    expect(retryErr).not.toContain('ChaloBhaage');

    expect(
      sanitizeDeliveryError({ status: 'fatal_error', error: `${secretToken}: bad request` }, [msg]),
    ).toBe('fatal_error');

    expect(sanitizeDeliveryError({ status: 'fatal_error', error: `ChaloBhaage` }, [msg])).toBe(
      'fatal_error',
    );

    expect(sanitizeDeliveryError({ status: 'fatal_error', error: `Run needs review` }, [msg])).toBe(
      'fatal_error',
    );

    expect(sanitizeDeliveryError({ status: 'fatal_error', error: '   ' })).toBe('fatal_error');
  });
});
