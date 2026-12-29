import { Controller, Get, Ip, Param, Req, Res } from '@nestjs/common';
import { ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Request, Response } from 'express';
import { SharesService } from './shares.service';

@ApiTags('public-shares')
@Controller('s')
export class PublicSharesController {
  constructor(private readonly sharesService: SharesService) {}

  @Get(':token')
  @ApiOperation({
    summary:
      'Public HTML page with Open Graph tags and card image (or neutral 410/404 when unavailable)',
  })
  @ApiParam({ name: 'token', example: 'AbCdEf1234' })
  @ApiResponse({ status: 200, description: 'Active HTML share page' })
  @ApiResponse({ status: 404, description: 'Unknown token (neutral unavailable page + noindex)' })
  @ApiResponse({
    status: 410,
    description: 'Revoked, expired, or disabled share card (neutral unavailable page + noindex)',
  })
  @ApiResponse({ status: 429, description: 'RATE_LIMITED' })
  async getPublicPage(
    @Param('token') token: string,
    @Req() req: Request,
    @Ip() ip: string,
    @Res() res: Response,
  ): Promise<void> {
    const clientIp = resolveClientIp(req, ip);
    const result = await this.sharesService.lookupPublicSharePage(token, clientIp);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');

    if (result.state === 'active') {
      res.setHeader('Cache-Control', 'public, no-cache, must-revalidate');
      res.status(200).send(result.html);
      return;
    }

    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    res.status(result.status).send(result.html);
  }

  @Get(':token/image.png')
  @ApiOperation({ summary: 'Public PNG card image stream' })
  @ApiParam({ name: 'token', example: 'AbCdEf1234' })
  @ApiResponse({ status: 200, description: 'PNG image binary' })
  @ApiResponse({ status: 404, description: 'Unknown token' })
  @ApiResponse({ status: 410, description: 'Revoked, expired, or disabled share card' })
  async getPublicImage(
    @Param('token') token: string,
    @Req() req: Request,
    @Ip() ip: string,
    @Res() res: Response,
  ): Promise<void> {
    const clientIp = resolveClientIp(req, ip);
    const result = await this.sharesService.lookupPublicShareImageStream(token, clientIp);

    if (result.state !== 'active') {
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('X-Robots-Tag', 'noindex, nofollow');
      res.status(result.status).json({
        data: null,
        error: {
          code: result.state === 'gone' ? 'GONE' : 'NOT_FOUND',
          message: 'This share card is no longer available.',
          details: null,
          trace_id: '',
        },
      });
      return;
    }

    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'public, no-cache, must-revalidate');
    result.stream.on('error', () => {
      if (!res.headersSent) {
        res.setHeader('Cache-Control', 'private, no-store');
        res.status(503).json({
          data: null,
          error: {
            code: 'STORAGE_UNAVAILABLE',
            message: 'Failed streaming card image.',
            details: null,
            trace_id: '',
          },
        });
      } else {
        res.destroy();
      }
    });
    result.stream.pipe(res);
  }
}

function resolveClientIp(req: Request, fallbackIp: string): string {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim().length > 0) {
    return fwd.split(',')[0].trim();
  }
  return fallbackIp || req.ip || 'unknown';
}
