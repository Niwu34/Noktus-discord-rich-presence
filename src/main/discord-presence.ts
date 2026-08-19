import { Client } from "@xhayper/discord-rpc";
import { ActivityType } from "discord-api-types/v10";

const RECONNECT_DELAY_MS = 15_000;

export interface WatchingActivity {
  details: string;
  state?: string;
  startTimestampMs?: number;
  endTimestampMs?: number;
  largeImageUrl?: string;
  largeImageText?: string;
}

export class DiscordPresence {
  private client: Client | null = null;
  private clientId = "";
  private connecting = false;
  private ready = false;
  private destroyed = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private pendingActivity: WatchingActivity | null = null;
  private onStateChange?: (connected: boolean) => void;

  constructor(onStateChange?: (connected: boolean) => void) {
    this.onStateChange = onStateChange;
  }

  configure(clientId: string): void {
    const trimmed = clientId.trim();
    if (trimmed === this.clientId) return;
    this.teardownClient();
    this.clientId = trimmed;
    if (this.clientId && this.pendingActivity) this.connect();
  }

  get enabled(): boolean {
    return this.clientId.length > 0;
  }

  setWatching(activity: WatchingActivity): void {
    this.pendingActivity = activity;
    if (!this.clientId || this.destroyed) return;
    if (this.ready) this.applyActivity(activity);
    else this.connect();
  }

  clear(): void {
    this.pendingActivity = null;
    if (this.ready && this.client) {
      this.client.user?.clearActivity().catch(() => {});
    }
  }

  destroy(): void {
    this.destroyed = true;
    this.pendingActivity = null;
    this.teardownClient();
  }

  private connect(): void {
    if (!this.clientId || this.destroyed || this.connecting || this.client) return;
    this.connecting = true;
    const client = new Client({ clientId: this.clientId });
    this.client = client;

    client.on("ready", () => {
      this.connecting = false;
      this.ready = true;
      this.onStateChange?.(true);
      if (this.pendingActivity) this.applyActivity(this.pendingActivity);
    });

    client.on("disconnected", () => {
      this.ready = false;
      this.connecting = false;
      this.client = null;
      this.onStateChange?.(false);
      this.scheduleReconnect();
    });

    client.login().catch(() => {
      this.connecting = false;
      this.ready = false;
      this.client = null;
      this.onStateChange?.(false);
      this.scheduleReconnect();
    });
  }

  private applyActivity(activity: WatchingActivity): void {
    if (!this.client || !this.ready) return;
    this.client.user
      ?.setActivity({
        type: ActivityType.Watching,
        details: activity.details.slice(0, 128),
        state: activity.state?.slice(0, 128),
        startTimestamp: activity.startTimestampMs,
        endTimestamp: activity.endTimestampMs,
        largeImageUrl: activity.largeImageUrl,
        largeImageText: activity.largeImageText?.slice(0, 128),
        instance: false,
      })
      .catch(() => {});
  }

  private scheduleReconnect(): void {
    if (this.destroyed || !this.clientId || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, RECONNECT_DELAY_MS);
  }

  private teardownClient(): void {
    this.ready = false;
    this.connecting = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const client = this.client;
    this.client = null;
    if (client) {
      client.destroy().catch(() => {});
    }
  }
}
