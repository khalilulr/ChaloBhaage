import { createParamDecorator, ExecutionContext } from '@nestjs/common';
import { Request } from 'express';
import { AdminContext } from '../guards/admin.guard';
import { JwtPayload } from '../guards/jwt-auth.guard';

export type CurrentSubject = Pick<JwtPayload, 'sub' | 'sub_type' | 'premium'>;

export const CurrentSubject = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): CurrentSubject => {
    const request = ctx.switchToHttp().getRequest<Request & { user: CurrentSubject }>();
    return request.user;
  },
);

export const CurrentAdmin = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): AdminContext => {
    const request = ctx.switchToHttp().getRequest<Request & { admin: AdminContext }>();
    return request.admin;
  },
);
