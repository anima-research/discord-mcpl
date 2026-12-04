/**
 * Discord Components V2 text extraction and message-type classification.
 *
 * Discord Components V2 messages (flagged with `MessageFlags.IsComponentsV2`,
 * bit 1 << 15 = 32768) carry empty `content` and place their body inside
 * layout components such as TextDisplay (10), Section (9), and Container (17).
 *
 * Pure module (no discord.js runtime dependency) so both the adapter and
 * standalone tests can import it directly.
 */

/** `MessageFlags.IsComponentsV2` (1 << 15). */
export const IS_COMPONENTS_V2_FLAG = 1 << 15;

/** Discord API v10 component types relevant to Components V2 extraction. */
export const V2ComponentType = {
  ActionRow: 1,
  Button: 2,
  Section: 9,
  TextDisplay: 10,
  Thumbnail: 11,
  MediaGallery: 12,
  File: 13,
  Separator: 14,
  Container: 17,
} as const;

/**
 * Discord message types authored by a user or bot rather than generated as
 * a system notice (matches discord.js `NON_SYSTEM_MESSAGE_TYPES`):
 * - 0: Default
 * - 19: Reply
 * - 20: ChatInputCommand
 * - 23: ContextMenuCommand
 */
export const NON_SYSTEM_MESSAGE_TYPES: ReadonlySet<number> = new Set([0, 19, 20, 23]);

export function isSystemMessageType(type: number): boolean {
  return !NON_SYSTEM_MESSAGE_TYPES.has(type);
}

/** True when `flags` (a number, bigint, or discord.js BitField-like object) has `IsComponentsV2`. */
export function hasComponentsV2Flag(flags: unknown): boolean {
  if (typeof flags === 'number') {
    return (flags & IS_COMPONENTS_V2_FLAG) !== 0;
  }
  if (typeof flags === 'bigint') {
    return (flags & BigInt(IS_COMPONENTS_V2_FLAG)) !== 0n;
  }
  if (typeof flags === 'object' && flags !== null) {
    const obj = flags as { has?: unknown; bitfield?: unknown };
    if (typeof obj.has === 'function') {
      try {
        return Boolean((obj.has as (bit: number) => unknown)(IS_COMPONENTS_V2_FLAG));
      } catch {
        return false;
      }
    }
    if (typeof obj.bitfield === 'number') {
      return (obj.bitfield & IS_COMPONENTS_V2_FLAG) !== 0;
    }
    if (typeof obj.bitfield === 'bigint') {
      return (obj.bitfield & BigInt(IS_COMPONENTS_V2_FLAG)) !== 0n;
    }
  }
  return false;
}

const MAX_COMPONENT_DEPTH = 16;

function componentField(node: Record<string, unknown>, key: string): unknown {
  if (key in node && node[key] !== undefined) return node[key];
  const data = node.data;
  if (typeof data === 'object' && data !== null && !Array.isArray(data)) {
    return (data as Record<string, unknown>)[key];
  }
  return undefined;
}

function fileDisplayName(node: Record<string, unknown>): string | null {
  const name = componentField(node, 'name');
  if (typeof name === 'string' && name.trim().length > 0) return name.trim();
  const file = componentField(node, 'file');
  if (typeof file === 'object' && file !== null) {
    const url = (file as Record<string, unknown>).url;
    if (typeof url === 'string' && url.length > 0) {
      try {
        const pathname = new URL(url).pathname;
        const base = pathname.split('/').filter(Boolean).pop();
        if (base) return decodeURIComponent(base);
      } catch {
        // Non-URL string; ignore.
      }
    }
  }
  return null;
}

function collectComponentsV2(
  components: readonly unknown[],
  texts: string[],
  mediaNotes: string[],
  depth: number,
): void {
  if (depth > MAX_COMPONENT_DEPTH) return;
  for (const raw of components) {
    if (typeof raw !== 'object' || raw === null) continue;
    const node = raw as Record<string, unknown>;
    const type = componentField(node, 'type');
    if (typeof type !== 'number') continue;

    switch (type) {
      case V2ComponentType.TextDisplay: {
        const content = componentField(node, 'content');
        if (typeof content === 'string' && content.trim().length > 0) {
          texts.push(content);
        }
        break;
      }
      case V2ComponentType.Section:
      case V2ComponentType.Container: {
        const children = componentField(node, 'components');
        if (Array.isArray(children)) {
          collectComponentsV2(children, texts, mediaNotes, depth + 1);
        }
        break;
      }
      case V2ComponentType.MediaGallery: {
        const items = componentField(node, 'items');
        if (Array.isArray(items) && items.length > 0) {
          const descriptions: string[] = [];
          for (const item of items) {
            if (typeof item !== 'object' || item === null) continue;
            const desc = (item as Record<string, unknown>).description;
            if (typeof desc === 'string' && desc.trim().length > 0) {
              descriptions.push(desc.trim());
            }
          }
          if (descriptions.length > 0) {
            mediaNotes.push(descriptions.map((d) => `[media: ${d}]`).join('\n'));
          } else {
            mediaNotes.push(`[${items.length} media item${items.length === 1 ? '' : 's'}]`);
          }
        }
        break;
      }
      case V2ComponentType.File: {
        const name = fileDisplayName(node);
        mediaNotes.push(name ? `[file: ${name}]` : '[file]');
        break;
      }
      // Legacy interactive components (ActionRow=1, Button=2, selects 3..8) and
      // visual-only components (Thumbnail=11, Separator=14) do not carry
      // primary message text.
      default:
        break;
    }
  }
}

/**
 * Extract readable text from Discord Components V2 layout components
 * (`TextDisplay`, `Section`, `Container`, and media-only fallback notes for
 * `MediaGallery`/`File`).
 *
 * Legacy ActionRow/Button/Select components are ignored so button labels are
 * never mistaken for message text.
 */
export function extractComponentsV2Text(
  components: readonly unknown[] | null | undefined,
  _opts: { flags?: unknown } = {},
): string {
  if (!Array.isArray(components) || components.length === 0) return '';
  const texts: string[] = [];
  const mediaNotes: string[] = [];
  collectComponentsV2(components, texts, mediaNotes, 0);
  if (texts.length > 0) return texts.join('\n');
  if (mediaNotes.length > 0) return mediaNotes.join('\n');
  return '';
}
