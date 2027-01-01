import { Body, Controller, Get, Header, Post, Query, Res } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { Response } from 'express';
import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';
import { RequestSubject } from '../../common/types/auth.types';
import { TokenService } from '../../domain/token/token.service';
import { AuthService } from '../auth/auth.service';
import { MeService } from '../me/me.service';

@ApiExcludeController()
@Controller()
export class AccountWebController {
  constructor(
    private readonly authService: AuthService,
    private readonly meService: MeService,
    private readonly tokenService: TokenService,
  ) {}

  @Get('reset-password')
  @Header('Cache-Control', 'no-store')
  getResetPasswordPage(@Query('token') token: string | undefined, @Res() res: Response): void {
    const cleanToken = typeof token === 'string' ? token.trim() : '';
    const html = renderResetPasswordHtml({ token: cleanToken });
    res.status(200).type('html').send(html);
  }

  @Post('reset-password')
  @Header('Cache-Control', 'no-store')
  async postResetPasswordPage(
    @Body() body: Record<string, unknown>,
    @Res() res: Response,
  ): Promise<void> {
    const token = typeof body?.token === 'string' ? body.token.trim() : '';
    const newPassword = typeof body?.new_password === 'string' ? body.new_password : '';
    const confirmPassword = typeof body?.confirm_password === 'string' ? body.confirm_password : '';

    if (!token) {
      res
        .status(400)
        .type('html')
        .send(
          renderResetPasswordHtml({
            token,
            error: 'Missing reset token. Open the link from your reset email or paste the token.',
          }),
        );
      return;
    }

    if (!newPassword || newPassword !== confirmPassword) {
      res
        .status(422)
        .type('html')
        .send(
          renderResetPasswordHtml({
            token,
            error: 'New password and confirmation do not match.',
          }),
        );
      return;
    }

    try {
      await this.authService.resetPassword(token, newPassword);
      res
        .status(200)
        .type('html')
        .send(
          renderResetPasswordHtml({
            token: '',
            success:
              'Your password has been updated and active sessions were signed out. You can now sign in with your new password in ChaloBhaage.',
          }),
        );
    } catch (err) {
      const status = err instanceof AppException ? err.getStatus() : 400;
      const msg =
        err instanceof Error ? err.message : 'Unable to reset password. Request a new reset link.';
      res
        .status(status)
        .type('html')
        .send(renderResetPasswordHtml({ token, error: msg }));
    }
  }

  @Get('delete-account')
  @Header('Cache-Control', 'no-store')
  getDeleteAccountPage(@Res() res: Response): void {
    res.status(200).type('html').send(renderDeleteAccountHtml({}));
  }

  @Post('delete-account')
  @Header('Cache-Control', 'no-store')
  async postDeleteAccountPage(
    @Body() body: Record<string, unknown>,
    @Res() res: Response,
  ): Promise<void> {
    const authMethod =
      body?.auth_method === 'token' || body?.auth_method === 'google' ? body.auth_method : 'email';
    const action = body?.action === 'cancel' ? 'cancel' : 'delete';
    const email = typeof body?.email === 'string' ? body.email.trim() : '';
    const password = typeof body?.password === 'string' ? body.password : '';
    const idToken = typeof body?.id_token === 'string' ? body.id_token.trim() : '';
    const accessToken = typeof body?.access_token === 'string' ? body.access_token.trim() : '';
    const confirm = body?.confirm === 'yes' || body?.confirm === 'on' || body?.confirm === true;

    if (action === 'delete' && !confirm) {
      res
        .status(422)
        .type('html')
        .send(
          renderDeleteAccountHtml({
            email,
            authMethod,
            error: 'Please check the confirmation box before scheduling account deletion.',
          }),
        );
      return;
    }

    try {
      const verifiedSubject = await this.verifyUserIdentity({
        authMethod,
        email,
        password,
        idToken,
        accessToken,
      });

      if (action === 'cancel') {
        await this.meService.cancelDeletion(verifiedSubject);
        res
          .status(200)
          .type('html')
          .send(
            renderDeleteAccountHtml({
              email,
              authMethod,
              success: 'Scheduled deletion has been cancelled. Your ChaloBhaage account is active.',
            }),
          );
        return;
      }

      const scheduled = await this.meService.deleteAccount(verifiedSubject);
      res
        .status(200)
        .type('html')
        .send(
          renderDeleteAccountHtml({
            email,
            authMethod,
            scheduledFor: scheduled.scheduled_for,
            success: `Account verified and scheduled for deletion (${scheduled.status}) on ${scheduled.scheduled_for}. You have a grace period to cancel before permanent purge.`,
          }),
        );
    } catch (err) {
      const status = err instanceof AppException ? err.getStatus() : 401;
      const msg =
        err instanceof Error
          ? err.message
          : 'Verification failed. Check your credentials and try again.';
      res
        .status(status)
        .type('html')
        .send(renderDeleteAccountHtml({ email, authMethod, error: msg }));
    }
  }

