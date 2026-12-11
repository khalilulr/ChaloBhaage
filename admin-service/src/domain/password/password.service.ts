import { Injectable } from '@nestjs/common';
import * as argon2 from 'argon2';
import { AppConfig } from '../../common/config/app.config';

export interface PasswordPolicyResult {
  valid: boolean;
  errors: string[];
}

@Injectable()
export class PasswordService {
  private readonly memoryCost: number;
  private readonly timeCost: number;
  private readonly parallelism: number;
  private dummyHashValue: string | null = null;

  constructor(private readonly config: AppConfig) {
    this.memoryCost = this.config.argon2MemoryCost;
    this.timeCost = this.config.argon2TimeCost;
    this.parallelism = this.config.argon2Parallelism;
  }

  async hash(password: string): Promise<string> {
    return argon2.hash(password, {
      type: argon2.argon2id,
      memoryCost: this.memoryCost,
      timeCost: this.timeCost,
      parallelism: this.parallelism,
    });
  }

  async verify(password: string, hash: string): Promise<boolean> {
    try {
      return await argon2.verify(hash, password);
    } catch {
      return false;
    }
  }

  validatePolicy(password: string): PasswordPolicyResult {
    const errors: string[] = [];
    if (!password || password.length < 8) {
      errors.push('Password must be at least 8 characters long');
    }
    if (password && password.length > 128) {
      errors.push('Password must be at most 128 characters long');
    }
    return {
      valid: errors.length === 0,
      errors,
    };
  }

  async dummyHash(): Promise<void> {
    if (!this.dummyHashValue) {
      this.dummyHashValue = await this.hash('dummy-password-for-timing-defense');
    } else {
      await this.verify('dummy-password-for-timing-defense', this.dummyHashValue);
    }
  }
}
