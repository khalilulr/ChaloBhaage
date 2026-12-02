import { Module } from '@nestjs/common';
import { AppConfigModule } from '../../common/config/app-config.module';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RepositoriesModule } from '../../repositories/repositories.module';
import { TracksModule } from '../tracks/tracks.module';
import { ActivitiesController } from './activities.controller';
import { ActivityPersistenceService } from './activity-persistence.service';
import { ActivityUploadService } from './activity-upload.service';
import { COIN_ESTIMATOR, StubCoinEstimator } from './coin-estimator';
import { UploadBodyInterceptor } from './upload-body.interceptor';

@Module({
  imports: [AppConfigModule, RepositoriesModule, TracksModule],
  controllers: [ActivitiesController],
  providers: [
    JwtAuthGuard,
    UploadBodyInterceptor,
    {
      provide: COIN_ESTIMATOR,
      useClass: StubCoinEstimator,
    },
    ActivityPersistenceService,
    ActivityUploadService,
  ],
  exports: [ActivityPersistenceService, COIN_ESTIMATOR],
})
export class ActivitiesModule {}
