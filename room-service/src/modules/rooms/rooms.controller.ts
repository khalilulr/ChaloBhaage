import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { CurrentSubject, RequestSubject } from '../../common/decorators/current-subject.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { UserOnlyGuard } from '../../common/guards/user-only.guard';
import { CreateRoomDto, FinishRoomDto, JoinRoomDto, UpdateRoomDto } from './dto/room.dto';
import { RoomsService } from './rooms.service';

@ApiTags('rooms')
@Controller('rooms')
export class RoomsController {
  constructor(private readonly roomsService: RoomsService) {}

  @Post()
  @UseGuards(JwtAuthGuard, UserOnlyGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Create a race room (signed-in users only)' })
  @ApiResponse({ status: 201, description: 'Room created with host as first member' })
  @ApiResponse({ status: 403, description: 'Guests cannot create rooms (ACCOUNT_REQUIRED)' })
  createRoom(@CurrentSubject() subject: RequestSubject, @Body() dto: CreateRoomDto) {
    return this.roomsService.createRoom(subject, dto);
  }

  @Get('by-code/:code')
  @ApiOperation({ summary: 'Public room summary by share code (no member data)' })
  @ApiResponse({ status: 200, description: 'Public room metadata and notice' })
  @ApiResponse({ status: 404, description: 'Room not found' })
  getRoomByCode(@Param('code') code: string) {
    return this.roomsService.getRoomByCode(code);
  }

  @Post(':code/join')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Join a room as user, guest, or unauthenticated (mints guest_token)' })
  @ApiResponse({ status: 200, description: 'Joined room' })
  @ApiResponse({ status: 409, description: 'ROOM_FULL, ROOM_LOCKED, or NAME_TAKEN' })
  @ApiResponse({ status: 422, description: 'NOTICE_NOT_ACCEPTED or validation error' })
  joinRoom(
    @Param('code') code: string,
    @Headers('authorization') authorization: string | string[] | undefined,
    @Body() dto: JoinRoomDto,
  ) {
    return this.roomsService.joinRoom(code, authorization, dto);
  }

  @Get(':id')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get room lobby/state details (members only, 404 for others)' })
  @ApiResponse({ status: 200, description: 'Room state and member list' })
  @ApiResponse({ status: 404, description: 'Room not found or caller is not a member' })
  getRoom(@Param('id') id: string, @CurrentSubject() subject: RequestSubject) {
    return this.roomsService.getRoom(id, subject);
  }

  @Patch(':id')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Update room slots in lobby (host only)' })
  @ApiResponse({ status: 200, description: 'Room slots updated' })
  @ApiResponse({ status: 403, description: 'Only host can update room' })
  @ApiResponse({ status: 409, description: 'SLOTS_BELOW_JOINED or ROOM_LOCKED' })
  updateRoom(
    @Param('id') id: string,
    @CurrentSubject() subject: RequestSubject,
    @Body() dto: UpdateRoomDto,
  ) {
    return this.roomsService.updateRoom(id, subject, dto);
  }

  @Delete(':id/members/:member_id')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Remove a member in lobby (host only, not self)' })
  @ApiResponse({ status: 200, description: 'Member removed' })
  @ApiResponse({ status: 403, description: 'Only host can remove members' })
  @ApiResponse({ status: 422, description: 'CANNOT_REMOVE_SELF' })
  removeMember(
    @Param('id') id: string,
    @Param('member_id') memberId: string,
    @CurrentSubject() subject: RequestSubject,
  ) {
    return this.roomsService.removeMember(id, memberId, subject);
  }

  @Post(':id/leave')
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Leave a room (hands over host if host leaves)' })
  @ApiResponse({ status: 200, description: 'Left room' })
  leaveRoom(@Param('id') id: string, @CurrentSubject() subject: RequestSubject) {
    return this.roomsService.leaveRoom(id, subject);
  }

  @Post(':id/start')
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Start countdown (host only, when can_start is true)' })
  @ApiResponse({ status: 200, description: 'Countdown started with go_at and live_mode' })
  @ApiResponse({ status: 403, description: 'Only host can start room' })
  @ApiResponse({ status: 409, description: 'ROOM_NOT_FULL or ROOM_LOCKED' })
  startRoom(@Param('id') id: string, @CurrentSubject() subject: RequestSubject) {
    return this.roomsService.startRoom(id, subject);
  }

  @Post(':id/finish')
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Record member finish and finalize room when all finished or left' })
  @ApiResponse({ status: 200, description: 'Member finish recorded' })
  @ApiResponse({ status: 409, description: 'ROOM_LOCKED if race has not started' })
  finishRoom(
    @Param('id') id: string,
    @CurrentSubject() subject: RequestSubject,
    @Body() dto: FinishRoomDto,
    @Headers('x-trace-id') traceId?: string,
  ) {
    return this.roomsService.finishMember(id, subject, dto, traceId ?? '');
  }

  @Get(':id/results')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get final race results (members only)' })
  @ApiResponse({ status: 200, description: 'Ranked room results with WINNER award' })
  @ApiResponse({ status: 404, description: 'Room not found or caller is not a member' })
  @ApiResponse({ status: 409, description: 'ROOM_NOT_FINISHED' })
  getResults(@Param('id') id: string, @CurrentSubject() subject: RequestSubject) {
    return this.roomsService.getResults(id, subject);
  }

  @Post(':id/rematch')
  @UseGuards(JwtAuthGuard, UserOnlyGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Create a new room with the same settings (host, finished room only)' })
  @ApiResponse({ status: 201, description: 'Rematch room created' })
  @ApiResponse({ status: 403, description: 'Only host can create a rematch' })
  @ApiResponse({ status: 409, description: 'ROOM_LOCKED if room is not finished' })
  rematchRoom(@Param('id') id: string, @CurrentSubject() subject: RequestSubject) {
    return this.roomsService.rematchRoom(id, subject);
  }
}
