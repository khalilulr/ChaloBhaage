import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Patch,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { MeService } from './me.service';
import { UpdateProfileDto } from './dto/update-profile.dto';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { CurrentSubject } from '../../common/decorators/current-subject.decorator';
import { RequestSubject } from '../../common/types/auth.types';
import { EnvelopeInterceptor } from '../../common/interceptors/envelope.interceptor';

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
    summary: 'Update current user display name, avatar URL, or area ranks consent',
    description:
      'Updates display name, avatar_url, or consent_area_ranks for user tokens. Guests receive 403 Forbidden.',
  })
  @ApiResponse({ status: 200, description: 'Profile updated' })
  @ApiResponse({ status: 403, description: 'Forbidden for guests' })
  async updateMe(@CurrentSubject() subject: RequestSubject, @Body() dto: UpdateProfileDto) {
    return this.meService.updateProfile(subject, dto);
  }

  @Delete()
  @HttpCode(202)
  @ApiOperation({
    summary: 'Request account deletion',
    description:
      'Soft-deletes the user account, revokes all sessions, and emits subject.deleted. Completed within grace period.',
  })
  @ApiResponse({ status: 202, description: 'Deletion queued' })
  @ApiResponse({ status: 403, description: 'Forbidden for guests' })
  async deleteMe(
    @CurrentSubject() subject: RequestSubject,
    @Headers('x-trace-id') traceId: string | undefined,
  ) {
    return this.meService.deleteAccount(subject, traceId);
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
