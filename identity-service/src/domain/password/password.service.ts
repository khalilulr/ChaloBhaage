import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as argon2 from 'argon2';

export interface PasswordPolicyResult {
  valid: boolean;
  errors: string[];
}

@Injectable()
export class PasswordService {
  private memoryCost: number;
  private timeCost: number;
  private parallelism: number;
  private dummyHashValue: string | null = null;

  constructor(private readonly config: ConfigService) {
    this.memoryCost = this.config.get<number>('app.argon2.memoryCost', 65536);
    this.timeCost = this.config.get<number>('app.argon2.timeCost', 3);
    this.parallelism = this.config.get<number>('app.argon2.parallelism', 4);
  }

  /**
   * Hashes password using Argon2id.
   */
  async hash(password: string): Promise<string> {
    return argon2.hash(password, {
      type: argon2.argon2id,
      memoryCost: this.memoryCost,
      timeCost: this.timeCost,
      parallelism: this.parallelism,
    });
  }

  /**
   * Verifies password against hash using Argon2id.
   */
  async verify(password: string, hash: string): Promise<boolean> {
    try {
      return await argon2.verify(hash, password);
    } catch {
      return false;
    }
  }

  /**
   * Validates password rules: 8 to 128 characters.
   */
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

  /**
   * Runs a dummy hash to prevent timing attacks when an email does not exist.
   */
  async dummyHash(): Promise<void> {
    if (!this.dummyHashValue) {
      // Pre-generate a dummy hash once or compute fresh
      this.dummyHashValue = await this.hash('dummy-password-for-timing-defense');
    } else {
      await this.verify('dummy-password-for-timing-defense', this.dummyHashValue);
    }
  }
}
