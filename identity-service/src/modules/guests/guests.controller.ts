import { Body, Controller, Headers, Post, Req, Res, UseInterceptors } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Request, Response } from 'express';
import { GuestsService } from './guests.service';
import { CreateGuestDto } from './dto/create-guest.dto';
import { EnvelopeInterceptor } from '../../common/interceptors/envelope.interceptor';
import { hashRequest, IDEMPOTENCY_KEY_HEADER } from '../../domain/idempotency/idempotency.helper';

@ApiTags('Guests')
@Controller('guests')
@UseInterceptors(EnvelopeInterceptor)
export class GuestsController {
  constructor(private readonly guestsService: GuestsService) {}

  @Post()
  @ApiOperation({
    summary: 'Create or reuse a guest account on first app launch',
    description:
      'Creates a new guest profile or reuses an existing active one for the same device_id. Returns JWT access token and refresh token.',
  })
  @ApiResponse({ status: 201, description: 'New guest created' })
  @ApiResponse({ status: 200, description: 'Existing active guest reused with fresh tokens' })
  async createGuest(
    @Body() dto: CreateGuestDto,
    @Headers(IDEMPOTENCY_KEY_HEADER) idempotencyKey: string | undefined,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const requestHash = idempotencyKey ? hashRequest(dto) : undefined;
    const result = await this.guestsService.createOrReuse(
      dto.device_id,
      idempotencyKey,
      requestHash,
    );
    res.status(result.statusCode);
    return result.data;
  }
}
