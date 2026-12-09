import { createParamDecorator, ExecutionContext } from '@nestjs/common';
import { AdminActor } from '../guards/admin.guard';

export const CurrentAdmin = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): AdminActor => {
    const req = ctx.switchToHttp().getRequest<{ adminActor: AdminActor }>();
    return req.adminActor;
  },
);
