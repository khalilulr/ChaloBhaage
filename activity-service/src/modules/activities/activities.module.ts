import { Module } from '@nestjs/common';
import { AppConfigModule } from '../../common/config/app-config.module';
import { InternalTokenGuard } from '../../common/guards/internal-token.guard';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RepositoriesModule } from '../../repositories/repositories.module';
import { TracksModule } from '../tracks/tracks.module';
import { ActivitiesController } from './activities.controller';
import { ActivityConfigService } from './activity-config.service';
import { ActivityPersistenceService } from './activity-persistence.service';
import { ActivityQueryService } from './activity-query.service';
import { ActivityUploadService } from './activity-upload.service';
import { COIN_ESTIMATOR, StubCoinEstimator } from './coin-estimator';
import { InternalActivitiesController } from './internal-activities.controller';
import { RoomWindowClient } from './room-window.client';
import { UploadBodyInterceptor } from './upload-body.interceptor';

@Module({
  imports: [AppConfigModule, RepositoriesModule, TracksModule],
  controllers: [ActivitiesController, InternalActivitiesController],
  providers: [
    JwtAuthGuard,
    InternalTokenGuard,
    UploadBodyInterceptor,
    {
      provide: COIN_ESTIMATOR,
      useClass: StubCoinEstimator,
    },
    ActivityConfigService,
    ActivityPersistenceService,
    ActivityUploadService,
    ActivityQueryService,
    RoomWindowClient,
  ],
  exports: [
    ActivityConfigService,
    ActivityPersistenceService,
    ActivityQueryService,
    COIN_ESTIMATOR,
  ],
})
export class ActivitiesModule {}
