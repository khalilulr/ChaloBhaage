import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Patch,
  Post,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { MeService } from './me.service';
import { MergeGuestDto } from './dto/merge-guest.dto';
import { UpdateProfileDto } from './dto/update-profile.dto';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { CurrentSubject } from '../../common/decorators/current-subject.decorator';
import { RequestSubject } from '../../common/types/auth.types';
import { EnvelopeInterceptor } from '../../common/interceptors/envelope.interceptor';
import { hashRequest, IDEMPOTENCY_KEY_HEADER } from '../../domain/idempotency/idempotency.helper';

@ApiTags('Me')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@UseInterceptors(EnvelopeInterceptor)
@Controller('me')
export class MeController {
  constructor(private readonly meService: MeService) {}

  @Get()
  @ApiOperation({
    summary: 'Get current user or guest profile',
    description: 'Returns profile details for the authenticated user or guest token.',
  })
  @ApiResponse({ status: 200, description: 'Profile retrieved' })
  @ApiResponse({ status: 401, description: 'Unauthenticated' })
  async getMe(@CurrentSubject() subject: RequestSubject) {
    return this.meService.getProfile(subject);
  }

  @Patch()
  @ApiOperation({
    summary: 'Update current user profile and consents',
    description:
      'Updates display name (1-24 chars), avatar_url, height, birth year, and consent flags for user tokens. Guests receive 403 Forbidden.',
  })
  @ApiResponse({ status: 200, description: 'Profile updated' })
  @ApiResponse({ status: 403, description: 'Forbidden for guests' })
  async updateMe(@CurrentSubject() subject: RequestSubject, @Body() dto: UpdateProfileDto) {
    return this.meService.updateProfile(subject, dto);
  }

  @Delete()
  @HttpCode(202)
  @ApiOperation({
    summary: 'Schedule account deletion',
    description:
      'Marks account pending_deletion after a 7-day grace period without revoking active sessions. Returns { status, scheduled_for }.',
  })
  @ApiResponse({ status: 202, description: 'Deletion scheduled (pending_deletion)' })
  @ApiResponse({ status: 403, description: 'Forbidden for guests' })
  async deleteMe(@CurrentSubject() subject: RequestSubject) {
    return this.meService.deleteAccount(subject);
  }

  @Post('cancel-deletion')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Cancel scheduled account deletion',
    description: 'Cancels a pending grace-period account deletion and restores active status.',
  })
  @ApiResponse({ status: 200, description: 'Deletion cancelled; account is active' })
  @ApiResponse({ status: 403, description: 'Forbidden for guests' })
  async cancelDeletion(@CurrentSubject() subject: RequestSubject) {
    return this.meService.cancelDeletion(subject);
  }

  @Post('merge-guest')
  @HttpCode(202)
  @ApiOperation({
    summary: 'Merge an existing guest account into the authenticated user',
    description:
      'Validates ownership of guest_access_token, queues account.merged event, and is idempotent on repeat calls.',
  })
  @ApiResponse({ status: 202, description: 'Guest merge queued' })
  @ApiResponse({ status: 403, description: 'Forbidden for guests or guest token mismatch' })
  @ApiResponse({ status: 404, description: 'Guest not found or expired' })
  @ApiResponse({ status: 409, description: 'Guest already merged into another account' })
  async mergeGuest(
    @CurrentSubject() subject: RequestSubject,
    @Body() dto: MergeGuestDto,
    @Headers('x-trace-id') traceId: string | undefined,
    @Headers(IDEMPOTENCY_KEY_HEADER) idempotencyKey: string | undefined,
  ) {
    const requestHash = idempotencyKey ? hashRequest(dto) : undefined;
    return this.meService.mergeGuest(subject, dto, traceId, idempotencyKey, requestHash);
  }

  @Get('export')
  @HttpCode(202)
  @ApiOperation({
    summary: 'Request data export',
    description: 'Emits subject.export.requested event and returns an export ticket.',
  })
  @ApiResponse({ status: 202, description: 'Export requested' })
  @ApiResponse({ status: 403, description: 'Forbidden for guests' })
  async requestExport(
    @CurrentSubject() subject: RequestSubject,
    @Headers('x-trace-id') traceId: string | undefined,
  ) {
    return this.meService.requestExport(subject, traceId);
  }
}