  private async verifyUserIdentity(params: {
    authMethod: 'email' | 'google' | 'token';
    email: string;
    password: string;
    idToken: string;
    accessToken: string;
  }): Promise<RequestSubject> {
    if (params.authMethod === 'email') {
      if (!params.email || !params.password) {
        throw new AppException(
          ErrorCode.VALIDATION_FAILED,
          'Email and password are required to verify your account.',
        );
      }
      const login = await this.authService.login(
        {
          provider: 'email',
          email: params.email,
          password: params.password,
        },
        null,
      );
      return {
        id: login.user_id,
        type: 'user',
        premium: false,
      };
    }

    if (params.authMethod === 'google') {
      if (!params.idToken) {
        throw new AppException(ErrorCode.VALIDATION_FAILED, 'Google ID token is required.');
      }
      const login = await this.authService.login(
        {
          provider: 'google',
          id_token: params.idToken,
        },
        null,
      );
      return {
        id: login.user_id,
        type: 'user',
        premium: false,
      };
    }

    if (!params.accessToken) {
      throw new AppException(ErrorCode.VALIDATION_FAILED, 'Access token is required.');
    }
    const verified = await this.tokenService.verifyAccessToken(params.accessToken);
    if (verified.sub_type !== 'user') {
      throw new AppException(ErrorCode.FORBIDDEN, 'A registered user account is required.');
    }
    return {
      id: verified.sub,
      type: 'user',
      premium: verified.premium,
    };
  }
}

