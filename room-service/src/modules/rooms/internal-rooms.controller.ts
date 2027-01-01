import { Body, Controller, Get, Headers, Param, Patch, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { RoomConfigService } from '../../common/config/room-config.service';
import { InternalTokenGuard } from '../../common/guards/internal-token.guard';
import { AdminUpdateRoomConfigDto } from './dto/room.dto';
import { RoomsService } from './rooms.service';

@ApiTags('internal-rooms')
@ApiSecurity('internal-token')
@UseGuards(InternalTokenGuard)
@Controller('internal/rooms')
export class InternalRoomsController {
  constructor(
    private readonly roomsService: RoomsService,
    private readonly roomConfigService: RoomConfigService,
  ) {}

  @Get('config')
  @ApiOperation({ summary: 'Internal active room config snapshot' })
  getConfig() {
    return this.roomConfigService.getAdminConfig();
  }

  @Patch('config')
  @ApiOperation({ summary: 'Update admin-managed room configuration' })
  updateConfig(@Body() dto: AdminUpdateRoomConfigDto, @Headers('x-admin-id') adminId?: string) {
    return this.roomConfigService.updateAdminConfig(dto, adminId ?? 'internal_admin');
  }

  @Get(':id/results')
  @ApiOperation({ summary: 'Internal room results lookup for share-service' })
  @ApiResponse({ status: 200, description: 'Final room results with subject IDs' })
  @ApiResponse({ status: 404, description: 'Room not found' })
  @ApiResponse({ status: 409, description: 'Room has not finished yet' })
  getInternalResults(@Param('id') id: string) {
    return this.roomsService.getInternalResults(id);
  }

  @Get(':id/window')
  @ApiOperation({ summary: 'Internal race time window lookup for activity-service GPS filtering' })
  @ApiResponse({ status: 200, description: 'Race start and end timestamps' })
  @ApiResponse({ status: 404, description: 'Room not found' })
  getInternalWindow(@Param('id') id: string) {
    return this.roomsService.getInternalRaceWindow(id);
  }
}

@ApiTags('admin-rooms')
@ApiSecurity('internal-token')
@UseGuards(InternalTokenGuard)
@Controller('admin/rooms')
export class AdminRoomsController {
  constructor(private readonly roomConfigService: RoomConfigService) {}

  @Get('config')
  @ApiOperation({ summary: 'Admin get active room configuration' })
  getConfig() {
    return this.roomConfigService.getAdminConfig();
  }

  @Patch('config')
  @ApiOperation({ summary: 'Admin update room configuration (slots, targets, notice, timeouts)' })
  updateConfig(@Body() dto: AdminUpdateRoomConfigDto, @Headers('x-admin-id') adminId?: string) {
    return this.roomConfigService.updateAdminConfig(dto, adminId ?? 'admin');
  }
}
