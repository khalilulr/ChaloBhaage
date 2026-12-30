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
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { RoomConfigService } from '../../common/config/room-config.service';
import { CurrentSubject, RequestSubject } from '../../common/decorators/current-subject.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { UserOnlyGuard } from '../../common/guards/user-only.guard';
import {
  CreateRoomDto,
  FinishRoomDto,
  JoinRoomDto,
  LeaveRoomDto,
  LookupRoomQueryDto,
  RecentRoomsQueryDto,
  UpdateRoomDto,
} from './dto/room.dto';
import { RoomsService } from './rooms.service';

@ApiTags('rooms')
@Controller('rooms')
export class RoomsController {
  constructor(
    private readonly roomsService: RoomsService,
    private readonly roomConfigService: RoomConfigService,
  ) {}

  @Get('config')
  @ApiOperation({ summary: 'Get server-driven Race Arena configuration (slots, targets, notice)' })
  @ApiResponse({
    status: 200,
    description: 'Active admin-managed room configuration',
    schema: {
      example: {
        data: {
          slots: { min: 2, max: 20, default: 6 },
          race_types: [
            {
              type: 'distance',
              unit: 'km',
              presets: [1, 3, 5, 10],
              custom: { min: 1, max: 100, step: 1, default: 7 },
              default_target: 5,
            },
            {
              type: 'timed',
              unit: 'min',
              presets: [10, 20, 30, 60],
              custom: { min: 5, max: 240, step: 5, default: 45 },
              default_target: 20,
            },
          ],
          runner_name: { min: 1, max: 24 },
          code_length: 8,
          notice: {
            version: 'v1',
            title: 'Fair-Play Notice v1',
            body: 'Live rooms share your real-time progress with other participants. Guest participants restrict the room to results-only mode.',
          },
          live_mode_text:
            'Live positions update in real time for all signed-in runners in your room.',
        },
        error: null,
      },
    },
  })
  getConfig() {
    return this.roomConfigService.getPublicConfig();
  }

