/**
 * Tracks DM channels that the host has opened so their open state survives
 * Discord gateway reconnects and server restarts instead of reverting to
 * invitation-only (`push/event`) delivery.
 *
 * Pure module (no discord.js or mcpl-core runtime dependency).
 */

export interface DmChannelRegistryLike {
  get(id: string): { id: string } | undefined;
  isOpen(id: string): boolean;
  open(id: string): unknown;
}

export type DmLookupResult =
  | { kind: 'dm'; recipientId: string; recipientName: string }
  | { kind: 'guild' }
  | { kind: 'uncertain' }
  | null;

export interface ReconcileOpenDmsOpts {
  registry: DmChannelRegistryLike;
  mcplId(channelId: string): string;
  isMuted(channelId: string): boolean;
  isDmAdmitted(userId: string): boolean;
  subscribe(channelId: string): void;
  lookUpDm(channelId: string): Promise<DmLookupResult>;
  registerDm(channelId: string, recipientName: string, initiallyOpen: boolean, recipientId?: string): void;
  onError?(channelId: string, err: unknown): void;
}

export interface ReconcileOpenDmsResult {
  restored: string[];
  registeredAndOpened: string[];
  skipped: string[];
  failed: string[];
}

export class DmOpenState {
  private readonly openIds = new Set<string>();

  get size(): number {
    return this.openIds.size;
  }

  has(channelId: string): boolean {
    return this.openIds.has(channelId);
  }

  markOpen(channelId: string): boolean {
    if (this.openIds.has(channelId)) return false;
    this.openIds.add(channelId);
    return true;
  }

  markClosed(channelId: string): boolean {
    return this.openIds.delete(channelId);
  }

  load(ids: Iterable<string>): void {
    for (const id of ids) {
      if (typeof id === 'string' && id.length > 0) this.openIds.add(id);
    }
  }

  list(): string[] {
    return [...this.openIds].sort();
  }

  /**
   * True when a DM channel should be treated as open upon registration or
   * delivery (either explicitly opened by the host or listed in legacy
   * subscriptions, and not muted).
   */
  shouldBeOpen(channelId: string, opts: { isMuted: boolean; isSubscribed: boolean }): boolean {
    if (opts.isMuted) return false;
    return this.openIds.has(channelId) || opts.isSubscribed;
  }

  /**
   * If the DM is registered in `registry`, should be open, and is not
   * currently open in `registry`, opens it and subscribes it.
   */
  restoreIfRegistered(
    channelId: string,
    mcplId: string,
    registry: DmChannelRegistryLike,
    opts: { isMuted: boolean; isSubscribed: boolean; subscribe(id: string): void },
  ): boolean {
    if (!this.shouldBeOpen(channelId, opts)) return false;
    if (!registry.get(mcplId)) return false;
    if (registry.isOpen(mcplId)) return false;
    registry.open(mcplId);
    opts.subscribe(channelId);
    return true;
  }

  /**
   * Reconcile all tracked open DMs after a Discord gateway reconnect
   * (`shardResume`, `shardReady`, or subsequent `ready`):
   * - Already-registered DMs that lost their open flag in `registry` are
   *   re-opened immediately.
   * - Tracked open DMs missing from `registry` are looked up on Discord,
   *   re-registered with `initiallyOpen: true` when still admitted by the DM
   *   list, and re-opened so incoming messages continue on `channels/incoming`
   *   instead of falling back to `push/event` invitations.
   */
  async reconcileOnReconnect(opts: ReconcileOpenDmsOpts): Promise<ReconcileOpenDmsResult> {
    const result: ReconcileOpenDmsResult = {
      restored: [],
      registeredAndOpened: [],
      skipped: [],
      failed: [],
    };
    for (const channelId of [...this.openIds]) {
      if (opts.isMuted(channelId)) {
        result.skipped.push(channelId);
        continue;
      }
      const id = opts.mcplId(channelId);
      if (opts.registry.get(id)) {
        if (!opts.registry.isOpen(id)) {
          opts.registry.open(id);
          opts.subscribe(channelId);
          result.restored.push(channelId);
        }
        continue;
      }
      let looked: DmLookupResult;
      try {
        looked = await opts.lookUpDm(channelId);
      } catch (err) {
        opts.onError?.(channelId, err);
        result.failed.push(channelId);
        continue;
      }
      if (!looked || looked.kind !== 'dm') {
        result.skipped.push(channelId);
        continue;
      }
      if (!this.openIds.has(channelId) || opts.isMuted(channelId) || !opts.isDmAdmitted(looked.recipientId)) {
        result.skipped.push(channelId);
        continue;
      }
      opts.registerDm(channelId, looked.recipientName, true, looked.recipientId);
      if (!opts.registry.isOpen(id)) {
        opts.registry.open(id);
      }
      opts.subscribe(channelId);
      result.registeredAndOpened.push(channelId);
    }
    return result;
  }
}
