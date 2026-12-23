import Redis from "ioredis";

/**
 * Small, fail-open Redis cache for workspace membership + role permissions.
 *
 * Every protected request previously ran two MongoDB queries (membership +
 * role) before reaching the controller. Caching the resolved permission set
 * for a short TTL cuts that repeated load. If Redis is unavailable or slow the
 * middleware silently falls back to MongoDB.
 */

export interface CachedPermissions {
  member: boolean;
  roleName: string;
  permissions: string[];
}

const KEY_PREFIX = "crm:perm:v1";
const POSITIVE_TTL_SECONDS = 45;
const NEGATIVE_TTL_SECONDS = 10;

let client: Redis | null = null;
let initialized = false;

function getRedis(): Redis | null {
  if (initialized) return client;
  initialized = true;

  const url = process.env.REDIS_URL;
  if (!url) return null;

  try {
    const redis = new Redis(url, {
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      connectTimeout: 1500,
      commandTimeout: 800,
      retryStrategy: (times) => Math.min(times * 500, 5000),
    });
    // Never let a Redis outage crash a service or spam unhandled error events.
    redis.on("error", () => {});
    client = redis;
  } catch {
    client = null;
  }
  return client;
}

function redisReady(): Redis | null {
  const redis = getRedis();
  if (!redis || redis.status !== "ready") return null;
  return redis;
}

function cacheKey(userId: string, workspaceId: string): string {
  return `${KEY_PREFIX}:${userId}:${workspaceId}`;
}

export async function getCachedPermissions(
  userId: string,
  workspaceId: string
): Promise<CachedPermissions | null> {
  const redis = redisReady();
  if (!redis) return null;
  try {
    const raw = await redis.get(cacheKey(userId, workspaceId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CachedPermissions;
    if (typeof parsed?.member !== "boolean" || !Array.isArray(parsed.permissions)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export async function setCachedPermissions(
  userId: string,
  workspaceId: string,
  value: CachedPermissions
): Promise<void> {
  const redis = redisReady();
  if (!redis) return;
  try {
    const ttl = value.member
      ? POSITIVE_TTL_SECONDS + Math.floor(Math.random() * 10)
      : NEGATIVE_TTL_SECONDS;
    await redis.set(cacheKey(userId, workspaceId), JSON.stringify(value), "EX", ttl);
  } catch {
    // Cache failures are non-fatal.
  }
}

export async function invalidateCachedPermissions(
  userId: string,
  workspaceId: string
): Promise<void> {
  const redis = redisReady();
  if (!redis) return;
  try {
    await redis.unlink(cacheKey(userId, workspaceId));
  } catch {
    // Non-fatal.
  }
}

/**
 * Drops every cached permission entry for a workspace. Used when a role is
 * edited/deleted since it can affect many members at once.
 */
export async function invalidateWorkspacePermissions(
  workspaceId: string
): Promise<void> {
  const redis = redisReady();
  if (!redis) return;
  try {
    const safeWorkspaceId = String(workspaceId).replace(/[*?[\]\\]/g, "\\$&");
    const pattern = `${KEY_PREFIX}:*:${safeWorkspaceId}`;
    let cursor = "0";
    do {
      const [nextCursor, keys] = await redis.scan(
        cursor,
        "MATCH",
        pattern,
        "COUNT",
        200
      );
      cursor = nextCursor;
      if (keys.length > 0) {
        await redis.unlink(...keys);
      }
    } while (cursor !== "0");
  } catch {
    // Non-fatal; entries also expire on their own.
  }
}
