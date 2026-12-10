import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { RequestSubject } from '../decorators/current-subject.decorator';
import { AppException } from '../errors/app.exception';

@Injectable()
export class RegisteredUserGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<{ subject?: RequestSubject }>();
    if (!req.subject) {
      throw AppException.unauthenticated('Authentication required.');
    }
    if (req.subject.sub_type !== 'user') {
      throw AppException.accountRequired('Guests cannot access progression endpoints.');
    }
    return true;
  }
}
