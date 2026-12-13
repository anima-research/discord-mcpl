/** Audio attachments go to the host as MCPL audio blocks. */

import { describe, it, beforeEach, afterEach } from 'node:test';
import * as assert from 'node:assert/strict';

import { DiscordMcplServer } from '../src/server.js';
import type { DiscordAdapter, DiscordAttachment } from '../src/discord-adapter.js';
import { withoutInlineMedia } from '../src/incoming-results.js';

type Block = { type: string; text?: string; data?: string; mimeType?: string };

const CLIP = Buffer.from('OggS fake voice message bytes');
const ENV_KEYS = ['DISCORD_AUDIO_INLINE', 'DISCORD_AUDIO_INLINE_MAX_BYTES'] as const;

function voiceMessage(over: Partial<DiscordAttachment> = {}): DiscordAttachment {
  return {
    id: 'v1',
    name: 'voice-message.ogg',
    url: 'https://cdn.discordapp.example/v1/voice-message.ogg',
    contentType: 'audio/ogg',
    size: CLIP.length,
    ...over,
  } as DiscordAttachment;
}

async function buildBlocks(attachments: DiscordAttachment[]): Promise<Block[]> {
  const server = new DiscordMcplServer({} as DiscordAdapter) as unknown as {
    buildAttachmentBlocks(atts: DiscordAttachment[]): Promise<Block[]>;
  };
  return server.buildAttachmentBlocks(attachments);
}

describe('audio attachments', () => {
  const realFetch = globalThis.fetch;
  const savedEnv: Record<string, string | undefined> = {};
  let fetchCalls: string[];

  beforeEach(() => {
    for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
    fetchCalls = [];
    globalThis.fetch = (async (url: string | URL | Request) => {
      fetchCalls.push(String(url));
      return new Response(CLIP);
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  it('inlines a voice message as an audio block, followed by its attachment line', async () => {
    const blocks = await buildBlocks([voiceMessage()]);
    assert.deepEqual(fetchCalls, ['https://cdn.discordapp.example/v1/voice-message.ogg']);
    assert.deepEqual(blocks[0], { type: 'audio', data: CLIP.toString('base64'), mimeType: 'audio/ogg' });
    assert.equal(
      blocks[1]?.text,
      `[audio attachment: voice-message.ogg (audio/ogg, ${CLIP.length}B) — https://cdn.discordapp.example/v1/voice-message.ogg]`,
    );
  });

  it("gives each alias Discord reports its canonical type", async () => {
    for (const [contentType, canonical] of [
      ['audio/mpeg3', 'audio/mpeg'], ['audio/mp3', 'audio/mpeg'], ['audio/x-wav', 'audio/wav'],
      ['audio/x-m4a', 'audio/mp4'], ['audio/opus', 'audio/ogg'], ['audio/webm', 'audio/webm'],
    ]) {
      const blocks = await buildBlocks([voiceMessage({ name: 'clip', contentType })]);
      assert.equal(blocks[0]?.type, 'audio', contentType);
      assert.equal(blocks[0]?.mimeType, canonical, contentType);
    }
  });

  it("goes by the file name's extension when Discord gives no content type, or a generic one", async () => {
    for (const contentType of [null, 'application/octet-stream']) {
      const blocks = await buildBlocks([voiceMessage({ name: 'take two.m4a', contentType } as Partial<DiscordAttachment>)]);
      assert.equal(blocks[0]?.type, 'audio');
      assert.equal(blocks[0]?.mimeType, 'audio/mp4');
    }
  });

  it('keeps the not-inlined marker for an audio type a listening model is not sent', async () => {
    const blocks = await buildBlocks([voiceMessage({ name: 'song.flac', contentType: 'audio/flac' })]);
    assert.deepEqual(fetchCalls, []);
    assert.equal(blocks[0]?.type, 'text');
    assert.match(blocks[0]!.text!, /^\[attachment: song\.flac \(audio\/flac, \d+B\) — not inlined: /);
  });

  it('keeps a marker for a clip over DISCORD_AUDIO_INLINE_MAX_BYTES, without fetching it', async () => {
    process.env.DISCORD_AUDIO_INLINE_MAX_BYTES = '10';
    const blocks = await buildBlocks([voiceMessage()]);
    assert.deepEqual(fetchCalls, []);
    assert.match(blocks[0]!.text!, /over the 10B audio cap — not inlined/);
  });

  it('keeps a marker when the fetched clip is larger than the cap its declared size passed', async () => {
    process.env.DISCORD_AUDIO_INLINE_MAX_BYTES = String(CLIP.length - 1);
    const blocks = await buildBlocks([voiceMessage({ size: 5 })]);
    assert.equal(blocks[0]?.type, 'text');
    assert.match(blocks[0]!.text!, /as fetched\) could not be inlined/);
  });

  it('leaves audio as a link with DISCORD_AUDIO_INLINE=off', async () => {
    process.env.DISCORD_AUDIO_INLINE = 'off';
    const blocks = await buildBlocks([voiceMessage()]);
    assert.deepEqual(fetchCalls, []);
    assert.match(blocks[0]!.text!, /^\[attachment: voice-message\.ogg \(audio\/ogg, \d+B\) — not inlined: /);
  });

  it('is left out, with a note, by the resend a host refusal triggers (#105)', async () => {
    const blocks = await buildBlocks([voiceMessage()]);
    const { content, replaced } = withoutInlineMedia(blocks as never);
    assert.equal(replaced, 1);
    assert.match((content[0] as Block).text!, /^\[audio omitted: the host refused this message with the audio inline/);
    assert.equal((content[1] as Block).text, blocks[1]!.text);
  });
});
