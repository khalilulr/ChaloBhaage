import { Injectable } from '@nestjs/common';

export const GOOGLE_HTTP_CLIENT = Symbol('GOOGLE_HTTP_CLIENT');

export interface GoogleHttpRequest {
  method: 'GET' | 'POST';
  url: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs: number;
}

export interface GoogleHttpResponse {
  status: number;
  body: string;
}

export interface GoogleHttpClient {
  request(req: GoogleHttpRequest): Promise<GoogleHttpResponse>;
}

export class GoogleHttpTimeoutError extends Error {
  constructor(message = 'HTTP request timed out.') {
    super(message);
    this.name = 'GoogleHttpTimeoutError';
  }
}

export class GoogleHttpNetworkError extends Error {
  constructor(message = 'HTTP network error.') {
    super(message);
    this.name = 'GoogleHttpNetworkError';
  }
}

@Injectable()
export class FetchGoogleHttpClient implements GoogleHttpClient {
  async request(req: GoogleHttpRequest): Promise<GoogleHttpResponse> {
    try {
      const response = await fetch(req.url, {
        method: req.method,
        headers: req.headers,
        body: req.body,
        signal: AbortSignal.timeout(req.timeoutMs),
      });
      const body = await response.text();
      return { status: response.status, body };
    } catch (err) {
      if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
        throw new GoogleHttpTimeoutError('Google Play HTTP request timed out.');
      }
      throw new GoogleHttpNetworkError(err instanceof Error ? err.message : 'Network error');
    }
  }
}
