import { Response } from 'express';
import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';
import { AccountWebController } from './account-web.controller';

function makeMockRes() {
  const res = {
    statusCode: 200,
    contentType: 'text/plain',
    body: '',
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    type(ct: string) {
      this.contentType = ct;
      return this;
    },
    send(payload: string) {
      this.body = payload;
      return this;
    },
  };
  return res as unknown as Response & { statusCode: number; contentType: string; body: string };
}

describe('AccountWebController', () => {
  it('renders /reset-password form with token and handles mismatched vs valid submit', async () => {
    const authService = {
      resetPassword: jest.fn().mockResolvedValue({ reset: true }),
      login: jest.fn(),
    };
    const meService = { deleteAccount: jest.fn(), cancelDeletion: jest.fn() };
    const tokenService = { verifyAccessToken: jest.fn() };
    const ctrl = new AccountWebController(
      authService as never,
      meService as never,
      tokenService as never,
    );

    const getRes = makeMockRes();
    ctrl.getResetPasswordPage('tok_abc', getRes);
    expect(getRes.statusCode).toBe(200);
    expect(getRes.body).toContain('value="tok_abc"');

    const badRes = makeMockRes();
    await ctrl.postResetPasswordPage(
      { token: 'tok_abc', new_password: 'Password123!', confirm_password: 'Other' },
      badRes,
    );
    expect(badRes.statusCode).toBe(422);
    expect(authService.resetPassword).not.toHaveBeenCalled();

    const okRes = makeMockRes();
    await ctrl.postResetPasswordPage(
      { token: 'tok_abc', new_password: 'Password123!', confirm_password: 'Password123!' },
      okRes,
    );
    expect(okRes.statusCode).toBe(200);
    expect(authService.resetPassword).toHaveBeenCalledWith('tok_abc', 'Password123!');
  });

  it('verifies user credentials before scheduling or cancelling account deletion', async () => {
    const authService = {
      resetPassword: jest.fn(),
      login: jest.fn().mockResolvedValueOnce({ user_id: 'u_del_1' }),
    };
    const meService = {
      deleteAccount: jest.fn().mockResolvedValue({
        status: 'pending_deletion',
        scheduled_for: '2027-01-07T00:00:00.000Z',
      }),
      cancelDeletion: jest.fn(),
    };
    const tokenService = { verifyAccessToken: jest.fn() };
    const ctrl = new AccountWebController(
      authService as never,
      meService as never,
      tokenService as never,
    );

    // Unconfirmed checkbox must NOT verify or delete
    const unconfirmed = makeMockRes();
    await ctrl.postDeleteAccountPage(
      { auth_method: 'email', action: 'delete', email: 'a@b.com', password: 'pw' },
      unconfirmed,
    );
    expect(unconfirmed.statusCode).toBe(422);
    expect(meService.deleteAccount).not.toHaveBeenCalled();

    // Verified email + password deletes cleanly
    const delRes = makeMockRes();
    await ctrl.postDeleteAccountPage(
      {
        auth_method: 'email',
        action: 'delete',
        email: 'a@b.com',
        password: 'Password123!',
        confirm: 'yes',
      },
      delRes,
    );
    expect(delRes.statusCode).toBe(200);
    expect(authService.login).toHaveBeenCalledWith(
      {
        provider: 'email',
        email: 'a@b.com',
        password: 'Password123!',
      },
      null,
    );
    expect(meService.deleteAccount).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'u_del_1', type: 'user' }),
    );

    // Invalid password rejects deletion
    authService.login.mockRejectedValueOnce(
      new AppException(ErrorCode.INVALID_CREDENTIALS, 'Invalid email or password'),
    );
    const badAuth = makeMockRes();
    await ctrl.postDeleteAccountPage(
      {
        auth_method: 'email',
        action: 'delete',
        email: 'a@b.com',
        password: 'wrong',
        confirm: 'yes',
      },
      badAuth,
    );
    expect(badAuth.statusCode).toBe(401);
  });
});
