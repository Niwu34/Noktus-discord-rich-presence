import type { Session } from "electron";
import { DiscordPresence, type WatchingActivity } from "./discord-presence";

const TICKS_PER_SECOND = 10_000_000;
const ITEM_CACHE_TTL_MS = 60_000;
const PENDING_BODY_TTL_MS = 10_000;
const REPORT_URL_FILTER = { urls: ["*://*/*Sessions/Playing*"] };

type ReportKind = "start" | "progress" | "stopped";

interface PlaybackReportBody {
  ItemId?: string;
  PositionTicks?: number;
  IsPaused?: boolean;
}

interface JellyfinItemSummary {
  Id: string;
  Name: string;
  Type: string;
  SeriesName?: string;
  ParentIndexNumber?: number;
  IndexNumber?: number;
  ProductionYear?: number;
  RunTimeTicks?: number;
  ImageTags?: Record<string, string>;
}

interface CachedItem {
  item: JellyfinItemSummary;
  fetchedAt: number;
}

interface PendingBody {
  raw: string;
  capturedAt: number;
}

export class PlaybackPresenceWatcher {
  private readonly presence: DiscordPresence;
  private shareArtwork = true;
  private readonly pendingBodies = new Map<number, PendingBody>();
  private readonly itemCache = new Map<string, CachedItem>();
  private readonly sweepTimer: NodeJS.Timeout;
  private installed = false;

  constructor(presence: DiscordPresence) {
    this.presence = presence;
    this.sweepTimer = setInterval(() => this.sweepPendingBodies(), PENDING_BODY_TTL_MS);
    this.sweepTimer.unref?.();
  }

  setShareArtwork(value: boolean): void {
    this.shareArtwork = value;
  }

  install(target: Session): void {
    if (this.installed) return;
    this.installed = true;

    target.webRequest.onBeforeRequest(REPORT_URL_FILTER, (details, callback) => {
      if (details.method === "POST" && details.uploadData?.length) {
        this.pendingBodies.set(details.id, {
          raw: Buffer.concat(details.uploadData.map((chunk) => chunk.bytes)).toString(
            "utf8",
          ),
          capturedAt: Date.now(),
        });
      }
      callback({});
    });

    target.webRequest.onBeforeSendHeaders(REPORT_URL_FILTER, (details, callback) => {
      callback({});
      if (details.method !== "POST") return;
      const pending = this.pendingBodies.get(details.id);
      this.pendingBodies.delete(details.id);
      const kind = reportKind(details.url);
      if (!kind) return;
      const apiRoot = apiRootFromUrl(details.url, kind);
      if (!apiRoot) return;
      const token = authToken(details.requestHeaders);
      void this.handleReport(kind, pending?.raw, token, apiRoot).catch(() => {});
    });
  }

  dispose(): void {
    clearInterval(this.sweepTimer);
    this.pendingBodies.clear();
    this.itemCache.clear();
  }

  private sweepPendingBodies(): void {
    const cutoff = Date.now() - PENDING_BODY_TTL_MS;
    for (const [id, pending] of this.pendingBodies) {
      if (pending.capturedAt < cutoff) this.pendingBodies.delete(id);
    }
  }

  private async handleReport(
    kind: ReportKind,
    rawBody: string | undefined,
    token: string | null,
    apiRoot: string,
  ): Promise<void> {
    if (kind === "stopped") {
      this.presence.clear();
      return;
    }
    if (!rawBody) return;

    let body: PlaybackReportBody;
    try {
      body = JSON.parse(rawBody) as PlaybackReportBody;
    } catch {
      return;
    }
    if (!body.ItemId || typeof body.PositionTicks !== "number") return;

    const item = await this.resolveItem(body.ItemId, token, apiRoot);
    if (!item) return;

    const positionSeconds = body.PositionTicks / TICKS_PER_SECOND;
    this.presence.setWatching(
      buildActivity(
        item,
        positionSeconds,
        Boolean(body.IsPaused),
        apiRoot,
        token,
        this.shareArtwork,
      ),
    );
  }

