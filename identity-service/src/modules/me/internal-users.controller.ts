import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { IsArray, IsBoolean, IsString } from 'class-validator';
import { InternalTokenGuard } from '../../common/guards/internal-token.guard';
import { EnvelopeInterceptor } from '../../common/interceptors/envelope.interceptor';
import { MeService } from './me.service';

class LookupUsersDto {
  @IsArray()
  @IsString({ each: true })
  ids!: string[];
}

class InternalAreaConsentDto {
  @IsBoolean()
  consent_area_ranks!: boolean;
}

@ApiExcludeController()
@UseGuards(InternalTokenGuard)
@UseInterceptors(EnvelopeInterceptor)
@Controller('internal/users')
export class InternalUsersController {
  constructor(private readonly meService: MeService) {}

  @Post('lookup')
  async lookupUsers(@Body() dto: LookupUsersDto) {
    const users = await this.meService.getPublicProfilesByIds(dto.ids);
    return { users };
  }

  @Get(':id')
  async getPublicUser(@Param('id') id: string) {
    const users = await this.meService.getPublicProfilesByIds([id]);
    return { user: users[0] ?? null };
  }

  @Patch(':id/area-consent')
  async updateAreaConsent(@Param('id') id: string, @Body() dto: InternalAreaConsentDto) {
    const user = await this.meService.updateAreaConsentInternal(id, dto.consent_area_ranks);
    return { user };
  }
}
