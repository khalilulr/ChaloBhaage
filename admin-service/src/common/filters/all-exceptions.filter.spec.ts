import { ArgumentsHost, HttpException, HttpStatus } from '@nestjs/common';
import { AppException } from '../errors/app.exception';
import { ErrorCode } from '../errors/error-codes';
import { AllExceptionsFilter } from './all-exceptions.filter';

describe('AllExceptionsFilter', () => {
  const filter = new AllExceptionsFilter();

  function makeHost(traceId = 'trace-123') {
    const json = jest.fn();
    const status = jest.fn().mockReturnValue({ json });
    const host = {
      switchToHttp: () => ({
        getResponse: () => ({ status }),
        getRequest: () => ({ headers: { 'x-trace-id': traceId }, url: '/admin-api/test' }),
      }),
    } as unknown as ArgumentsHost;
    return { host, status, json };
  }

  it('formats AppException into canonical envelope', () => {
    const { host, status, json } = makeHost('tr-1');
    filter.catch(new AppException(ErrorCode.FORBIDDEN, 'Denied', { reason: 'role' }), host);
    expect(status).toHaveBeenCalledWith(403);
    expect(json).toHaveBeenCalledWith({
      data: null,
      error: {
        code: 'FORBIDDEN',
        message: 'Denied',
        details: { reason: 'role' },
        trace_id: 'tr-1',
      },
    });
  });

  it('formats HttpException and unknown errors into canonical envelope', () => {
    const { host, status, json } = makeHost();
    filter.catch(new HttpException('Bad', HttpStatus.BAD_REQUEST), host);
    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith({
      data: null,
      error: {
        code: 'VALIDATION_FAILED',
        message: 'Bad',
        details: null,
        trace_id: 'trace-123',
      },
    });
  });
});
