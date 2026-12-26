/** Truncate a string to `max` characters, appending ellipsis if cut. */
export function truncate(text: string, max = 4096): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Escape characters special to Telegram HTML parse mode. */
export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Palette emoji dễ phân biệt, không ZWJ/skin-tone.
 */
export const SENDER_EMOJI_PALETTE: readonly string[] = [
  '🔴', '🟠', '🟡', '🟢', '🔵', '🟣', '🟤', '⚫',
  '🧡', '💛', '💚', '💙', '💜', '🖤', '🤍', '🤎',
  '🐶', '🐱', '🐭', '🐹', '🐰', '🦊', '🐻', '🐼',
  '🐨', '🐯', '🦁', '🐮', '🐷', '🐸', '🐵', '🐔',
  '🐧', '🐦', '🦆', '🦅', '🦉', '🐝', '🦋', '🐢',
  '🐙', '🐬', '🐳', '🐘', '🍎', '🍊', '🍋', '🍇',
  '🍓', '🍒', '🍑', '🍍', '🥑', '🥕', '🌽', '🍄',
  '🚀', '⛵', '🚲', '⚽', '🎯', '🎨', '🎸', '💎',
];

export type SenderIconResolver = (uid: string) => string | undefined;

let _senderIconResolver: SenderIconResolver | null = null;

export function setSenderIconResolver(resolver: SenderIconResolver | null): void {
  _senderIconResolver = resolver;
}

/**
 * Hash ổn định (FNV-1a 32-bit unsigned), map UID thành emoji trong palette.
 * Nếu có custom resolver và trả về icon hợp lệ (chuỗi không rỗng), ưu tiên dùng icon này.
 * UID rỗng → fallback '⚪', không throw.
 */
