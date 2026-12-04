import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  IS_COMPONENTS_V2_FLAG,
  NON_SYSTEM_MESSAGE_TYPES,
  V2ComponentType,
  extractComponentsV2Text,
  hasComponentsV2Flag,
  isSystemMessageType,
} from '../src/components-v2.js';

describe('isSystemMessageType (issue #142: message type 19 is Reply, not a system message)', () => {
  it('treats Default (0), Reply (19), ChatInputCommand (20), and ContextMenuCommand (23) as non-system', () => {
    for (const type of [0, 19, 20, 23]) {
      assert.equal(NON_SYSTEM_MESSAGE_TYPES.has(type), true, `type ${type} is non-system`);
      assert.equal(isSystemMessageType(type), false, `type ${type} must not render as [system message: type ${type}]`);
    }
  });

  it('treats genuine Discord system notices as system types', () => {
    // Pin (6), UserJoin (7), GuildBoost (8), ThreadCreated (18), AutoMod (24), PollResult (46)
    for (const type of [1, 2, 4, 6, 7, 8, 9, 10, 11, 12, 18, 21, 24, 46]) {
      assert.equal(isSystemMessageType(type), true, `type ${type} should be system`);
    }
  });
});

describe('hasComponentsV2Flag', () => {
  it('detects IsComponentsV2 (1 << 15 = 32768) across numeric, bigint, and BitField-like shapes', () => {
    assert.equal(IS_COMPONENTS_V2_FLAG, 32768);
    assert.equal(hasComponentsV2Flag(32768), true);
    assert.equal(hasComponentsV2Flag(32768 | 64), true);
    assert.equal(hasComponentsV2Flag(0), false);
    assert.equal(hasComponentsV2Flag(64), false);

    assert.equal(hasComponentsV2Flag(32768n), true);
    assert.equal(hasComponentsV2Flag(64n), false);

    assert.equal(hasComponentsV2Flag({ has: (bit: number) => bit === 32768 }), true);
    assert.equal(hasComponentsV2Flag({ has: () => false }), false);
    assert.equal(hasComponentsV2Flag({ bitfield: 32768 }), true);
    assert.equal(hasComponentsV2Flag({ bitfield: 32768n }), true);
    assert.equal(hasComponentsV2Flag({ bitfield: 0 }), false);

    assert.equal(hasComponentsV2Flag(null), false);
    assert.equal(hasComponentsV2Flag(undefined), false);
    assert.equal(hasComponentsV2Flag('32768'), false);
  });
});

