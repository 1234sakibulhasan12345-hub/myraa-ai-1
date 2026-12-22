import fs from "fs";
import path from "path";
import net from "net";

export class ProviderNotConfiguredError extends Error {
  public readonly code = "PROVIDER_NOT_CONFIGURED";
  public readonly missingEnv: string[];
  public readonly provider: string;

  constructor(provider: string, missingEnv: string[], detail?: string) {
    super(
      `PROVIDER_NOT_CONFIGURED (${provider}): Missing required environment variable(s): ${missingEnv.join(", ")}.` +
        (detail ? ` ${detail}` : "")
    );
    this.name = "ProviderNotConfiguredError";
    this.provider = provider;
    this.missingEnv = missingEnv;
  }
}

export class NonRetryableJobError extends Error {
  public readonly code: string;

  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = "NonRetryableJobError";
    this.code = code;
  }
}

export type FetchLike = typeof fetch;

function isPrivateIp(host: string): boolean {
  const version = net.isIP(host);
  if (version === 4) {
    const parts = host.split(".").map(Number);
    if (parts[0] === 10 || parts[0] === 127 || parts[0] === 0) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    return false;
  }
  if (version === 6) {
    const normalized = host.toLowerCase();
    return (
      normalized === "::1" ||
      normalized === "::" ||
      normalized.startsWith("fc") ||
      normalized.startsWith("fd") ||
      normalized.startsWith("fe80") ||
      normalized.startsWith("::ffff:127.") ||
      normalized.startsWith("::ffff:10.") ||
      normalized.startsWith("::ffff:169.254.") ||
      normalized.startsWith("::ffff:192.168.")
    );
  }
  return false;
}

/**
 * Validates that an outbound provider/media URL uses HTTPS and does not target localhost,
 * cloud metadata endpoints, or private RFC1918/RFC4193 IP ranges (SSRF protection).
 */
export function validateHttpsPublicUrl(rawUrl: string, label = "URL"): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid ${label}: ${rawUrl}`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`${label} must use HTTPS (got ${parsed.protocol}).`);
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal")) {
    throw new Error(`${label} host "${host}" is blocked by SSRF policy.`);
  }
  if (isPrivateIp(host)) {
    throw new Error(`${label} IP "${host}" is blocked by SSRF policy.`);
  }
  return parsed;
}

export function assertInsideDirectory(baseDir: string, targetPath: string): string {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  if (!resolvedTarget.startsWith(resolvedBase + path.sep)) {
    throw new Error(`Path confinement violation: ${resolvedTarget}`);
  }
  return resolvedTarget;
}

export async function downloadToFileConfined(
  url: string,
  baseDir: string,
  outputPath: string,
  options: {
    fetchImpl?: FetchLike;
    headers?: Record<string, string>;
    maxBytes?: number;
    minBytes?: number;
    timeoutMs?: number;
    allowedContentPrefixes?: string[];
  } = {}
): Promise<{ outputPath: string; bytes: number; contentType: string }> {
  const safeUrl = validateHttpsPublicUrl(url, "media download URL");
  const safeOut = assertInsideDirectory(baseDir, outputPath);
  const fetchFn = options.fetchImpl || fetch;
  const maxBytes = options.maxBytes ?? 200 * 1024 * 1024;
  const minBytes = options.minBytes ?? 1_024;
  const timeoutMs = options.timeoutMs ?? 90_000;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(safeUrl.toString(), {
      method: "GET",
      headers: options.headers,
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`Media download failed with HTTP ${res.status}`);
    }
    const contentType = (res.headers.get("content-type") || "").toLowerCase();
    if (options.allowedContentPrefixes?.length) {
      const matched = options.allowedContentPrefixes.some((p) => contentType.startsWith(p));
      if (!matched && !contentType.startsWith("application/octet-stream")) {
        throw new Error(`Unexpected media content-type "${contentType}" from provider.`);
      }
    }
    const declaredLen = Number(res.headers.get("content-length") || "0");
    if (declaredLen > maxBytes) {
      throw new Error(`Media file exceeds maximum allowed size (${declaredLen} > ${maxBytes} bytes).`);
    }
    const arrayBuf = await res.arrayBuffer();
    const buf = Buffer.from(arrayBuf);
    if (buf.length > maxBytes) {
      throw new Error(`Downloaded media exceeded maximum allowed size (${buf.length} bytes).`);
    }
    if (buf.length < minBytes) {
      throw new Error(`Downloaded media failed integrity check (${buf.length} bytes < ${minBytes}).`);
    }
    fs.mkdirSync(path.dirname(safeOut), { recursive: true });
    fs.writeFileSync(safeOut, buf);
    return { outputPath: safeOut, bytes: buf.length, contentType };
  } finally {
    clearTimeout(timer);
  }
}
