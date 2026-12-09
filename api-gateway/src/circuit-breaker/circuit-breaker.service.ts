import { Injectable } from '@nestjs/common';
import { AppConfig } from '../config/app.config';
import { UpstreamService } from '../config/route-table';

export type CircuitStateName = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

interface CircuitEntry {
  state: CircuitStateName;
  consecutiveFailures: number;
  openedAt: number;
  halfOpenInFlight: boolean;
}

@Injectable()
export class CircuitBreakerService {
  private readonly circuits = new Map<UpstreamService, CircuitEntry>();

  constructor(private readonly config: AppConfig) {}

  canExecute(upstream: UpstreamService, now = Date.now()): boolean {
    const entry = this.getOrCreate(upstream);

    if (entry.state === 'CLOSED') {
      return true;
    }

    if (entry.state === 'OPEN') {
      if (now - entry.openedAt >= this.config.cbResetTimeoutMs) {
        entry.state = 'HALF_OPEN';
        entry.halfOpenInFlight = true;
        return true;
      }
      return false;
    }

    // HALF_OPEN: allow only one probe at a time
    if (!entry.halfOpenInFlight) {
      entry.halfOpenInFlight = true;
      return true;
    }
    return false;
  }

  recordSuccess(upstream: UpstreamService): void {
    const entry = this.getOrCreate(upstream);
    entry.state = 'CLOSED';
    entry.consecutiveFailures = 0;
    entry.openedAt = 0;
    entry.halfOpenInFlight = false;
  }

  recordFailure(upstream: UpstreamService, now = Date.now()): void {
    const entry = this.getOrCreate(upstream);

    if (entry.state === 'HALF_OPEN') {
      entry.state = 'OPEN';
      entry.openedAt = now;
      entry.halfOpenInFlight = false;
      return;
    }

    entry.consecutiveFailures += 1;
    if (entry.consecutiveFailures >= this.config.cbFailureThreshold) {
      entry.state = 'OPEN';
      entry.openedAt = now;
      entry.halfOpenInFlight = false;
    }
  }

  getState(upstream: UpstreamService): CircuitStateName {
    return this.getOrCreate(upstream).state;
  }

  reset(upstream?: UpstreamService): void {
    if (upstream) {
      this.circuits.delete(upstream);
    } else {
      this.circuits.clear();
    }
  }

  private getOrCreate(upstream: UpstreamService): CircuitEntry {
    let entry = this.circuits.get(upstream);
    if (!entry) {
      entry = {
        state: 'CLOSED',
        consecutiveFailures: 0,
        openedAt: 0,
        halfOpenInFlight: false,
      };
      this.circuits.set(upstream, entry);
    }
    return entry;
  }
}
