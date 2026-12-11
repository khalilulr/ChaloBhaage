import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';
import { CurrentSubject, RequestSubject } from '../../common/decorators/current-subject.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { UserOnlyGuard } from '../../common/guards/user-only.guard';
import { CreateShareDto, CreateShareResponseDto, ShareListResponseDto } from './dto/share.dto';
import { SharesService } from './shares.service';

@ApiTags('shares')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, UserOnlyGuard)
@Controller('shares')
export class SharesController {
  constructor(private readonly sharesService: SharesService) {}

  @Post()
  @ApiOperation({ summary: 'Create and render a share card for a verified run or finished race' })
  @ApiResponse({ status: 201, type: CreateShareResponseDto })
  @ApiResponse({ status: 401, description: 'UNAUTHENTICATED' })
  @ApiResponse({ status: 403, description: 'ACCOUNT_REQUIRED: Guests forbidden' })
  @ApiResponse({ status: 404, description: 'NOT_FOUND' })
  @ApiResponse({ status: 422, description: 'VALIDATION_FAILED or NOT_SHAREABLE' })
  @ApiResponse({ status: 502, description: 'RENDER_FAILED' })
  createShare(
    @CurrentSubject() subject: RequestSubject,
    @Body() dto: CreateShareDto,
  ): Promise<CreateShareResponseDto> {
    return this.sharesService.createShare(subject, dto);
  }

  @Get()
  @ApiOperation({ summary: 'List active share cards owned by the caller' })
  @ApiResponse({ status: 200, type: ShareListResponseDto })
  @ApiResponse({ status: 401, description: 'UNAUTHENTICATED' })
  @ApiResponse({ status: 403, description: 'ACCOUNT_REQUIRED: Guests forbidden' })
  listOwnShares(@CurrentSubject() subject: RequestSubject): Promise<ShareListResponseDto> {
    return this.sharesService.listOwnShares(subject);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Revoke a share card and delete its stored PNG (idempotent)' })
  @ApiParam({ name: 'id', example: 'sh_01JDP9X8T3M4K7V6Q2W5N1Z8YR' })
  @ApiResponse({ status: 204, description: 'Revoked (or already revoked)' })
  @ApiResponse({ status: 401, description: 'UNAUTHENTICATED' })
  @ApiResponse({ status: 403, description: 'ACCOUNT_REQUIRED: Guests forbidden' })
  @ApiResponse({ status: 404, description: 'NOT_FOUND' })
  async revokeShare(
    @Param('id') id: string,
    @CurrentSubject() subject: RequestSubject,
  ): Promise<void> {
    await this.sharesService.revokeShare(id, subject);
  }
}