describe('extractComponentsV2Text', () => {
  it('extracts top-level TextDisplay (type 10) components in order', () => {
    const text = extractComponentsV2Text([
      { type: V2ComponentType.TextDisplay, content: 'First paragraph' },
      { type: V2ComponentType.Separator, divider: true, spacing: 1 },
      { type: V2ComponentType.TextDisplay, content: 'Second paragraph' },
    ], { flags: IS_COMPONENTS_V2_FLAG });
    assert.equal(text, 'First paragraph\nSecond paragraph');
  });

  it('extracts nested text from Container (type 17) and Section (type 9) while ignoring accessories and buttons', () => {
    const components = [
      {
        type: V2ComponentType.Container,
        accent_color: 0x5865f2,
        components: [
          { type: V2ComponentType.TextDisplay, content: '## Status Report' },
          {
            type: V2ComponentType.Section,
            components: [
              { type: V2ComponentType.TextDisplay, content: 'Build passed on `main`.' },
              { type: V2ComponentType.TextDisplay, content: 'Ping <@123456789012345678> for deploy.' },
            ],
            accessory: {
              type: V2ComponentType.Thumbnail,
              media: { url: 'https://cdn.discordapp.com/attachments/1/2/icon.png' },
              description: 'Status icon',
            },
          },
          {
            type: V2ComponentType.ActionRow,
            components: [
              { type: V2ComponentType.Button, style: 1, label: 'Approve', custom_id: 'approve' },
              { type: V2ComponentType.Button, style: 4, label: 'Cancel', custom_id: 'cancel' },
            ],
          },
        ],
      },
    ];
    assert.equal(
      extractComponentsV2Text(components, { flags: IS_COMPONENTS_V2_FLAG }),
      '## Status Report\nBuild passed on `main`.\nPing <@123456789012345678> for deploy.',
    );
  });

  it('does not leak labels from legacy ActionRow / Button / Select components', () => {
    const legacy = [
      {
        type: V2ComponentType.ActionRow,
        components: [
          { type: V2ComponentType.Button, style: 1, label: 'Click me', custom_id: 'btn1' },
          { type: 3, custom_id: 'sel1', placeholder: 'Pick one' },
        ],
      },
    ];
    assert.equal(extractComponentsV2Text(legacy), '');
  });

  it('supports discord.js wrapper objects storing fields under .data', () => {
    const wrapped = [
      {
        data: {
          type: V2ComponentType.Container,
          components: [
            { data: { type: V2ComponentType.TextDisplay, content: 'Wrapped container text' } },
          ],
        },
      },
    ];
    assert.equal(extractComponentsV2Text(wrapped), 'Wrapped container text');
  });

  it('produces clean fallback notes for media-only Components V2 messages', () => {
    assert.equal(
      extractComponentsV2Text([
        {
          type: V2ComponentType.MediaGallery,
          items: [
            { media: { url: 'https://cdn.discordapp.com/a.png' }, description: 'Architecture diagram' },
            { media: { url: 'https://cdn.discordapp.com/b.png' }, description: 'Benchmarks' },
          ],
        },
      ]),
      '[media: Architecture diagram]\n[media: Benchmarks]',
    );

    assert.equal(
      extractComponentsV2Text([
        {
          type: V2ComponentType.MediaGallery,
          items: [{ media: { url: 'https://cdn.discordapp.com/a.png' } }],
        },
      ]),
      '[1 media item]',
    );

    assert.equal(
      extractComponentsV2Text([
        {
          type: V2ComponentType.File,
          name: 'report.pdf',
          file: { url: 'https://cdn.discordapp.com/attachments/1/2/report.pdf' },
        },
      ]),
      '[file: report.pdf]',
    );

    assert.equal(
      extractComponentsV2Text([
        {
          type: V2ComponentType.File,
          file: { url: 'https://cdn.discordapp.com/attachments/1/2/logs%202026.txt?ex=abc' },
        },
      ]),
      '[file: logs 2026.txt]',
    );
  });

  it('prefers TextDisplay content when both text and media components are present', () => {
    const text = extractComponentsV2Text([
      { type: V2ComponentType.TextDisplay, content: 'See attached report' },
      { type: V2ComponentType.File, name: 'report.pdf', file: { url: 'https://example.com/report.pdf' } },
    ]);
    assert.equal(text, 'See attached report');
  });

  it('skips blank TextDisplays while preserving meaningful indentation', () => {
    const text = extractComponentsV2Text([
      { type: V2ComponentType.TextDisplay, content: '   \n\t  ' },
      { type: V2ComponentType.TextDisplay, content: '  indented line' },
      { type: V2ComponentType.TextDisplay, content: '' },
    ]);
    assert.equal(text, '  indented line');
  });

  it('handles empty, null, malformed, and cyclic component graphs safely', () => {
    assert.equal(extractComponentsV2Text(null), '');
    assert.equal(extractComponentsV2Text(undefined), '');
    assert.equal(extractComponentsV2Text([]), '');
    assert.equal(extractComponentsV2Text([null, 42, 'bad', {}, { type: 'not-a-number' }]), '');

    const cyclic: Record<string, unknown> = { type: V2ComponentType.Container, components: [] };
    (cyclic.components as unknown[]).push(
      { type: V2ComponentType.TextDisplay, content: 'Before cycle' },
      cyclic,
    );
    const out = extractComponentsV2Text([cyclic]);
    assert.ok(out.startsWith('Before cycle'));
  });
});
