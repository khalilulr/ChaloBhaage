import { Readable } from 'stream';
import { S3Client } from '@aws-sdk/client-s3';
import { AppConfig } from '../../common/config/app.config';
import {
  buildCardImageKey,
  StorageObjectNotFoundError,
  StorageUnavailableError,
} from './card-storage.interface';
import { S3CardStorage } from './s3-card.storage';

describe('S3CardStorage', () => {
  const mockConfig = {
    s3Endpoint: 'http://localhost:9000',
    s3Region: 'us-east-1',
    s3Bucket: 'chalobhaage-cards',
    s3AccessKey: 'minioadmin',
    s3SecretKey: 'minioadmin',
    s3TimeoutMs: 1000,
  } as AppConfig;

  it('builds deterministic card image keys', () => {
    const key = buildCardImageKey('sh_01ABC', new Date('2026-12-10T00:00:00.000Z'));
    expect(key).toBe('cards/2026/12/sh_01ABC.png');
  });

  it('puts, streams, and deletes PNG objects via S3Client', async () => {
    const send = jest
      .fn()
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ Body: Readable.from([Buffer.from('png-bytes')]) })
      .mockResolvedValueOnce({});

    const storage = S3CardStorage.withClient(mockConfig, {
      send,
      destroy: jest.fn(),
    } as unknown as S3Client);
    await storage.put('cards/2026/12/sh_1.png', Buffer.from('png-bytes'));
    const stream = await storage.getStream('cards/2026/12/sh_1.png');
    expect(stream).toBeInstanceOf(Readable);
    await storage.delete('cards/2026/12/sh_1.png');

    expect(send).toHaveBeenCalledTimes(3);
  });

  it('throws StorageObjectNotFoundError on NoSuchKey without retrying', async () => {
    const notFoundErr = Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' });
    const send = jest.fn().mockRejectedValue(notFoundErr);
    const storage = S3CardStorage.withClient(mockConfig, {
      send,
      destroy: jest.fn(),
    } as unknown as S3Client);

    await expect(storage.getStream('cards/missing.png')).rejects.toThrow(
      StorageObjectNotFoundError,
    );
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('throws StorageUnavailableError after bounded retries on transient S3 failure', async () => {
    const send = jest.fn().mockRejectedValue(new Error('ECONNREFUSED'));
    const storage = S3CardStorage.withClient(mockConfig, {
      send,
      destroy: jest.fn(),
    } as unknown as S3Client);

    await expect(storage.put('cards/fail.png', Buffer.from('x'))).rejects.toThrow(
      StorageUnavailableError,
    );
    expect(send).toHaveBeenCalledTimes(3);
  });
});
