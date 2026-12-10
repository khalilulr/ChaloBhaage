import { ArgumentsHost, HttpException, HttpStatus } from '@nestjs/common';
import { AppException } from '../errors/app.exception';
import { AllExceptionsFilter } from './all-exceptions.filter';

describe('AllExceptionsFilter', () => {
  it('wraps AppException in the standard error envelope with trace_id', () => {
    const filter = new AllExceptionsFilter();
    let statusCode = 0;
    let body: unknown;

    const host = {
      switchToHttp: () => ({
        getRequest: () => ({ url: '/v1/test', headers: { 'x-trace-id': 'tr_123' } }),
        getResponse: () => ({
          status: (code: number) => {
            statusCode = code;
            return {
              json: (payload: unknown) => {
                body = payload;
              },
            };
          },
        }),
      }),
    } as unknown as ArgumentsHost;

    filter.catch(AppException.notAppealable('Window closed'), host);

    expect(statusCode).toBe(409);
    expect(body).toEqual({
      data: null,
      error: {
        code: 'NOT_APPEALABLE',
        message: 'Window closed',
        details: null,
        trace_id: 'tr_123',
      },
    });
  });

  it('maps framework HttpException codes cleanly', () => {
    const filter = new AllExceptionsFilter();
    let statusCode = 0;
    let body: { data: unknown; error: { code: string } } | undefined;

    const host = {
      switchToHttp: () => ({
        getRequest: () => ({ url: '/v1/test', headers: {} }),
        getResponse: () => ({
          status: (code: number) => {
            statusCode = code;
            return {
              json: (payload: { data: unknown; error: { code: string } }) => {
                body = payload;
              },
            };
          },
        }),
      }),
    } as unknown as ArgumentsHost;

    filter.catch(new HttpException('Bad input', HttpStatus.BAD_REQUEST), host);
    expect(statusCode).toBe(400);
    expect(body?.error.code).toBe('VALIDATION_FAILED');
  });
});
