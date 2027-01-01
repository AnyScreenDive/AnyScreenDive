/** Stable service utilities for consumers of `@anyscreendive/core/services`. */

export {
  AbortError,
  fetchJsonObject,
  fetchWithRetry,
  HttpStatusError,
  isRetryableHttpError,
  mapConcurrent,
  PQueue,
  pRetry,
  RETRYABLE_HTTP_STATUSES,
  type FetchRetryOptions,
} from "./http-client.ts";

export {
  clearPackagesCache,
  pruneOrphanedChatMedia,
  pruneSkydiveRuns,
  sanitizeSessionComponent,
  StorageBreakdownService,
  type StorageBreakdownOptions,
  type StorageBucketDTO,
} from "./storage-breakdown.ts";

export {
  ChromeCookieImporter,
  decryptChromeCookieValue,
  deriveChromeAESKey,
  isBusyRetryError,
  readCookiesSnapshot,
  toCDPCookie,
  type CDPCookieParam,
  type ChromeCookieImporterOptions,
  type ChromeCookieImportErrorCode,
  type ImportedChromeCookie,
} from "./chrome-cookies.ts";

export { cropImageInWorker, readCookiesSqliteInWorker, runImageOpsWorker } from "./image-ops-client.ts";
export {
  handleImageOpsRequest,
  type CropImageRequest,
  type CropImageResponse,
  type CropRect,
  type ImageOpsHandlerOverrides,
  type ImageOpsWorkerRequest,
  type ImageOpsWorkerResponse,
  type RawCookieRow,
  type ReadCookiesSqliteRequest,
  type ReadCookiesSqliteResponse,
} from "./image-ops.ts";
export { startImageOpsWorker } from "./image-ops-worker.ts";

export {
  extractAndInstallSkillArchive,
  extractZipInWorker,
  isSafeStoredDirectoryName,
  loadBuiltinSkills,
  parseSkillFrontmatter,
  purgeEscapingSymlinks,
  safeDirectoryName,
  type BuiltinSkillInfo,
  type InstalledSkillCandidate,
  type SkillFrontmatter,
} from "./skills/skill-archive.ts";
export { InstalledSkillStore, type InstalledSkillRecord } from "./skills/skill-store.ts";
export {
  DEFAULT_MAX_ARCHIVE_ENTRIES,
  DEFAULT_MAX_ARCHIVE_UNCOMPRESSED_BYTES,
  extractSkillZipSafe,
  validateZipEntryPath,
  type SkillWorkerRequest,
  type SkillWorkerResponse,
} from "./skills/skill-zip.ts";
