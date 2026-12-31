/**
 * Persistent scrypt-backed remote access passcode store (`<configDir>/remote-auth.json`, `0o600`).
 * Serializes mutations through `p-queue` so concurrent initial setup requests cannot race.
 */

import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { statSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import PQueue from "p-queue";
import { toIsoTimestampUtc } from "@anyscreendive/protocol";
import { writeJsonAtomic } from "../shared/utils.ts";

export const REMOTE_AUTH_FILENAME = "remote-auth.json";
export const MIN_PASSWORD_LENGTH = 6;
export const MAX_PASSWORD_LENGTH = 256;

const SCRYPT_KEY_LENGTH = 64;
const SALT_BYTES = 16;

export type PasswordStoreErrorCode =
  | "INVALID_PASSWORD"
  | "PASSWORD_ALREADY_SET"
  | "PASSWORD_NOT_SET"
  | "WRONG_CURRENT_PASSWORD";

export class PasswordStoreError extends Error {
  readonly code: PasswordStoreErrorCode;

  constructor(code: PasswordStoreErrorCode, message: string) {
    super(message);
    this.name = "PasswordStoreError";
    this.code = code;
  }
}

interface StoredPasswordRecord {
  readonly version: 1;
  readonly algorithm: "scrypt";
  readonly saltHex: string;
  readonly hashHex: string;
  readonly updatedAt: string;
}

export interface PasswordStoreOptions {
  /** Override target JSON path directly (defaults to `<configDir>/remote-auth.json`). */
  readonly filePath?: string;
}

function deriveScrypt(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCallback(password, salt, SCRYPT_KEY_LENGTH, (err, derivedKey) => {
      if (err) reject(err);
      else resolve(derivedKey);
    });
  });
}

function validatePassword(password: string): void {
  if (typeof password !== "string" || password.length < MIN_PASSWORD_LENGTH) {
    throw new PasswordStoreError(
      "INVALID_PASSWORD",
      `Passcode must be at least ${MIN_PASSWORD_LENGTH} characters long.`,
    );
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    throw new PasswordStoreError(
      "INVALID_PASSWORD",
      `Passcode must be at most ${MAX_PASSWORD_LENGTH} characters long.`,
    );
  }
}

function parseRecord(raw: string): StoredPasswordRecord | null {
  try {
    const data = JSON.parse(raw) as Partial<StoredPasswordRecord>;
    if (
      data?.version !== 1 ||
      data.algorithm !== "scrypt" ||
      typeof data.saltHex !== "string" ||
      typeof data.hashHex !== "string" ||
      !/^[0-9a-f]+$/i.test(data.saltHex) ||
      !/^[0-9a-f]+$/i.test(data.hashHex) ||
      data.saltHex.length < SALT_BYTES * 2 ||
      data.hashHex.length !== SCRYPT_KEY_LENGTH * 2
    ) {
      return null;
    }
    return {
      version: 1,
      algorithm: "scrypt",
      saltHex: data.saltHex.toLowerCase(),
      hashHex: data.hashHex.toLowerCase(),
      updatedAt: typeof data.updatedAt === "string" ? data.updatedAt : toIsoTimestampUtc(),
    };
  } catch {
    return null;
  }
}

export class PasswordStore {
  readonly filePath: string;
  private readonly queue = new PQueue({ concurrency: 1 });
  private cachedRecord: StoredPasswordRecord | null = null;
  private cachedMtimeMs = -1;
  private cachedSize = -1;

  constructor(configDir: string, options: PasswordStoreOptions = {}) {
    this.filePath = options.filePath ?? path.join(configDir, REMOTE_AUTH_FILENAME);
  }

  private async readRecordFromDisk(): Promise<StoredPasswordRecord | null> {
    try {
      const info = statSync(this.filePath);
      if (!info.isFile()) {
        this.clearCache();
        return null;
      }
      if (this.cachedRecord && info.mtimeMs === this.cachedMtimeMs && info.size === this.cachedSize) {
        return this.cachedRecord;
      }
      const raw = await readFile(this.filePath, "utf8");
      const parsed = parseRecord(raw);
      this.cachedRecord = parsed;
      this.cachedMtimeMs = info.mtimeMs;
      this.cachedSize = info.size;
      return parsed;
    } catch {
      this.clearCache();
      return null;
    }
  }

  private clearCache(): void {
    this.cachedRecord = null;
    this.cachedMtimeMs = -1;
    this.cachedSize = -1;
  }

  private async writeRecord(password: string): Promise<void> {
    const salt = randomBytes(SALT_BYTES);
    const derived = await deriveScrypt(password, salt);
    const record: StoredPasswordRecord = {
      version: 1,
      algorithm: "scrypt",
      saltHex: salt.toString("hex"),
      hashHex: derived.toString("hex"),
      updatedAt: toIsoTimestampUtc(),
    };
    await writeJsonAtomic(this.filePath, record, 0o600);
    try {
      const info = statSync(this.filePath);
      this.cachedRecord = record;
      this.cachedMtimeMs = info.mtimeMs;
      this.cachedSize = info.size;
    } catch {
      this.cachedRecord = record;
      this.cachedMtimeMs = -1;
      this.cachedSize = -1;
    }
  }

  private async matchesRecord(record: StoredPasswordRecord, password: string): Promise<boolean> {
    if (typeof password !== "string" || password.length === 0 || password.length > MAX_PASSWORD_LENGTH) {
      return false;
    }
    const salt = Buffer.from(record.saltHex, "hex");
    const expected = Buffer.from(record.hashHex, "hex");
    const actual = await deriveScrypt(password, salt);
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  }

  async load(): Promise<boolean> {
    return (await this.readRecordFromDisk()) !== null;
  }

  /** Checks disk metadata so external `auth reset-password` / `set-password` calls take effect immediately. */
  isConfigured(): boolean {
    try {
      const info = statSync(this.filePath);
      if (!info.isFile()) {
        this.clearCache();
        return false;
      }
      if (this.cachedRecord && info.mtimeMs === this.cachedMtimeMs && info.size === this.cachedSize) {
        return true;
      }
      return info.size > 0;
    } catch {
      this.clearCache();
      return false;
    }
  }

  async setupInitialPassword(password: string): Promise<void> {
    validatePassword(password);
    await this.queue.add(async () => {
      const existing = await this.readRecordFromDisk();
      if (existing) {
        throw new PasswordStoreError("PASSWORD_ALREADY_SET", "Remote passcode has already been configured.");
      }
      await this.writeRecord(password);
    });
  }

  async verifyPassword(password: string): Promise<boolean> {
    const record = await this.readRecordFromDisk();
    if (!record) return false;
    return this.matchesRecord(record, password);
  }

  async changePassword(oldPassword: string, newPassword: string): Promise<void> {
    validatePassword(newPassword);
    await this.queue.add(async () => {
      const existing = await this.readRecordFromDisk();
      if (!existing) {
        throw new PasswordStoreError("PASSWORD_NOT_SET", "Remote passcode has not been configured yet.");
      }
      const ok = await this.matchesRecord(existing, oldPassword);
      if (!ok) {
        throw new PasswordStoreError("WRONG_CURRENT_PASSWORD", "Current passcode is incorrect.");
      }
      await this.writeRecord(newPassword);
    });
  }

  async setPasswordForce(password: string): Promise<void> {
    validatePassword(password);
    await this.queue.add(async () => {
      await this.writeRecord(password);
    });
  }

  resetPassword(): Promise<void> {
    return this.queue.add(async () => {
      await rm(this.filePath, { force: true });
      this.clearCache();
    }) as Promise<void>;
  }
}