  @Get('recent')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Get recently finished race rooms for the caller (for Race Arena Hub & Rematch)',
  })
  @ApiResponse({ status: 200, description: 'Recent finished races and rematch metadata' })
  getRecentRooms(@CurrentSubject() subject: RequestSubject, @Query() query: RecentRoomsQueryDto) {
    return this.roomsService.getRecentRooms(subject, query.limit ?? 3);
  }

  @Get('lookup')
  @ApiOperation({
    summary: 'Case-insensitive room lookup by 8-char invite code (rate-limited by user and IP)',
  })
  @ApiResponse({ status: 200, description: 'Room lookup summary & joinability state' })
  @ApiResponse({ status: 404, description: 'ROOM_NOT_FOUND' })
  @ApiResponse({ status: 429, description: 'RATE_LIMITED' })
  lookupRoom(
    @Query() query: LookupRoomQueryDto,
    @Headers('authorization') authorization: string | string[] | undefined,
    @Req() req: Request,
  ) {
    const clientIp = req.ip || req.socket?.remoteAddress || 'unknown';
    return this.roomsService.lookupRoom(query.code, authorization, clientIp);
  }

  @Post()
  @UseGuards(JwtAuthGuard, UserOnlyGuard)
  @ApiBearerAuth()
  @ApiHeader({
    name: 'Idempotency-Key',
    required: false,
    description: 'Required when creating via { race_type, target, slots, accept_notice_version }',
  })
  @ApiOperation({ summary: 'Create a race room (signed-in users only)' })
  @ApiResponse({ status: 201, description: 'Room created with full state & host runner' })
  @ApiResponse({ status: 403, description: 'ACCOUNT_REQUIRED for guests' })
  @ApiResponse({ status: 409, description: 'ALREADY_IN_ROOM or IDEMPOTENCY_CONFLICT' })
  @ApiResponse({
    status: 422,
    description: 'NOTICE_REQUIRED, IDEMPOTENCY_KEY_REQUIRED, or VALIDATION_FAILED',
  })
  createRoom(
    @CurrentSubject() subject: RequestSubject,
    @Body() dto: CreateRoomDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.roomsService.createRoom(subject, dto, idempotencyKey);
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
  @ApiOperation({
    summary: 'Join a room by code or room_id (users, guests, or tokenless -> guest_token)',
  })
  @ApiResponse({ status: 200, description: 'Joined room state & runner info' })
  @ApiResponse({ status: 404, description: 'ROOM_NOT_FOUND' })
  @ApiResponse({
    status: 409,
    description: 'ROOM_FULL, ROOM_LOCKED, NAME_TAKEN, or ALREADY_IN_ROOM',
  })
  @ApiResponse({
    status: 422,
    description: 'NOTICE_REQUIRED, NOTICE_NOT_ACCEPTED, or VALIDATION_FAILED',
  })
  joinRoom(
    @Param('code') codeOrId: string,
    @Headers('authorization') authorization: string | string[] | undefined,
    @Body() dto: JoinRoomDto,
  ) {
    return this.roomsService.joinRoom(codeOrId, authorization, dto);
  }

  @Get(':id')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Get full room lobby/race state for reconnect or resume (members only)',
  })
  @ApiResponse({ status: 200, description: 'Room state, runners, mode notice, and server clock' })
  @ApiResponse({ status: 404, description: 'ROOM_NOT_FOUND / NOT_FOUND if not a member' })
  getRoom(@Param('id') id: string, @CurrentSubject() subject: RequestSubject) {
    return this.roomsService.getRoom(id, subject);
  }

  @Patch(':id')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Update room slots in lobby (host only)' })
  @ApiResponse({ status: 200, description: 'Room slots updated' })
  @ApiResponse({ status: 403, description: 'NOT_HOST' })
  @ApiResponse({ status: 409, description: 'SLOTS_TOO_LOW, SLOTS_BELOW_JOINED, or ROOM_LOCKED' })
  updateRoom(
    @Param('id') id: string,
    @CurrentSubject() subject: RequestSubject,
    @Body() dto: UpdateRoomDto,
  ) {
    return this.roomsService.updateRoom(id, subject, dto);
  }

  @Delete(':id/runners/:runner_id')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Remove a runner in lobby (host only, cannot remove self)' })
  @ApiResponse({ status: 200, description: 'Runner removed' })
  @ApiResponse({ status: 403, description: 'NOT_HOST' })
  @ApiResponse({ status: 422, description: 'CANNOT_REMOVE_SELF' })
  removeRunner(
    @Param('id') id: string,
    @Param('runner_id') runnerId: string,
    @CurrentSubject() subject: RequestSubject,
  ) {
    return this.roomsService.removeMember(id, runnerId, subject);
  }

  @Delete(':id/members/:member_id')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Remove a member in lobby (host only, not self; legacy alias)' })
  @ApiResponse({ status: 200, description: 'Member removed' })
  @ApiResponse({ status: 403, description: 'NOT_HOST' })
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
  @ApiOperation({
    summary:
      'Leave a room (idempotent; transfers host/closes empty lobby, or saves partial activity during live race)',
  })
  @ApiResponse({
    status: 200,
    description:
      'Left room (includes activity_id, partial_save_status, and retryable partial_save_error if partial save failed during a live race)',
  })
  leaveRoom(
    @Param('id') id: string,
    @CurrentSubject() subject: RequestSubject,
    @Body() dto?: LeaveRoomDto,
  ) {
    return this.roomsService.leaveRoom(id, subject, dto);
  }

  @Post(':id/start')
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiHeader({ name: 'Idempotency-Key', required: false })
  @ApiOperation({ summary: 'Start countdown (host only; idempotent once countdown has started)' })
  @ApiResponse({
    status: 200,
    description: 'Countdown started with start_at_ms / go_at & server_now_ms',
  })
  @ApiResponse({ status: 403, description: 'NOT_HOST' })
  @ApiResponse({ status: 409, description: 'ROOM_NOT_FULL or ROOM_ALREADY_STARTED' })
  startRoom(
    @Param('id') id: string,
    @CurrentSubject() subject: RequestSubject,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.roomsService.startRoom(id, subject, idempotencyKey);
  }

  @Post(':id/finish')
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiHeader({ name: 'Idempotency-Key', required: false })
  @ApiOperation({ summary: 'Record member finish (idempotent) and finalize room when ready' })
  @ApiResponse({
    status: 200,
    description: 'Member finish recorded with status (saving|finished), activity_id, results_ready',
  })
  @ApiResponse({ status: 409, description: 'ROOM_LOCKED or IDEMPOTENCY_CONFLICT' })
  finishRoom(
    @Param('id') id: string,
    @CurrentSubject() subject: RequestSubject,
    @Body() dto: FinishRoomDto,
    @Headers('idempotency-key') idempotencyKey?: string,
    @Headers('x-trace-id') traceId?: string,
  ) {
    return this.roomsService.finishMember(id, subject, dto, traceId ?? '', idempotencyKey);
  }

  @Get(':id/results')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Get race results (pending while running, ready when finished; members only)',
  })
  @ApiResponse({
    status: 200,
    description:
      'Race results with adjusted ranks, podium_ids, per-runner verification_state, original_rank, results_version, pending_verification_count, verified-only me.can_share, and me.can_appeal',
  })
  @ApiResponse({ status: 403, description: 'FORBIDDEN: Non-members cannot read results' })
  @ApiResponse({ status: 404, description: 'Room not found' })
  @ApiResponse({ status: 409, description: 'ROOM_NOT_FINISHED (race has not started yet)' })
  getResults(@Param('id') id: string, @CurrentSubject() subject: RequestSubject) {
    return this.roomsService.getResults(id, subject);
  }

  @Get(':id/paths')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Get downsampled live GPS paths for Pro users in live-mode rooms',
  })
  @ApiResponse({ status: 200, description: 'Downsampled runner paths' })
  @ApiResponse({
    status: 403,
    description:
      'PRO_REQUIRED (non-Pro), NOT_AVAILABLE (results_only room), or FORBIDDEN (non-member)',
  })
  @ApiResponse({ status: 404, description: 'Room not found' })
  @ApiResponse({ status: 429, description: 'RATE_LIMITED' })
  getPaths(@Param('id') id: string, @CurrentSubject() subject: RequestSubject) {
    return this.roomsService.getPaths(id, subject);
  }

  @Post(':id/rematch')
  @UseGuards(JwtAuthGuard, UserOnlyGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Create a new room with the same settings (host, finished room only)' })
  @ApiResponse({ status: 201, description: 'Rematch room created' })
  @ApiResponse({ status: 403, description: 'NOT_HOST / ACCOUNT_REQUIRED' })
  @ApiResponse({ status: 409, description: 'ROOM_LOCKED or ALREADY_IN_ROOM' })
  rematchRoom(@Param('id') id: string, @CurrentSubject() subject: RequestSubject) {
    return this.roomsService.rematchRoom(id, subject);
  }
}
