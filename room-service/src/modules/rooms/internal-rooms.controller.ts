import { Controller, Get, Param, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { InternalTokenGuard } from '../../common/guards/internal-token.guard';
import { RoomsService } from './rooms.service';

@ApiTags('internal-rooms')
@ApiSecurity('internal-token')
@UseGuards(InternalTokenGuard)
@Controller('internal/rooms')
export class InternalRoomsController {
  constructor(private readonly roomsService: RoomsService) {}

  @Get(':id/results')
  @ApiOperation({ summary: 'Internal room results lookup for share-service' })
  @ApiResponse({ status: 200, description: 'Final room results with subject IDs' })
  @ApiResponse({ status: 404, description: 'Room not found' })
  @ApiResponse({ status: 409, description: 'Room has not finished yet' })
  getInternalResults(@Param('id') id: string) {
    return this.roomsService.getInternalResults(id);
  }
}
