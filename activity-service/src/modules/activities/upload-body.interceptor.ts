import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { Request, Response } from 'express';
import { Observable } from 'rxjs';
import * as zlib from 'zlib';
import { AppConfig } from '../../common/config/app.config';
import { AppException } from '../../common/errors/app.exception';

export interface UploadBodyMeta {
  compressedBytes: number;
  uncompressedBytes: number;
}

export interface UploadRequest extends Request {
  uploadMeta?: UploadBodyMeta;
}

/**
 * Route-scoped body interceptor for POST /v1/activities.
 * Runs after JwtAuthGuard so unauthenticated requests never decompress bodies.
 * Order: Content-Type (415) -> Content-Encoding (415) -> compressed size cap (413)
 * -> streaming gunzip with hard uncompressed byte cap (413) -> JSON parse (400).
 */
@Injectable()
export class UploadBodyInterceptor implements NestInterceptor {
  constructor(private readonly config: AppConfig) {}

  async intercept(context: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    const http = context.switchToHttp();
    const req = http.getRequest<UploadRequest>();
    const res = http.getResponse<Response>();

    const rawContentType = req.headers['content-type'];
    const mediaType =
      typeof rawContentType === 'string' ? rawContentType.split(';')[0]?.trim().toLowerCase() : '';
    if (mediaType !== 'application/json') {
      throw AppException.unsupportedMedia('Content-Type must be application/json.');
    }

    const rawEncoding = req.headers['content-encoding'];
    const encoding = normalizeEncoding(rawEncoding);
    if (encoding !== '' && encoding !== 'identity' && encoding !== 'gzip') {
      throw AppException.unsupportedMedia('Content-Encoding must be absent or gzip.');
    }

    const maxCompressed = this.config.maxBodyBytes;
    const maxUncompressed = this.config.maxUncompressedBytes;

    const rawContentLength = req.headers['content-length'];
    if (typeof rawContentLength === 'string') {
      const declaredLength = Number(rawContentLength);
      if (Number.isFinite(declaredLength) && declaredLength > maxCompressed) {
        // Discard modest over-limit bodies before replying so the HTTP client receives 413 instead of ECONNRESET
        if (declaredLength <= maxCompressed * 4) {
          await discardRemainingStream(req, maxCompressed * 4);
        } else {
          res.setHeader('Connection', 'close');
        }
        throw AppException.trackTooLarge(maxCompressed);
      }
    }

    const { body, compressedBytes, uncompressedBytes } = await readAndDecodeJsonStream(
      req,
      res,
      encoding === 'gzip',
      maxCompressed,
      maxUncompressed,
    );

    req.body = body;
    req.uploadMeta = { compressedBytes, uncompressedBytes };

    return next.handle();
  }
}

function normalizeEncoding(header: string | string[] | undefined): string {
  if (header === undefined) return '';
  if (Array.isArray(header)) {
    if (header.length === 0) return '';
    if (header.length > 1) return header.join(',');
    return header[0].trim().toLowerCase();
  }
  return header.trim().toLowerCase();
}

function discardRemainingStream(req: Request, maxDiscardBytes: number): Promise<void> {
  return new Promise((resolve) => {
    if (req.readableEnded) {
      resolve();
      return;
    }
    let discarded = 0;
    const done = () => {
      req.removeListener('data', onData);
      req.removeListener('end', done);
      req.removeListener('error', done);
      req.removeListener('close', done);
      resolve();
    };
    const onData = (chunk: Buffer) => {
      discarded += chunk.length;
      if (discarded > maxDiscardBytes) {
        req.pause();
        done();
      }
    };
    req.on('data', onData);
    req.once('end', done);
    req.once('error', done);
    req.once('close', done);
    req.resume();
  });
}

