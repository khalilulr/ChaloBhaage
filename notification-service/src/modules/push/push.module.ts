import { Module } from '@nestjs/common';
import { AppConfig } from '../../common/config/app.config';
import { FcmPushProvider } from './fcm-push.provider';
import { LogPushProvider } from './log-push.provider';
import { PUSH_PROVIDER, PushProvider } from './push-provider.interface';

@Module({
  providers: [
    LogPushProvider,
    {
      provide: PUSH_PROVIDER,
      inject: [AppConfig, LogPushProvider],
      useFactory: (config: AppConfig, logProvider: LogPushProvider): PushProvider => {
        if (config.pushMode === 'fcm') {
          const sa = config.fcmServiceAccount;
          if (!sa) {
            throw new Error('FCM_SERVICE_ACCOUNT_JSON is required when PUSH_MODE=fcm.');
          }
          return new FcmPushProvider(sa);
        }
        return logProvider;
      },
    },
  ],
  exports: [PUSH_PROVIDER],
})
export class PushModule {}
