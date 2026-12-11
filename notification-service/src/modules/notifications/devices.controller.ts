import {
  Body,
  Controller,
  Delete,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { CurrentSubject, RequestSubject } from '../../common/decorators/current-subject.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { maskDeviceToken } from '../push/log-push.provider';
import { RegisterDeviceDto } from './dto/notifications.dto';
import { NotificationsService } from './notifications.service';

@ApiTags('devices')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('devices')
export class DevicesController {
  constructor(private readonly notificationsService: NotificationsService) {}

  @Post()
  @ApiOperation({ summary: 'Register or reassign a push device token for the caller' })
  @ApiResponse({ status: 201, description: 'Device token registered (token masked in response)' })
  @ApiResponse({ status: 401, description: 'Unauthenticated' })
  @ApiResponse({ status: 422, description: 'Validation failed' })
  async registerDevice(@CurrentSubject() subject: RequestSubject, @Body() dto: RegisterDeviceDto) {
    const saved = await this.notificationsService.registerDeviceToken(
      subject.sub,
      dto.platform,
      dto.token,
    );
    return {
      id: saved.id,
      subject_id: saved.subject_id,
      platform: saved.platform,
      token_masked: maskDeviceToken(saved.token),
      registered: true,
    };
  }

  @Delete(':token')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Remove a device token owned by the caller (idempotent 204)' })
  @ApiResponse({ status: 204, description: 'Token removed or not owned by caller' })
  @ApiResponse({ status: 401, description: 'Unauthenticated' })
  async removeDevice(
    @CurrentSubject() subject: RequestSubject,
    @Param('token') token: string,
  ): Promise<void> {
    await this.notificationsService.removeDeviceToken(subject.sub, token);
  }
}
