import * as crypto from 'crypto';
import { ExecutionContext } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import * as jose from 'jose';
import { AppConfig } from '../config/app.config';
import { ErrorCode } from '../errors/error-codes';
import { AdminJwtAuthGuard } from './admin-jwt-auth.guard';
import { RolesGuard } from './roles.guard';
import { TokenService } from '../../domain/token/token.service';
import { AdminRepository } from '../../repositories/admin.repository';
import { AuditService } from '../../modules/audit/audit.service';

function makeContext(req: Record<string, unknown>): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => req,
    }),
    getHandler: () => ({}),
    getClass: () => ({}),
  } as unknown as ExecutionContext;
}

describe('AdminJwtAuthGuard & RolesGuard', () => {
  it('AdminJwtAuthGuard attaches active admin and rejects missing or inactive admins', async () => {
    const tokenService = {
      verifyAccessToken: jest.fn(),
    } as unknown as jest.Mocked<TokenService>;
    const adminRepo = {
      findById: jest.fn(),
    } as unknown as jest.Mocked<AdminRepository>;

    const guard = new AdminJwtAuthGuard(tokenService, adminRepo);

    await expect(guard.canActivate(makeContext({ headers: {} }))).rejects.toMatchObject({
      code: ErrorCode.UNAUTHENTICATED,
    });

    tokenService.verifyAccessToken.mockResolvedValueOnce({
      sub: 'adm_1',
      role: 'reviewer',
      type: 'admin',
    });
    adminRepo.findById.mockResolvedValueOnce({
      id: 'adm_1',
      email: 'rev@chalobhaage.local',
      password_hash: 'h',
      role: 'reviewer',
      active: true,
      last_login_at: null,
      created_at: new Date(),
      updated_at: new Date(),
    });

    const req: Record<string, unknown> = { headers: { authorization: 'Bearer valid.jwt' } };
    expect(await guard.canActivate(makeContext(req))).toBe(true);
    expect(req['admin']).toEqual({
      id: 'adm_1',
      email: 'rev@chalobhaage.local',
      role: 'reviewer',
    });

    tokenService.verifyAccessToken.mockResolvedValueOnce({
      sub: 'adm_1',
      role: 'reviewer',
      type: 'admin',
    });
    adminRepo.findById.mockResolvedValueOnce({
      id: 'adm_1',
      email: 'rev@chalobhaage.local',
      password_hash: 'h',
      role: 'reviewer',
      active: false,
      last_login_at: null,
      created_at: new Date(),
      updated_at: new Date(),
    });
    await expect(
      guard.canActivate(makeContext({ headers: { authorization: 'Bearer valid.jwt' } })),
    ).rejects.toMatchObject({ code: ErrorCode.UNAUTHENTICATED });
  });

  it('refuses user JWT in AdminJwtAuthGuard', async () => {
    const adminPair = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const userPair = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });

    const cfg = {
      get: <T>(key: string, fallback?: T): T => {
        const vals: Record<string, string> = {
          NODE_ENV: 'test',
          ADMIN_JWT_PRIVATE_KEY: adminPair.privateKey,
          ADMIN_JWT_PUBLIC_KEY: adminPair.publicKey,
        };
        return (vals[key] ?? fallback) as T;
      },
    } as unknown as ConfigService;

    const realTokenService = new TokenService(new AppConfig(cfg));
    const adminRepo = { findById: jest.fn() } as unknown as jest.Mocked<AdminRepository>;
    const guard = new AdminJwtAuthGuard(realTokenService, adminRepo);

    const userPriv = await jose.importPKCS8(userPair.privateKey, 'RS256');
    const userJwt = await new jose.SignJWT({ sub: 'u_user1', sub_type: 'user', premium: true })
      .setProtectedHeader({ alg: 'RS256', kid: 'kid-1', typ: 'JWT' })
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(userPriv);

    await expect(
      guard.canActivate(makeContext({ headers: { authorization: `Bearer ${userJwt}` } })),
    ).rejects.toMatchObject({ code: ErrorCode.UNAUTHENTICATED });
    expect(adminRepo.findById).not.toHaveBeenCalled();
  });

  it('RolesGuard enforces role matrix and records 403 audit for writes/audited reads', async () => {
    const reflector = {
      getAllAndOverride: jest
        .fn()
        .mockReturnValueOnce('staff:manage')
        .mockReturnValueOnce(undefined),
    } as unknown as Reflector;
    const auditService = {
      recordFromHttp: jest.fn().mockResolvedValue(undefined),
    } as unknown as jest.Mocked<AuditService>;

    const guard = new RolesGuard(reflector, auditService);
    const req = {
      method: 'POST',
      admin: { id: 'adm_rev', email: 'rev@x', role: 'reviewer' },
    };

    await expect(guard.canActivate(makeContext(req))).rejects.toMatchObject({
      code: ErrorCode.FORBIDDEN,
    });
    expect(auditService.recordFromHttp).toHaveBeenCalledWith(req, 403, undefined);
  });
});
