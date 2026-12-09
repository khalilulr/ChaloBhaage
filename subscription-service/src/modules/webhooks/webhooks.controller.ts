import { Body, Controller, Headers, HttpCode, HttpStatus, Post } from '@nestjs/common';
import { ApiBody, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AppConfig } from '../../common/config/app.config';
import { AppException } from '../../common/errors/app.exception';
import { constantTimeTokenMatch } from '../../common/guards/internal-token.guard';
import { WebhooksService } from './webhooks.service';

@ApiTags('webhooks')
@Controller('webhooks')
export class WebhooksController {
  constructor(
    private readonly config: AppConfig,
    private readonly webhooksService: WebhooksService,
  ) {}

  @Post('google')
  @HttpCode(HttpStatus.OK)
  @ApiHeader({ name: 'X-Webhook-Secret', required: true })
  @ApiBody({ schema: { type: 'object', additionalProperties: true } })
  @ApiOperation({ summary: 'Handle Google Play Real-time Developer Notification webhook' })
  async handleGoogle(
    @Body() body: Record<string, unknown>,
    @Headers('x-webhook-secret') webhookSecretHeader?: string,
    @Headers('x-trace-id') traceId?: string,
  ) {
    const expected = this.config.webhookSecret;
    const provided = typeof webhookSecretHeader === 'string' ? webhookSecretHeader : '';

    if (!expected || !provided || !constantTimeTokenMatch(provided, expected)) {
      throw AppException.unauthenticated('Missing or invalid X-Webhook-Secret.');
    }

    return this.webhooksService.handleGoogleWebhook(body, traceId);
  }

  @Post('apple')
  @ApiOperation({ summary: 'Apple App Store Server Notification webhook (not implemented)' })
  async handleApple() {
    throw AppException.notImplemented('Apple App Store webhook is not implemented.');
  }
}