function readAndDecodeJsonStream(
  req: Request,
  res: Response,
  isGzip: boolean,
  maxCompressed: number,
  maxUncompressed: number,
): Promise<{ body: Record<string, unknown>; compressedBytes: number; uncompressedBytes: number }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let drainingForError = false;
    let compressedBytes = 0;
    let uncompressedBytes = 0;
    const chunks: Buffer[] = [];
    const gunzip = isGzip ? zlib.createGunzip() : null;
    const maxDrainBytes = maxCompressed * 4;

    const cleanup = () => {
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onReqError);
      req.removeListener('aborted', onAborted);
      if (gunzip) {
        gunzip.removeListener('data', onDecompressedChunk);
        gunzip.removeListener('end', onDecompressedEnd);
        gunzip.removeListener('error', onGunzipError);
        gunzip.removeListener('drain', onGunzipDrain);
      }
    };

    const failNow = (err: Error, closeConn = false) => {
      if (settled) return;
      settled = true;
      req.pause();
      cleanup();
      chunks.length = 0;
      if (gunzip && !gunzip.destroyed) {
        gunzip.destroy();
      }
      if (closeConn) {
        res.setHeader('Connection', 'close');
      }
      reject(err);
    };

    const failAfterDrain = (err: Error) => {
      if (settled || drainingForError) return;
      drainingForError = true;
      chunks.length = 0;
      if (gunzip) {
        gunzip.removeAllListeners();
        if (!gunzip.destroyed) {
          gunzip.destroy();
        }
      }
      if (req.readableEnded) {
        failNow(err);
        return;
      }
      const finishDrain = () => failNow(err);
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      const onDrainData = (chunk: Buffer) => {
        compressedBytes += chunk.length;
        if (compressedBytes > maxDrainBytes) {
          req.removeListener('data', onDrainData);
          req.removeListener('end', finishDrain);
          failNow(err, true);
        }
      };
      req.on('data', onDrainData);
      req.once('end', () => {
        req.removeListener('data', onDrainData);
        finishDrain();
      });
      req.resume();
    };

    const finishWithBytes = (rawBuffer: Buffer) => {
      if (settled) return;
      settled = true;
      cleanup();
      chunks.length = 0;
      try {
        const parsed: unknown = JSON.parse(rawBuffer.toString('utf-8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(AppException.badRequest('Request body must be a JSON object.'));
          return;
        }
        resolve({
          body: parsed as Record<string, unknown>,
          compressedBytes,
          uncompressedBytes,
        });
      } catch {
        reject(AppException.badRequest('Invalid JSON request body.'));
      }
    };

    const onData = (chunk: Buffer) => {
      if (settled || drainingForError) return;
      compressedBytes += chunk.length;
      if (compressedBytes > maxCompressed) {
        failAfterDrain(AppException.trackTooLarge(maxCompressed));
        return;
      }

      if (gunzip) {
        const canContinue = gunzip.write(chunk);
        if (!canContinue && !settled && !drainingForError) {
          req.pause();
        }
      } else {
        uncompressedBytes += chunk.length;
        if (uncompressedBytes > maxUncompressed) {
          failAfterDrain(AppException.trackTooLarge(maxUncompressed));
          return;
        }
        chunks.push(chunk);
      }
    };

    const onEnd = () => {
      if (settled || drainingForError) return;
      if (gunzip) {
        gunzip.end();
      } else {
        finishWithBytes(Buffer.concat(chunks, uncompressedBytes));
      }
    };

    const onReqError = () => {
      failNow(AppException.badRequest('Malformed request stream.'));
    };

    const onAborted = () => {
      failNow(AppException.badRequest('Request stream was aborted.'));
    };

    const onGunzipDrain = () => {
      if (!settled && !drainingForError) {
        req.resume();
      }
    };

    const onDecompressedChunk = (chunk: Buffer) => {
      if (settled || drainingForError) return;
      uncompressedBytes += chunk.length;
      if (uncompressedBytes > maxUncompressed) {
        failAfterDrain(AppException.trackTooLarge(maxUncompressed));
        return;
      }
      chunks.push(chunk);
    };

    const onDecompressedEnd = () => {
      finishWithBytes(Buffer.concat(chunks, uncompressedBytes));
    };

    const onGunzipError = () => {
      failAfterDrain(AppException.badRequest('Invalid gzip payload.'));
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onReqError);
    req.on('aborted', onAborted);

    if (gunzip) {
      gunzip.on('drain', onGunzipDrain);
      gunzip.on('data', onDecompressedChunk);
      gunzip.on('end', onDecompressedEnd);
      gunzip.on('error', onGunzipError);
    }
  });
}
