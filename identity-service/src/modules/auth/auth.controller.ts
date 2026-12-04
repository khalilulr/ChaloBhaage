import {
  Body,
  Controller,
  Headers,
  HttpCode,
  Post,
  Req,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { AuthService } from './auth.service';
import { SignupDto } from './dto/signup.dto';
import { LoginDto } from './dto/login.dto';
import { RefreshDto } from './dto/refresh.dto';
import { LogoutDto } from './dto/logout.dto';
import { EnvelopeInterceptor } from '../../common/interceptors/envelope.interceptor';
import { OptionalJwtAuthGuard } from '../../common/guards/optional-jwt-auth.guard';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { CurrentSubject } from '../../common/decorators/current-subject.decorator';
import { RequestSubject } from '../../common/types/auth.types';
import { hashRequest, IDEMPOTENCY_KEY_HEADER } from '../../domain/idempotency/idempotency.helper';

@ApiTags('Auth')
@Controller('auth')
@UseInterceptors(EnvelopeInterceptor)
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Post('signup')
  @HttpCode(201)
  @UseGuards(OptionalJwtAuthGuard)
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
    @Req() req: Request,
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
}
