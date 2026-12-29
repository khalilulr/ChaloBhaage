import {
  Body,
  Controller,
  Headers,
  HttpCode,
  Post,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiBody,
  ApiExtraModels,
  ApiOperation,
  ApiResponse,
  ApiTags,
  getSchemaPath,
} from '@nestjs/swagger';
import { AuthService } from './auth.service';
import { EmailSignupDto, OAuthSignupDto, SignupDto } from './dto/signup.dto';
import { LoginDto } from './dto/login.dto';
import { RefreshDto } from './dto/refresh.dto';
import { LogoutDto } from './dto/logout.dto';
import { ForgotPasswordDto } from './dto/forgot-password.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';
import { EnvelopeInterceptor } from '../../common/interceptors/envelope.interceptor';
import { OptionalJwtAuthGuard } from '../../common/guards/optional-jwt-auth.guard';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { CurrentSubject } from '../../common/decorators/current-subject.decorator';
import { RequestSubject } from '../../common/types/auth.types';
import { hashRequest, IDEMPOTENCY_KEY_HEADER } from '../../domain/idempotency/idempotency.helper';

@ApiTags('Auth')
@ApiExtraModels(EmailSignupDto, OAuthSignupDto)
@Controller('auth')
@UseInterceptors(EnvelopeInterceptor)
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Post('signup')
  @HttpCode(201)
  @UseGuards(OptionalJwtAuthGuard)
  @ApiBody({
    schema: {
      oneOf: [{ $ref: getSchemaPath(EmailSignupDto) }, { $ref: getSchemaPath(OAuthSignupDto) }],
    },
  })
  @ApiOperation({
    summary: 'Sign up with Google, Apple, or Email/Password',
    description:
      'Creates a new user account. When merge_guest_id is provided, request must contain guest Bearer token to authorize merge.',
  })
  @ApiResponse({ status: 201, description: 'User account created' })
  @ApiResponse({ status: 409, description: 'Email already taken or guest already merged' })
  @ApiResponse({ status: 403, description: 'Guest token mismatch during merge' })
  async signup(
    @Body() dto: SignupDto,
    @CurrentSubject() subject: RequestSubject | null,
    @Headers('x-trace-id') traceId: string | undefined,
    @Headers(IDEMPOTENCY_KEY_HEADER) idempotencyKey: string | undefined,
  ) {
    const requestHash = idempotencyKey ? hashRequest(dto) : undefined;
    return this.authService.signup(dto, subject, traceId, idempotencyKey, requestHash);
  }

  @Post('login')
  @HttpCode(200)
  @UseGuards(OptionalJwtAuthGuard)
  @ApiOperation({
    summary: 'Log in with Email, Google, or Apple',
    description: 'Authenticates user and returns fresh access and refresh tokens.',
  })
  @ApiResponse({ status: 200, description: 'Authenticated successfully' })
  @ApiResponse({ status: 401, description: 'Invalid credentials or unauthenticated' })
  @ApiResponse({ status: 429, description: 'Rate limit exceeded (5 failed attempts)' })
  async login(
    @Body() dto: LoginDto,
    @CurrentSubject() subject: RequestSubject | null,
    @Headers('x-trace-id') traceId: string | undefined,
  ) {
    return this.authService.login(dto, subject, traceId);
  }

  @Post('refresh')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Rotate refresh token',
    description:
      'Invalidates presented refresh token and issues a new pair. If already-used token is presented, revokes entire family.',
  })
  @ApiResponse({ status: 200, description: 'New token pair issued' })
  @ApiResponse({ status: 401, description: 'Invalid, expired, or reused refresh token' })
  async refresh(@Body() dto: RefreshDto) {
    return this.authService.refresh(dto.refresh_token);
  }

  @Post('logout')
  @HttpCode(204)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Log out and revoke session family',
    description: 'Revokes the session family corresponding to the given refresh token.',
  })
  @ApiResponse({ status: 204, description: 'Logged out successfully' })
  async logout(@Body() dto: LogoutDto) {
    await this.authService.logout(dto.refresh_token);
  }

  @Post('forgot-password')
  @HttpCode(202)
  @ApiOperation({
    summary: 'Request password reset link',
    description:
      'Generates a single-use expiring reset token for matching email accounts without leaking account existence. Always returns 202.',
  })
  @ApiResponse({ status: 202, description: 'Reset request accepted' })
  @ApiResponse({ status: 422, description: 'Invalid email format' })
  @ApiResponse({ status: 429, description: 'Rate limit exceeded' })
  async forgotPassword(@Body() dto: ForgotPasswordDto) {
    return this.authService.forgotPassword(dto.email);
  }

  @Post('reset-password')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Reset password with single-use token',
    description: 'Consumes reset token, updates password, and revokes all active user sessions.',
  })
  @ApiResponse({ status: 200, description: 'Password reset succeeded' })
  @ApiResponse({ status: 400, description: 'Invalid, expired, or already-used reset token' })
  @ApiResponse({ status: 422, description: 'Password validation failed' })
  async resetPassword(@Body() dto: ResetPasswordDto) {
    return this.authService.resetPassword(dto.token, dto.new_password);
  }
}