function escapeHtml(val: string): string {
  return val
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderShell(title: string, body: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)} · ChaloBhaage</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #0B0E14; color: #F4F6FA; margin: 0; padding: 24px; }
    .card { max-width: 460px; margin: 32px auto; background: #141923; border: 1px solid #263042; border-radius: 14px; padding: 24px; }
    h1 { font-size: 1.35rem; margin: 0 0 8px; }
    p { color: #A6B0C3; font-size: 0.95rem; line-height: 1.45; }
    label { display: block; font-size: 0.85rem; color: #C5CDDC; margin-top: 14px; margin-bottom: 6px; }
    input[type="text"], input[type="email"], input[type="password"], select, textarea {
      width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px;
      border: 1px solid #2F3B52; background: #0E121A; color: #F4F6FA; font-size: 0.95rem;
    }
    .btn { margin-top: 18px; width: 100%; padding: 12px; border: 0; border-radius: 8px; font-weight: 700; cursor: pointer; font-size: 0.95rem; }
    .btn-primary { background: #C8FF00; color: #0B0E14; }
    .btn-danger { background: #EF4444; color: #FFFFFF; }
    .btn-secondary { background: #263042; color: #F4F6FA; }
    .alert { padding: 12px; border-radius: 8px; margin: 14px 0; font-size: 0.9rem; }
    .alert-err { background: rgba(239, 68, 68, 0.14); border: 1px solid #EF4444; color: #FCA5A5; }
    .alert-ok { background: rgba(34, 197, 94, 0.14); border: 1px solid #22C55E; color: #86EFAC; }
    .check { display: flex; align-items: flex-start; gap: 10px; margin-top: 14px; color: #C5CDDC; font-size: 0.88rem; }
    .check input { width: auto; margin-top: 3px; }
  </style>
</head>
<body>
  <div class="card">
    ${body}
  </div>
</body>
</html>`;
}

function renderResetPasswordHtml(params: {
  token: string;
  error?: string;
  success?: string;
}): string {
  const errBlock = params.error
    ? `<div class="alert alert-err" role="alert">${escapeHtml(params.error)}</div>`
    : '';
  const okBlock = params.success
    ? `<div class="alert alert-ok" role="status">${escapeHtml(params.success)}</div>`
    : '';

  const formBlock = params.success
    ? ''
    : `<form method="POST" action="/reset-password">
        <label for="token">Reset Token</label>
        <input id="token" name="token" type="text" required value="${escapeHtml(params.token)}" placeholder="Paste reset token" />
        <label for="new_password">New Password (min 8 chars, upper, lower, digit)</label>
        <input id="new_password" name="new_password" type="password" required minlength="8" autocomplete="new-password" />
        <label for="confirm_password">Confirm New Password</label>
        <input id="confirm_password" name="confirm_password" type="password" required minlength="8" autocomplete="new-password" />
        <button class="btn btn-primary" type="submit">Reset Password</button>
      </form>`;

  return renderShell(
    'Reset Password',
    `<h1>Reset your ChaloBhaage password</h1>
     <p>Enter your new password below. Completing the reset revokes existing active sessions.</p>
     ${errBlock}
     ${okBlock}
     ${formBlock}`,
  );
}

function renderDeleteAccountHtml(params: {
  email?: string;
  authMethod?: 'email' | 'google' | 'token';
  scheduledFor?: string;
  error?: string;
  success?: string;
}): string {
  const method = params.authMethod ?? 'email';
  const errBlock = params.error
    ? `<div class="alert alert-err" role="alert">${escapeHtml(params.error)}</div>`
    : '';
  const okBlock = params.success
    ? `<div class="alert alert-ok" role="status">${escapeHtml(params.success)}</div>`
    : '';

  return renderShell(
    'Delete Account',
    `<h1>ChaloBhaage Account Deletion</h1>
     <p>To protect your account, please verify your identity first. Scheduling deletion starts a 7-day grace period before permanent deletion of your profile, runs, wallet, and share cards.</p>
     ${errBlock}
     ${okBlock}
     <form method="POST" action="/delete-account">
       <label for="auth_method">Verification Method</label>
       <select id="auth_method" name="auth_method">
         <option value="email"${method === 'email' ? ' selected' : ''}>Email &amp; Password</option>
         <option value="token"${method === 'token' ? ' selected' : ''}>Signed-in Access Token</option>
         <option value="google"${method === 'google' ? ' selected' : ''}>Google ID Token</option>
       </select>
       <label for="email">Account Email (for Email &amp; Password)</label>
       <input id="email" name="email" type="email" value="${escapeHtml(params.email ?? '')}" placeholder="runner@example.com" autocomplete="email" />
       <label for="password">Password (for Email &amp; Password)</label>
       <input id="password" name="password" type="password" autocomplete="current-password" />
       <label for="access_token">Access Token (optional, if using Token verification)</label>
       <input id="access_token" name="access_token" type="text" placeholder="eyJ..." />
       <label for="id_token">Google ID Token (optional, if using Google verification)</label>
       <input id="id_token" name="id_token" type="text" placeholder="eyJ..." />
       <label class="check">
         <input type="checkbox" name="confirm" value="yes" />
         <span>I verify this is my account and want to schedule permanent account deletion after the grace period.</span>
       </label>
       <button class="btn btn-danger" type="submit" name="action" value="delete">Verify &amp; Schedule Account Deletion</button>
       <button class="btn btn-secondary" type="submit" name="action" value="cancel">Verify &amp; Cancel Pending Deletion</button>
     </form>`,
  );
}
