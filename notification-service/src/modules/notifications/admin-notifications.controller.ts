import { Body, Controller, Post, Req, UseGuards } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiResponse, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { AdminRoles } from '../../common/decorators/admin-roles.decorator';
import { AdminActor, AdminGuard } from '../../common/guards/admin.guard';
import { AdminTestNotificationDto } from './dto/notifications.dto';
import { NotificationsService } from './notifications.service';

@ApiTags('admin-notifications')
@ApiSecurity('internal-token')
@ApiHeader({ name: 'X-Admin-Id', required: true })
@ApiHeader({ name: 'X-Admin-Role', required: true, enum: ['super_admin'] })
@UseGuards(AdminGuard)
@AdminRoles('super_admin')
@Controller('admin/notifications')
export class AdminNotificationsController {
  constructor(private readonly notificationsService: NotificationsService) {}

  @Post('test')
  @ApiOperation({ summary: 'Queue an admin_test push notification for a subject (super_admin)' })
  @ApiResponse({ status: 201, description: 'Test notification queued (no tokens returned)' })
  @ApiResponse({ status: 401, description: 'Missing or invalid X-Internal-Token' })
  @ApiResponse({ status: 403, description: 'ADMIN_ROLE_REQUIRED' })
  @ApiResponse({ status: 422, description: 'Validation failed' })
  async sendTestNotification(
    @Body() dto: AdminTestNotificationDto,
    @Req() req: { adminActor?: AdminActor },
  ) {
    return this.notificationsService.enqueueAdminTest({
      subject_id: dto.subject_id,
      title: dto.title,
      body: dto.body,
      admin_id: req.adminActor?.admin_id ?? 'unknown',
    });
  }
}
