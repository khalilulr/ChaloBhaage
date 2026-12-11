import { Reflector } from '@nestjs/core';
import { ADMIN_ROLES_KEY } from '../../common/decorators/admin-roles.decorator';
import { AdminNotificationsController } from './admin-notifications.controller';
import { DevicesController } from './devices.controller';
import { NotificationPrefsController } from './notification-prefs.controller';
import { NotificationsService } from './notifications.service';

describe('Notification Controllers (unit)', () => {
  it('DevicesController masks token in register response and delegates delete', async () => {
    const mockService = {
      registerDeviceToken: jest.fn(
        async (subjectId: string, platform: 'ios' | 'android', token: string) => ({
          id: 'dt_1',
          subject_id: subjectId,
          platform,
          token,
          disabled_at: null,
        }),
      ),
      removeDeviceToken: jest.fn(async () => ({ deleted: true })),
    } as unknown as NotificationsService;

    const controller = new DevicesController(mockService);
    const fullToken = 'fcm_raw_token_should_not_return_9876';
    const reg = await controller.registerDevice(
      { sub: 'gst_1', sub_type: 'guest', premium: false },
      { platform: 'android', token: fullToken },
    );
    expect(reg).toEqual({
      id: 'dt_1',
      subject_id: 'gst_1',
      platform: 'android',
      token_masked: '***9876',
      registered: true,
    });
    expect(JSON.stringify(reg)).not.toContain(fullToken);

    await controller.removeDevice({ sub: 'gst_1', sub_type: 'guest', premium: false }, fullToken);
    expect(mockService.removeDeviceToken).toHaveBeenCalledWith('gst_1', fullToken);
  });

  it('NotificationPrefsController gets and updates prefs for guest and user', async () => {
    const mockService = {
      getPrefs: jest.fn(async (sub: string) => ({ subject_id: sub, push_enabled: true })),
      setPrefs: jest.fn(async (sub: string, pushEnabled: boolean) => ({
        subject_id: sub,
        push_enabled: pushEnabled,
      })),
    } as unknown as NotificationsService;

    const controller = new NotificationPrefsController(mockService);
    expect(await controller.getPrefs({ sub: 'gst_1', sub_type: 'guest', premium: false })).toEqual({
      subject_id: 'gst_1',
      push_enabled: true,
    });
    expect(
      await controller.updatePrefs(
        { sub: 'usr_1', sub_type: 'user', premium: true },
        { push_enabled: false },
      ),
    ).toEqual({ subject_id: 'usr_1', push_enabled: false });
  });

  it('AdminNotificationsController requires super_admin and queues admin_test without returning tokens', async () => {
    const reflector = new Reflector();
    const roles = reflector.get<string[]>(ADMIN_ROLES_KEY, AdminNotificationsController);
    expect(roles).toEqual(['super_admin']);

    const mockService = {
      enqueueAdminTest: jest.fn(async (input: { subject_id: string }) => ({
        notification_id: 'ntf_admin_1',
        subject_id: input.subject_id,
        kind: 'admin_test',
        state: 'queued',
      })),
    } as unknown as NotificationsService;

    const controller = new AdminNotificationsController(mockService);
    const res = await controller.sendTestNotification(
      { subject_id: 'usr_1', title: 'Hello', body: 'World' },
      { adminActor: { admin_id: 'adm_1', role: 'super_admin' } },
    );
    expect(res).toEqual({
      notification_id: 'ntf_admin_1',
      subject_id: 'usr_1',
      kind: 'admin_test',
      state: 'queued',
    });
    expect(mockService.enqueueAdminTest).toHaveBeenCalledWith({
      subject_id: 'usr_1',
      title: 'Hello',
      body: 'World',
      admin_id: 'adm_1',
    });
  });
});