export function senderEmoji(uid: string): string {
  if (!uid) return '⚪';
  const custom = _senderIconResolver?.(uid)?.trim();
  if (custom) return custom;

  let hash = 0x811c9dc5;
  for (let i = 0; i < uid.length; i++) {
    hash ^= uid.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  const idx = (hash >>> 0) % SENDER_EMOJI_PALETTE.length;
  return SENDER_EMOJI_PALETTE[idx]!;
}

/**
 * Apply Zalo mention metadata to a plain-text message body, returning an
 * HTML-escaped string with each mention span wrapped in `<b>` tags.
 *
 * @param text     Raw (unescaped) message content.
 * @param mentions Array of {pos, len, type} from TGroupMessage.mentions.
 */
export function applyMentionsHtml(
  text: string,
  mentions: ReadonlyArray<{ pos: number; len: number; type: number }>,
): string {
  if (!mentions.length) return escapeHtml(text);

  const sorted = [...mentions].sort((a, b) => a.pos - b.pos);
  let result = '';
  let cursor = 0;

  for (const m of sorted) {
    // Guard against out-of-range or overlapping mentions
    if (m.pos < cursor || m.pos >= text.length) continue;
    if (m.pos > cursor) result += escapeHtml(text.slice(cursor, m.pos));
    const span = text.slice(m.pos, m.pos + m.len);
    result += `<b>${escapeHtml(span)}</b>`;
    cursor = m.pos + m.len;
  }

  if (cursor < text.length) result += escapeHtml(text.slice(cursor));
  return result;
}

// ── Zalo rich text markup ────────────────────────────────────────────────────

/** Zalo style code → HTML tag mapping (only tags valid in Telegram HTML mode). */
const ZALO_STYLE_TAGS: Readonly<Record<string, string>> = {
  b: 'b',
  i: 'i',
  u: 'u',
  s: 's',
};

export interface ZaloStyle {
  start: number;
  len: number;
  /** 'b' | 'i' | 'u' | 's' | 'c_xxxxxx' | 'f_xx' | 'lst_x' | 'ind_xx' */
  st: string;
}

/** Keep the link outside styles, splitting crossing styles into properly nested tags. */
export function applyZaloMarkupHtml(
  text: string,
  mentions?: ReadonlyArray<{ pos: number; len: number; href?: string }>,
  styles?: ReadonlyArray<ZaloStyle>,
): string {
  const events = new Map<number, Array<{ tag: string; delta: number }>>();
  function add(start: number, len: number, tag: string) {
    if (!Number.isInteger(start) || !Number.isInteger(len) || len <= 0 || start < 0 || start >= text.length) return;
    const end = Math.min(start + len, text.length);
    if (!events.has(start)) events.set(start, []);
    if (!events.has(end)) events.set(end, []);
    events.get(start)!.push({ tag, delta: 1 });
    events.get(end)!.push({ tag, delta: -1 });
  }
  for (const s of styles ?? []) {
    if (s && Object.hasOwn(ZALO_STYLE_TAGS, s.st)) add(s.start, s.len, ZALO_STYLE_TAGS[s.st]!);
  }
  for (const m of mentions ?? []) {
    add(m.pos, m.len, 'b');
    if (m.href && /^https:\/\/t\.me\/c\/[1-9]\d*\/[1-9]\d*$/.test(m.href)) {
      add(m.pos, m.len, `a href="${m.href}"`);
    }
  }
  const active = new Map<string, number>();
  let stack: string[] = [];
  let result = '';
  let cursor = 0;
  for (const pos of [...events.keys()].sort((a, b) => a - b)) {
    result += escapeHtml(text.slice(cursor, pos));
    cursor = pos;
    for (const { tag, delta } of events.get(pos)!) {
      const count = (active.get(tag) ?? 0) + delta;
      if (count) active.set(tag, count);
      else active.delete(tag);
    }
    const next = [...active.keys()].sort(); // a href, b, i, s, u
    let same = 0;
    while (same < stack.length && stack[same] === next[same]) same++;
    for (const tag of stack.slice(same).reverse()) result += `</${tag.split(' ')[0]}>`;
    for (const tag of next.slice(same)) result += `<${tag}>`;
    stack = next;
  }
  return result + escapeHtml(text.slice(cursor));
}

/**
 * Format a group message as:
 *   [Emoji ]<b>SenderName:</b>
 *   content…
 */
export function formatGroupMsg(senderName: string, content: string, senderUid?: string): string {
  const prefix = senderUid ? `${senderEmoji(senderUid)} ` : '';
  return `${prefix}<b>${escapeHtml(truncate(senderName, 64))}:</b>\n${escapeHtml(truncate(content))}`;
}

/**
 * Format a group message with pre-escaped HTML body (e.g. when mention spans
 * have already been wrapped in <b> tags).
 */
export function formatGroupMsgHtml(senderName: string, bodyHtml: string, senderUid?: string): string {
  const prefix = senderUid ? `${senderEmoji(senderUid)} ` : '';
  return `${prefix}<b>${escapeHtml(truncate(senderName, 64))}:</b>\n${bodyHtml}`;
}

/** Caption for group media (just bold sender name, with optional emoji prefix). */
export function groupCaption(senderName: string, senderUid?: string): string {
  const prefix = senderUid ? `${senderEmoji(senderUid)} ` : '';
  return `${prefix}<b>${escapeHtml(truncate(senderName, 64))}</b>`;
}

/** The private topic already names the peer. Only other group members need a sender label. */
export function bridgePresentation(isGroup: boolean, isSelf: boolean, name: string, uid?: string) {
  const showSender = isGroup && !isSelf;
  const label = showSender ? groupCaption(name, uid) : '';
  return {
    text: (html: string) => showSender ? formatGroupMsgHtml(name, html, uid) : html,
    media: (html = '', separator = '\n') => label && html ? label + separator + html : label || html,
  };
}

/**
 * Format a Telegram Topic name:
 *   👤 Name  (DM)
 *   👥 Name  (Group)
 * Telegram's max topic name length is 128 chars.
 */
export function topicName(name: string, type: 0 | 1): string {
  return `${type === 1 ? '👥' : '👤'} ${name}`.slice(0, 128);
}
