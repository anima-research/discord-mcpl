import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { DmOpenState, type DmChannelRegistryLike, type DmLookupResult } from '../src/dm-open-state.js';

interface FakeDescriptor {
  id: string;
  label: string;
  initiallyOpen: boolean;
  recipientId?: string;
}

class FakeChannelRegistry implements DmChannelRegistryLike {
  readonly registered = new Map<string, FakeDescriptor>();
  readonly openChannels = new Set<string>();

  register(d: FakeDescriptor): void {
    this.registered.set(d.id, d);
  }

  get(id: string): FakeDescriptor | undefined {
    return this.registered.get(id);
  }

  isOpen(id: string): boolean {
    return this.openChannels.has(id);
  }

  open(id: string): FakeDescriptor | undefined {
    const desc = this.registered.get(id);
    if (desc) this.openChannels.add(id);
    return desc;
  }

  close(id: string): boolean {
    return this.openChannels.delete(id);
  }

  clearAll(): void {
    this.registered.clear();
    this.openChannels.clear();
  }
}

const mcplId = (channelId: string) => `discord:dm:${channelId}`;

describe('DmOpenState (issue #147: DM open-state persistence & restoration across reconnect)', () => {
  it('tracks open and closed DM channel ids with deterministic sorted output', () => {
    const state = new DmOpenState();
    assert.equal(state.size, 0);
    assert.equal(state.markOpen('dm-2'), true);
    assert.equal(state.markOpen('dm-2'), false, 'idempotent');
    assert.equal(state.markOpen('dm-1'), true);
    assert.deepEqual(state.list(), ['dm-1', 'dm-2']);
    assert.equal(state.has('dm-1'), true);

    assert.equal(state.markClosed('dm-1'), true);
    assert.equal(state.markClosed('dm-1'), false);
    assert.deepEqual(state.list(), ['dm-2']);

    state.load(['', 'dm-3', 'dm-2']);
    assert.deepEqual(state.list(), ['dm-2', 'dm-3']);
  });

  it('shouldBeOpen honors explicit open state, legacy subscriptions, and mute overrides', () => {
    const state = new DmOpenState();
    state.markOpen('dm-open');

    assert.equal(state.shouldBeOpen('dm-open', { isMuted: false, isSubscribed: false }), true);
    assert.equal(state.shouldBeOpen('dm-open', { isMuted: true, isSubscribed: true }), false);
    assert.equal(state.shouldBeOpen('dm-legacy', { isMuted: false, isSubscribed: true }), true);
    assert.equal(state.shouldBeOpen('dm-legacy', { isMuted: true, isSubscribed: true }), false);
    assert.equal(state.shouldBeOpen('dm-unopened', { isMuted: false, isSubscribed: false }), false);
  });

  it('restoreIfRegistered re-opens a registered DM that lost its open flag, so delivery stays on channels/incoming', () => {
    const state = new DmOpenState();
    state.markOpen('dm-1');
    const registry = new FakeChannelRegistry();
    registry.register({ id: mcplId('dm-1'), label: 'DM: Alice', initiallyOpen: false });
    const subscribed: string[] = [];

    assert.equal(registry.isOpen(mcplId('dm-1')), false);
    const restored = state.restoreIfRegistered('dm-1', mcplId('dm-1'), registry, {
      isMuted: false,
      isSubscribed: false,
      subscribe: (id) => subscribed.push(id),
    });
    assert.equal(restored, true);
    assert.equal(registry.isOpen(mcplId('dm-1')), true);
    assert.deepEqual(subscribed, ['dm-1']);

    // Second call is a no-op once open.
    assert.equal(
      state.restoreIfRegistered('dm-1', mcplId('dm-1'), registry, {
        isMuted: false,
        isSubscribed: true,
        subscribe: (id) => subscribed.push(id),
      }),
      false,
    );
    assert.deepEqual(subscribed, ['dm-1']);
  });

  it('reconcileOnReconnect restores both already-registered and missing open DMs after gateway reconnect', async () => {
    const state = new DmOpenState();
    state.load(['dm-registered-closed', 'dm-already-open', 'dm-missing', 'dm-muted']);

    const registry = new FakeChannelRegistry();
    registry.register({ id: mcplId('dm-registered-closed'), label: 'DM: Alice', initiallyOpen: false });
    registry.register({ id: mcplId('dm-already-open'), label: 'DM: Bob', initiallyOpen: true });
    registry.open(mcplId('dm-already-open'));

    const subscribed: string[] = [];
    const lookedUp: string[] = [];

    const summary = await state.reconcileOnReconnect({
      registry,
      mcplId,
      isMuted: (id) => id === 'dm-muted',
      isDmAdmitted: () => true,
      subscribe: (id) => subscribed.push(id),
      lookUpDm: async (id): Promise<DmLookupResult> => {
        lookedUp.push(id);
        if (id === 'dm-missing') return { kind: 'dm', recipientId: 'u3', recipientName: 'Carol' };
        return null;
      },
      registerDm: (channelId, recipientName, initiallyOpen, recipientId) => {
        registry.register({
          id: mcplId(channelId),
          label: `DM: ${recipientName}`,
          initiallyOpen,
          recipientId,
        });
      },
    });

    assert.deepEqual(summary.restored, ['dm-registered-closed']);
    assert.deepEqual(summary.registeredAndOpened, ['dm-missing']);
    assert.deepEqual(summary.skipped, ['dm-muted']);
    assert.deepEqual(summary.failed, []);
    assert.deepEqual(lookedUp, ['dm-missing'], 'only missing unmuted open DMs are looked up');

    assert.equal(registry.isOpen(mcplId('dm-registered-closed')), true);
    assert.equal(registry.isOpen(mcplId('dm-already-open')), true);
    assert.equal(registry.isOpen(mcplId('dm-missing')), true);
    assert.equal(registry.get(mcplId('dm-missing'))?.initiallyOpen, true);
    assert.equal(registry.isOpen(mcplId('dm-muted')), false);
    assert.deepEqual(subscribed, ['dm-registered-closed', 'dm-missing']);
  });

  it('reconcileOnReconnect respects DM allowlist, concurrent close, and isolates lookup failures', async () => {
    const state = new DmOpenState();
    state.load(['dm-refused', 'dm-closed-mid-lookup', 'dm-error', 'dm-uncertain', 'dm-ok']);
    const registry = new FakeChannelRegistry();
    const errors: string[] = [];
    const subscribed: string[] = [];

    const summary = await state.reconcileOnReconnect({
      registry,
      mcplId,
      isMuted: () => false,
      isDmAdmitted: (userId) => userId !== 'u-blocked',
      subscribe: (id) => subscribed.push(id),
      lookUpDm: async (id): Promise<DmLookupResult> => {
        if (id === 'dm-refused') return { kind: 'dm', recipientId: 'u-blocked', recipientName: 'Blocked' };
        if (id === 'dm-closed-mid-lookup') {
          state.markClosed('dm-closed-mid-lookup');
          return { kind: 'dm', recipientId: 'u2', recipientName: 'Closed' };
        }
        if (id === 'dm-error') throw new Error('gateway timeout');
        if (id === 'dm-uncertain') return { kind: 'uncertain' };
        return { kind: 'dm', recipientId: 'u5', recipientName: 'Dana' };
      },
      registerDm: (channelId, recipientName, initiallyOpen, recipientId) => {
        registry.register({ id: mcplId(channelId), label: `DM: ${recipientName}`, initiallyOpen, recipientId });
      },
      onError: (channelId, err) => errors.push(`${channelId}:${(err as Error).message}`),
    });

    assert.deepEqual(summary.registeredAndOpened, ['dm-ok']);
    assert.deepEqual(summary.failed, ['dm-error']);
    assert.deepEqual(summary.skipped.sort(), ['dm-closed-mid-lookup', 'dm-refused', 'dm-uncertain']);
    assert.deepEqual(errors, ['dm-error:gateway timeout']);
    assert.equal(registry.get(mcplId('dm-refused')), undefined);
    assert.equal(registry.get(mcplId('dm-closed-mid-lookup')), undefined);
    assert.equal(registry.isOpen(mcplId('dm-ok')), true);
    assert.deepEqual(subscribed, ['dm-ok']);
  });

  it('survives simulated restart/reconnect cycle without reverting opened DM to invitation-only', async () => {
    // 1. Before reconnect: host opens DM and state is persisted.
    const before = new DmOpenState();
    before.markOpen('160000000000000009');
    const persisted = before.list();
    assert.deepEqual(persisted, ['160000000000000009']);

    // 2. After restart/reconnect: fresh in-memory registry + reloaded persisted open state.
    const after = new DmOpenState();
    after.load(persisted);
    const registry = new FakeChannelRegistry();
    const subscribed = new Set<string>();

    await after.reconcileOnReconnect({
      registry,
      mcplId,
      isMuted: () => false,
      isDmAdmitted: () => true,
      subscribe: (id) => subscribed.add(id),
      lookUpDm: async () => ({ kind: 'dm', recipientId: 'u9', recipientName: 'Ra' }),
      registerDm: (channelId, recipientName, initiallyOpen, recipientId) => {
        registry.register({ id: mcplId(channelId), label: `DM: ${recipientName}`, initiallyOpen, recipientId });
      },
    });

    // 3. Incoming DM checks channelManager.isOpen(...) -> true (channels/incoming, not push/event invitation).
    assert.equal(registry.isOpen(mcplId('160000000000000009')), true);
    assert.equal(registry.get(mcplId('160000000000000009'))?.initiallyOpen, true);
    assert.equal(subscribed.has('160000000000000009'), true);
  });
});
