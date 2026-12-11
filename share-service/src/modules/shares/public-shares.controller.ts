import { Controller, Get, Param, Res } from '@nestjs/common';
import { ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Response } from 'express';
import { SharesService } from './shares.service';

@ApiTags('public-shares')
@Controller('s')
export class PublicSharesController {
  constructor(private readonly sharesService: SharesService) {}

  @Get(':token')
  @ApiOperation({ summary: 'Public HTML page with Open Graph tags and card image' })
  @ApiParam({ name: 'token', example: 'AbCdEf1234' })
  @ApiResponse({ status: 200, description: 'HTML share page' })
  @ApiResponse({ status: 404, description: 'NOT_FOUND (unknown or revoked)' })
  async getPublicPage(@Param('token') token: string, @Res() res: Response): Promise<void> {
    try {
      const { html } = await this.sharesService.getPublicSharePage(token);
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'public, max-age=60');
      res.status(200).send(html);
    } catch (err) {
      res.setHeader('Cache-Control', 'private, no-store');
      throw err;
    }
  }

  @Get(':token/image.png')
  @ApiOperation({ summary: 'Public PNG card image stream' })
  @ApiParam({ name: 'token', example: 'AbCdEf1234' })
  @ApiResponse({ status: 200, description: 'PNG image binary' })
  @ApiResponse({ status: 404, description: 'NOT_FOUND (unknown or revoked)' })
  async getPublicImage(@Param('token') token: string, @Res() res: Response): Promise<void> {
    let stream;
    try {
      ({ stream } = await this.sharesService.getPublicShareImageStream(token));
    } catch (err) {
      res.setHeader('Cache-Control', 'private, no-store');
      throw err;
    }

    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'public, max-age=300');
    stream.on('error', () => {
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
    stream.pipe(res);
  }
}
