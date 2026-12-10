import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { CurrentSubject, RequestSubject } from '../../common/decorators/current-subject.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RegisteredUserGuard } from '../../common/guards/registered-user.guard';
import { SkipLevelsDto } from './dto/levels.dto';
import { LevelsService } from './levels.service';
import { SkipService } from './skip.service';

@ApiTags('levels')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RegisteredUserGuard)
@Controller('levels')
export class LevelsController {
  constructor(
    private readonly levelsService: LevelsService,
    private readonly skipService: SkipService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'List progression levels, states, and skip eligibility' })
  @ApiResponse({ status: 200 })
  @ApiResponse({ status: 403, description: 'ACCOUNT_REQUIRED' })
  @ApiResponse({ status: 503, description: 'SERVICE_UNAVAILABLE' })
  async getLevels(@CurrentSubject() subject: RequestSubject) {
    return this.levelsService.getLevelsView(subject.sub);
  }

  @Post('skip')
  @HttpCode(HttpStatus.OK)
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiOperation({ summary: 'Skip one or more levels by spending coins via wallet saga' })
  @ApiResponse({ status: 200 })
  @ApiResponse({ status: 402, description: 'INSUFFICIENT_COINS' })
  @ApiResponse({
    status: 403,
    description: 'SKIP_ABOVE_CEILING | PREMIUM_REQUIRED | LEVELS_BLOCKED | ACCOUNT_REQUIRED',
  })
  @ApiResponse({ status: 409, description: 'LEVEL_MISMATCH | IDEMPOTENCY_CONFLICT' })
  @ApiResponse({
    status: 422,
    description: 'MAX_SKIP_EXCEEDED | IDEMPOTENCY_KEY_REQUIRED | VALIDATION_FAILED',
  })
  @ApiResponse({ status: 503, description: 'SERVICE_UNAVAILABLE' })
  async skipLevels(
    @CurrentSubject() subject: RequestSubject,
    @Body() dto: SkipLevelsDto,
    @Headers('idempotency-key') idempotencyKey?: string,
    @Headers('x-trace-id') traceId?: string,
  ) {
    return this.skipService.skipLevels({
      userId: subject.sub,
      fromLevel: dto.from_level,
      levels: dto.levels,
      idempotencyKey: idempotencyKey ?? '',
      traceId,
    });
  }
}
