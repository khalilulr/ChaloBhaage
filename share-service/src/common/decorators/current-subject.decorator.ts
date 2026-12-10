import { createParamDecorator, ExecutionContext } from '@nestjs/common';

export interface RequestSubject {
  sub: string;
  sub_type: 'guest' | 'user';
  premium: boolean;
}

export const CurrentSubject = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): RequestSubject => {
    const req = ctx.switchToHttp().getRequest<{ subject: RequestSubject }>();
    return req.subject;
  },
);
