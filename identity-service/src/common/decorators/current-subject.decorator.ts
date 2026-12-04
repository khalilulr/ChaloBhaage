import { createParamDecorator, ExecutionContext } from '@nestjs/common';
import { Request } from 'express';
import { RequestSubject } from '../types/auth.types';

export const CurrentSubject = createParamDecorator(
  (data: unknown, ctx: ExecutionContext): RequestSubject | null => {
    const request = ctx.switchToHttp().getRequest<Request & { subject?: RequestSubject | null }>();
    return request.subject ?? null;
  },
);
