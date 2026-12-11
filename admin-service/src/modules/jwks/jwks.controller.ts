import { Controller, Get } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { TokenService } from '../../domain/token/token.service';

@ApiTags('JWKS')
@Controller('.well-known')
export class JwksController {
  constructor(private readonly tokenService: TokenService) {}

  @Get('jwks.json')
  @ApiOperation({ summary: 'Public JSON Web Key Set (JWKS) for admin RS256 tokens' })
  @ApiResponse({ status: 200, description: 'Public JWKS payload' })
  async getJwks() {
    return this.tokenService.getJwks();
  }
}
