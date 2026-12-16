import { it, type TestContext } from 'node:test';
import * as assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelType, MessageType } from 'discord.js';
import { DiscordAdapter } from '../src/discord-adapter.js';
import { DiscordMcplServer } from '../src/server.js';

const G = '100000000000000001';
const C = '100000000000000002';
const BOT = '100000000000000004';
const U = '100000000000000005';
const bot = { id: BOT, username: 'bot', discriminator: '0', avatar: null };
const idAt = (n: number) => (300000000000000000n + BigInt(n)).toString();

/** A server caught up to m0 in a channel, with its host connected. */
function fixture(t: TestContext) {
  const adapter = new DiscordAdapter({ token: 'unused' });
  const client = adapter.rawClient as any;
  t.after(() => client.destroy());
  client.user = client.users._add({ ...bot, bot: true });
  client.guilds._add({
    id: G, name: 'Guild', owner_id: BOT, roles: [],
    channels: [{ id: C, guild_id: G, type: ChannelType.GuildText, name: 'general', parent_id: null }],
  }).members._add({ user: bot, roles: [] });
  const history: number[] = [];
  adapter.fetchHistory = async (_channelId, { after } = {}) => history
    .filter((n) => BigInt(idAt(n)) > BigInt(after ?? 0))
    .map((n) => ({
      id: idAt(n), content: `m${n}`, cleanContent: `m${n}`, authorId: U, authorName: 'Bob', isBot: false,
      timestamp: new Date(), mentionsBot: true, attachments: [], reactions: [],
    })) as any;
  const server = new DiscordMcplServer(adapter) as any;
  const file = join(tmpdir(), `catch-up-new-session-${process.pid}.json`);
  server.watermarkFile = () => file;
  server.saveWatermark = () => {};
  server.forwardedWatermark.set(C, idAt(0));
  const received: string[] = [];
  server.conn = {
    isClosed: false,
    sendNotification() {},
    async sendRequest(method: string, params: any) {
      if (method === 'push/event') received.push(...(params.payload.content[0].text.match(/\bm\d+\b/g) ?? []));
      return {};
    },
  };
  server.mcplEnabled = true;
  server.enabledFeatureSets.add('discord.messaging');
  server.subscriptionsLoaded = server.mutedLoaded = server.watermarkLoaded = true;
  server.setupDiscordForwarding();
  server.markReady(server.conn);
  const settle = () => new Promise((r) => setTimeout(r, 50));
  return {
    adapter, client, server, received, settle,
    /** A mention posted while the gateway can't deliver it. */
    postedUnseen: (n: number) => { history.push(n); },
    postedLive: (n: number) => {
      history.push(n);
      client.actions.MessageCreate.handle({
        id: idAt(n), guild_id: G, channel_id: C, channel_type: ChannelType.GuildText, type: MessageType.Default,
        content: `<@${BOT}> m${n}`, timestamp: new Date().toISOString(),
        author: { id: U, username: 'Bob', discriminator: '0', avatar: null },
        mentions: [bot], mention_roles: [], attachments: [], embeds: [], flags: 0,
      });
    },
  };
}

it('a mention sent while Discord was unreachable is delivered once a new session starts, even after a newer live one', async (t) => {
  const f = fixture(t);
  f.client.emit('shardReconnecting', 0);
  f.postedUnseen(1);
  f.client.ws.emit('READY', {}, 0);
  f.postedLive(2);
  f.client.emit('shardReady', 0);
  await f.settle();
  assert.deepEqual(f.received.sort(), ['m1', 'm2'], 'each reaches the agent once');
});

it('a message that arrives live while the catch-up reads its channel is delivered once', async (t) => {
  const f = fixture(t);
  f.postedUnseen(1);
  const read = f.adapter.fetchHistory.bind(f.adapter);
  f.adapter.fetchHistory = async (...args) => {
    f.postedLive(2);
    await f.settle();
    return read(...args);
  };
  f.client.ws.emit('READY', {}, 0);
  f.client.emit('shardReady', 0);
  await f.settle();
  await f.settle();
  assert.deepEqual(f.received.sort(), ['m1', 'm2'], 'each reaches the agent once');
});

it('a second outage during the catch-up loses and repeats nothing', async (t) => {
  const f = fixture(t);
  f.postedUnseen(1);
  const read = f.adapter.fetchHistory.bind(f.adapter);
  let reads = 0;
  f.adapter.fetchHistory = async (...args) => {
    const page = await read(...args);
    if (++reads === 1) {
      f.postedUnseen(2);
      f.client.ws.emit('READY', {}, 0);
      f.postedLive(3);
      f.client.emit('shardReady', 0);
    }
    return page;
  };
  f.client.ws.emit('READY', {}, 0);
  f.client.emit('shardReady', 0);
  await f.settle();
  assert.deepEqual(f.received.sort(), ['m1', 'm2', 'm3'], 'each reaches the agent once');
});

const down = async () => { throw new Error('the network dropped again'); };
const failures: Array<[string, (t: TestContext, f: ReturnType<typeof fixture>) => Array<{ mock: { restore(): void } }>]> = [
  ["its channel's history couldn't be read", (t, { adapter }) => [t.mock.method(adapter, 'fetchHistory', down)]],
  ["its channel couldn't be identified", (t, { adapter }) => [
    t.mock.method(adapter, 'getCachedChannelMeta', () => null), t.mock.method(adapter, 'getChannelMeta', down),
  ]],
  ["its channel's filter rested on old facts", (t, { adapter }) => [
    t.mock.method(adapter, 'historyIngressReason', () => 'channel-not-allowed'),
    t.mock.method(adapter, 'ingressFactsNotCurrent', () => 'the channel is being looked up'),
  ]],
  ["the host didn't take it", (t, { server }) => [t.mock.method(server.conn, 'sendRequest', down)]],
];
for (const [why, fail] of failures) {
  it(`a mention the catch-up left behind because ${why} is delivered at the next session, even after a newer live one`, async (t) => {
    t.mock.method(console, 'error', () => {});
    const f = fixture(t);
    f.postedUnseen(1);
    const failing = fail(t, f);
    f.client.ws.emit('READY', {}, 0);
    f.client.emit('shardReady', 0);
    await f.settle();
    assert.deepEqual(f.received, []);
    for (const { mock } of failing) mock.restore();
    f.postedLive(2);
    f.client.ws.emit('READY', {}, 0);
    f.client.emit('shardReady', 0);
    await f.settle();
    assert.deepEqual(f.received.sort(), ['m1', 'm2'], 'each reaches the agent once');
  });
}
