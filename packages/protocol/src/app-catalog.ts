import { z } from "zod";

export const APP_PLATFORMS = ["android", "ios", "harmony", "desktop", "web"] as const;
export const AppPlatformSchema = z.enum(APP_PLATFORMS);
export type AppPlatform = z.infer<typeof AppPlatformSchema>;

export const AppPackagesSchema = z.object({
  android: z.string().min(1).optional(),
  ios: z.string().min(1).optional(),
  harmony: z.string().min(1).optional(),
  desktop: z.string().min(1).optional(),
  web: z.string().min(1).optional(),
});
export type AppPackages = z.infer<typeof AppPackagesSchema>;

export const AppDescriptorSchema = z.object({
  appId: z.string().min(1),
  aliases: z.array(z.string().min(1)).optional(),
  packages: AppPackagesSchema,
  schemes: z.array(z.string().min(1)).optional(),
  capabilities: z.array(z.string().min(1)).optional(),
});
export type AppDescriptor = z.infer<typeof AppDescriptorSchema>;

export interface ResolvedAppTarget {
  readonly query: string;
  readonly matched: boolean;
  readonly packageName: string;
  readonly appId?: string;
  readonly descriptor?: AppDescriptor;
}

function normalizeAppLookupKey(raw: string): string {
  return raw.trim().toLowerCase();
}

function pickPackageForPlatform(packages: AppPackages, platform: AppPlatform): string | undefined {
  const exact = packages[platform];
  if (typeof exact === "string" && exact.trim().length > 0) return exact.trim();
  for (const candidate of APP_PLATFORMS) {
    const fallback = packages[candidate];
    if (typeof fallback === "string" && fallback.trim().length > 0) return fallback.trim();
  }
  return undefined;
}

/**
 * Resolves an appId, alias, or raw package name against an injected vendor-neutral AppCatalog.
 * Unregistered inputs fall back verbatim to `packageName: query.trim()` for full backward compatibility.
 */
export function resolveAppDescriptor(
  catalog: readonly AppDescriptor[] | undefined,
  query: string,
  platform: AppPlatform = "android",
): ResolvedAppTarget {
  const trimmed = query.trim();
  if (!trimmed) {
    return { query: "", matched: false, packageName: "" };
  }
  const needle = normalizeAppLookupKey(trimmed);
  const entries = Array.isArray(catalog) ? catalog : [];

  for (const desc of entries) {
    if (normalizeAppLookupKey(desc.appId) === needle) {
      return {
        query: trimmed,
        matched: true,
        appId: desc.appId,
        packageName: pickPackageForPlatform(desc.packages, platform) ?? trimmed,
        descriptor: desc,
      };
    }
  }

  for (const desc of entries) {
    if (desc.aliases?.some((alias: string) => normalizeAppLookupKey(alias) === needle)) {
      return {
        query: trimmed,
        matched: true,
        appId: desc.appId,
        packageName: pickPackageForPlatform(desc.packages, platform) ?? trimmed,
        descriptor: desc,
      };
    }
  }

  for (const desc of entries) {
    const pkgValues = Object.values(desc.packages).filter(
      (value): value is string => typeof value === "string" && value.trim().length > 0,
    );
    if (pkgValues.some((pkg) => normalizeAppLookupKey(pkg) === needle)) {
      return {
        query: trimmed,
        matched: true,
        appId: desc.appId,
        packageName: pickPackageForPlatform(desc.packages, platform) ?? trimmed,
        descriptor: desc,
      };
    }
  }

  return {
    query: trimmed,
    matched: false,
    packageName: trimmed,
  };
}
