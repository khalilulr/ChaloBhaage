import { createParamDecorator, ExecutionContext } from '@nestjs/common';
import { Request } from 'express';

export interface CurrentSubject {
  sub: string;
  sub_type: 'guest' | 'user';
  premium: boolean;
}

/** Extracts the authenticated subject set by JwtAuthGuard. */
export const CurrentSubject = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): CurrentSubject => {
    const request = ctx.switchToHttp().getRequest<Request & { user: CurrentSubject }>();
    return request.user;
  },
);
