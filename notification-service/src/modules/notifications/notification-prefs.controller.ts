import { Body, Controller, Get, Put, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { CurrentSubject, RequestSubject } from '../../common/decorators/current-subject.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { UpdateNotificationPrefsDto } from './dto/notifications.dto';
import { NotificationsService } from './notifications.service';

@ApiTags('notification-prefs')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('notification-prefs')
export class NotificationPrefsController {
  constructor(private readonly notificationsService: NotificationsService) {}

  @Get()
  @ApiOperation({ summary: 'Get push notification preferences for the caller' })
  @ApiResponse({ status: 200, description: 'Current push notification preferences' })
  @ApiResponse({ status: 401, description: 'Unauthenticated' })
  async getPrefs(@CurrentSubject() subject: RequestSubject) {
    return this.notificationsService.getPrefs(subject.sub);
  }

  @Put()
  @ApiOperation({ summary: 'Update push notification preferences for the caller' })
  @ApiResponse({ status: 200, description: 'Updated push notification preferences' })
  @ApiResponse({ status: 401, description: 'Unauthenticated' })
  @ApiResponse({ status: 422, description: 'Validation failed' })
  async updatePrefs(
    @CurrentSubject() subject: RequestSubject,
    @Body() dto: UpdateNotificationPrefsDto,
  ) {
    return this.notificationsService.setPrefs(subject.sub, dto.push_enabled);
  }
}