  private async resolveItem(
    itemId: string,
    token: string | null,
    apiRoot: string,
  ): Promise<JellyfinItemSummary | null> {
    const cached = this.itemCache.get(itemId);
    if (cached && Date.now() - cached.fetchedAt < ITEM_CACHE_TTL_MS) {
      return cached.item;
    }
    if (!token) return cached?.item ?? null;

    try {
      const response = await fetch(`${apiRoot}/Items/${encodeURIComponent(itemId)}`, {
        headers: { "X-Emby-Token": token, Accept: "application/json" },
      });
      if (!response.ok) return cached?.item ?? null;
      const item = (await response.json()) as JellyfinItemSummary;
      this.itemCache.set(itemId, { item, fetchedAt: Date.now() });
      return item;
    } catch {
      return cached?.item ?? null;
    }
  }
}

function reportKind(url: string): ReportKind | null {
  let pathname: string;
  try {
    pathname = new URL(url).pathname;
  } catch {
    return null;
  }
  if (pathname.endsWith("/Sessions/Playing/Progress")) return "progress";
  if (pathname.endsWith("/Sessions/Playing/Stopped")) return "stopped";
  if (pathname.endsWith("/Sessions/Playing")) return "start";
  return null;
}

function apiRootFromUrl(url: string, kind: ReportKind): string | null {
  const suffix =
    kind === "progress"
      ? "/Sessions/Playing/Progress"
      : kind === "stopped"
        ? "/Sessions/Playing/Stopped"
        : "/Sessions/Playing";
  try {
    const parsed = new URL(url);
    const index = parsed.pathname.lastIndexOf(suffix);
    if (index < 0) return null;
    return `${parsed.origin}${parsed.pathname.slice(0, index)}`;
  } catch {
    return null;
  }
}

function authToken(headers: Record<string, string>): string | null {
  let bearer: string | null = null;
  for (const [name, value] of Object.entries(headers)) {
    const lowerName = name.toLowerCase();
    if (lowerName === "x-emby-token" && value) return value;
    if (lowerName === "x-emby-authorization" || lowerName === "authorization") {
      const match = /token="?([^",]+)"?/i.exec(value);
      if (match?.[1]) bearer = match[1];
    }
  }
  return bearer;
}

function formatEpisodeState(item: JellyfinItemSummary): string | undefined {
  const { ParentIndexNumber: season, IndexNumber: episode, Name } = item;
  if (typeof season === "number" && typeof episode === "number") {
    const label = `S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}`;
    return Name ? `${label} · ${Name}` : label;
  }
  return Name;
}

function buildActivity(
  item: JellyfinItemSummary,
  positionSeconds: number,
  isPaused: boolean,
  apiRoot: string,
  token: string | null,
  shareArtwork: boolean,
): WatchingActivity {
  const isEpisode = item.Type === "Episode";
  const details = (isEpisode ? item.SeriesName || item.Name : item.Name) || "Watching";
  let state = isEpisode
    ? formatEpisodeState(item)
    : item.ProductionYear
      ? String(item.ProductionYear)
      : undefined;
  if (isPaused) state = state ? `${state} (Paused)` : "Paused";

  const activity: WatchingActivity = { details };
  if (state) activity.state = state;

  if (!isPaused) {
    const startTimestampMs = Date.now() - positionSeconds * 1000;
    activity.startTimestampMs = startTimestampMs;
    if (item.RunTimeTicks) {
      const durationSeconds = item.RunTimeTicks / TICKS_PER_SECOND;
      activity.endTimestampMs = startTimestampMs + durationSeconds * 1000;
    }
  }

  if (shareArtwork && item.ImageTags?.Primary) {
    const imageUrl = new URL(`${apiRoot}/Items/${item.Id}/Images/Primary`);
    imageUrl.searchParams.set("tag", item.ImageTags.Primary);
    imageUrl.searchParams.set("quality", "90");
    imageUrl.searchParams.set("maxWidth", "600");
    if (token) imageUrl.searchParams.set("api_key", token);
    activity.largeImageUrl = imageUrl.toString();
    activity.largeImageText = details;
  }

  return activity;
}
