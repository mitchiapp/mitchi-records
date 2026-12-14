import { createHash } from "node:crypto";
import { Temporal } from "@js-temporal/polyfill";
import { RecordsError, requireValue } from "./errors.js";

export { requireValue } from "./errors.js";

export const digest = (...parts) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex");
export const publisherURL = "https://publisher.mitchi.app/v1";
export const postLink = (id) =>
  "https://web.mitchi.app/posts/" + encodeURIComponent(id);
export const providers = new Set([
  "facebook",
  "instagram",
  "instagram-standalone",
  "threads",
  "x",
  "linkedin",
  "bluesky",
  "slack",
  "telegram",
]);

export function safeId(value) {
  requireValue(
    typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value),
    "Invalid resource ID",
  );
  return value;
}

const mitchiCodes = new Set([
  "IDEMPOTENCY_CONFLICT",
  "REVISION_CONFLICT",
  "VALIDATION_EXPIRED",
]);

export async function readResponse(response, name) {
  try {
    return await response.json();
  } catch {
    throw new RecordsError(name + " returned invalid JSON");
  }
}

export function client(name, base, token, headers = {}) {
  requireValue(token, "Missing " + name + " credential");
  let resumeAt = 0;
  return async (path, { method = "GET", query = {}, body, key } = {}) => {
    if (Date.now() < resumeAt) {
      const error = new RecordsError(name + " rate limit");
      error.status = 429;
      throw error;
    }
    requireValue(/^(\/[A-Za-z0-9_:-]+)+$/.test(path), "Invalid API route");
    const url = new URL(base + path);
    for (const [k, v] of Object.entries(query))
      if (v != null) url.searchParams.set(k, v);
    const credential = typeof token === "function" ? await token() : token;
    let response;
    try {
      response = await fetch(url, {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(20000),
        headers: {
          ...headers,
          Authorization: "Bearer " + credential,
          ...(body ? { "Content-Type": "application/json" } : {}),
          ...(key ? { "Idempotency-Key": key } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch {
      throw new RecordsError(name + " request failed");
    }
    if (!response.ok) {
      if (response.status === 429) {
        const retry = response.headers.get("retry-after");
        const ms =
          retry && /^\d+$/.test(retry)
            ? Number(retry) * 1000
            : Date.parse(retry) - Date.now();
        resumeAt =
          Date.now() +
          Math.max(1000, Math.min(3600000, Number.isFinite(ms) ? ms : 30000));
      }
      let label = "";
      if (
        name === "Mitchi" &&
        response.status >= 400 &&
        response.status < 500
      ) {
        const problem = await response.json().catch(() => null);
        const code = problem?.code || problem?.error?.code;
        if (mitchiCodes.has(code)) label = code;
      } else {
        await response.body?.cancel().catch(() => {});
      }
      const error = new RecordsError(
        [name, response.status, label].filter(Boolean).join(" "),
      );
      error.status = response.status;
      error.code = label;
      throw error;
    }
    return response.status === 204 ? null : readResponse(response, name);
  };
}

export function schedule(value, zone) {
  requireValue(
    typeof value === "string" && /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d/.test(value),
    "Publish date needs a time",
  );
  let at;
  try {
    const absolute = /(?:Z|[+-]\d\d:\d\d)$/i.test(value);
    const zoned = absolute
      ? Temporal.Instant.from(value).toZonedDateTimeISO(zone)
      : Temporal.PlainDateTime.from(value).toZonedDateTime(zone, {
          disambiguation: "reject",
        });
    at = zoned.toString({
      timeZoneName: "never",
      calendarName: "never",
      smallestUnit: "second",
    });
  } catch {
    throw new RecordsError("Invalid time zone or ambiguous publish time");
  }
  requireValue(
    Date.parse(at) >= Date.now() + 60000,
    "Publish time must be at least one minute ahead",
  );
  return { at, timeZone: zone };
}

export async function draftBody(api, row, config) {
  const text = row.caption?.trim();
  requireValue(text && text.length <= 20000, "Caption missing or too long");
  requireValue((row.title || "").length <= 200, "Title too long");
  const ids = [...new Set(row.channels)].sort();
  requireValue(
    ids.length > 0 && ids.length <= 30,
    "Choose 1 to 30 channel IDs",
  );
  const targets = [];
  for (const id of ids) {
    const channel = await api("/channels/" + safeId(id));
    requireValue(
      channel.id === id &&
        channel.projectKey === config.workspace &&
        !channel.simulation &&
        channel.state === "connected" &&
        providers.has(channel.provider),
      "Channel unavailable for this workspace",
    );
    const settings = { provider: channel.provider };
    if (
      ["facebook", "instagram", "instagram-standalone"].includes(
        channel.provider,
      )
    )
      settings.placement = "feed";
    if (channel.provider === "linkedin") settings.visibility = "public";
    targets.push({ channelId: id, settings });
  }
  const media = [];
  const instagram = targets.some((t) =>
    t.settings.provider.startsWith("instagram"),
  );
  requireValue(row.media.length <= 1, "Map one supported image");
  for (const mediaId of row.media) {
    const item = await api("/media/" + safeId(mediaId));
    requireValue(
      item.id === mediaId &&
        item.projectKey === config.workspace &&
        item.state === "ready" &&
        ["image/jpeg", "image/png", "image/webp"].includes(item.contentType) &&
        (!instagram || item.contentType === "image/jpeg"),
      "Unsupported Mitchi image",
    );
    media.push({ mediaId });
  }
  return {
    title: row.title || "",
    sharedContent: { segments: [{ text, media }] },
    targets,
  };
}
