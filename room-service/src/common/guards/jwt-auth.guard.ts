import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { RequestSubject } from '../decorators/current-subject.decorator';
import { AppException } from '../errors/app.exception';
import { JwtVerifierService } from './jwt-verifier.service';

@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(private readonly verifier: JwtVerifierService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<{
      headers: Record<string, string | string[] | undefined>;
      subject?: RequestSubject;
    }>();

    const token = this.verifier.extractBearerToken(req.headers.authorization);
    if (!token) {
      throw AppException.unauthenticated('Missing Bearer token.');
    }

    req.subject = await this.verifier.verifyToken(token);
    return true;
  }
}
