import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from 'fs';
import { gzipSync, gunzipSync } from 'zlib';

/**
 * Track Zalo message IDs recently recalled from Telegram side.
 * The undo event handler checks this to avoid sending duplicate
 * \"🗑 đã thu hồi\" notifications for recalls we initiated ourselves.
 */
export const recentlyRecalledMsgIds = new Set<string>();
export function markRecalled(msgId: string): void {
  recentlyRecalledMsgIds.add(msgId);
  setTimeout(() => recentlyRecalledMsgIds.delete(msgId), 5_000);
}
import path from 'path';
import { config } from './config.js';

// ── Types ─────────────────────────────────────────────────────────────────────

export interface TopicEntry {
  topicId: number;
  zaloId:  string;   // threadId (UID for DMs, groupId for groups)
  type:    0 | 1;    // 0 = ThreadType.User, 1 = ThreadType.Group
  name:    string;   // contact name or group name
}

export interface PendingNamePromptEntry {
  topicId: number;
  zaloId: string;
  promptMsgId: number;
  createdAt: number;
}

export interface KpTopicEntry {
  topicId: number;
  name: string;
  url: string;
  zaloId?: string;
  type?: 0 | 1;
  addedAt: number;
}

interface StoreData {
  /** topicId (as string key) → entry */
  topics:    Record<string, TopicEntry>;
  /** `${type}:${zaloId}` → topicId */
  zaloIndex: Record<string, number>;
  /** peer UID → manual DM display name override */
  dmNameOverrides?: Record<string, string>;
  /** peer UID → manual custom user icon/emoji */
  userIcons?: Record<string, string>;
  /** topicId (as string key) → pending name prompt metadata */
  pendingNamePrompts?: Record<string, PendingNamePromptEntry>;
  /** topicId (as string key) → tracked khac phuc topics */
  kpTopics?: Record<string, KpTopicEntry>;
}

// ── Internal ──────────────────────────────────────────────────────────────────

const filePath = path.resolve(config.dataDir, 'topics.json');

function load(): StoreData {
  if (!existsSync(filePath)) return { topics: {}, zaloIndex: {} };
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as StoreData;
  } catch {
    return { topics: {}, zaloIndex: {} };
  }
}

function persist(data: StoreData): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = filePath + '.tmp';
  writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  renameSync(tmpPath, filePath);
}

function zaloKey(zaloId: string, type: 0 | 1): string {
  return `${type}:${zaloId}`;
}

// ── Public API ────────────────────────────────────────────────────────────────

let _data: StoreData = load();

export const store = {
  /** Find an existing Telegram topic ID for a given Zalo conversation. */
  getTopicByZalo(zaloId: string, type: 0 | 1): number | undefined {
    return _data.zaloIndex[zaloKey(zaloId, type)];
  },

  /** Look up the Zalo conversation linked to a Telegram topic. */
  getEntryByTopic(topicId: number): TopicEntry | undefined {
    return _data.topics[String(topicId)];
  },

  /** Get the manually confirmed display name for a DM peer, if any. */
  getDmNameOverride(zaloId: string): string | undefined {
    return _data.dmNameOverrides?.[zaloId];
  },

  /** Get manual custom icon for a Zalo user UID, if any. */
  getUserIcon(uid: string): string | undefined {
    return _data.userIcons?.[uid];
  },

  /** Persist a manual custom icon for a Zalo user UID. */
  setUserIcon(uid: string, icon: string): void {
    const cleanIcon = icon.trim();
    if (!cleanIcon) return;
    if (!_data.userIcons) _data.userIcons = {};
    if (_data.userIcons[uid] !== cleanIcon) {
      _data.userIcons[uid] = cleanIcon;
      persist(_data);
    }
  },

  /** Delete manual custom icon for a Zalo user UID. Returns true if existed and removed. */
  deleteUserIcon(uid: string): boolean {
    if (!_data.userIcons?.[uid]) return false;
    delete _data.userIcons[uid];
    persist(_data);
    return true;
  },

  /** Get all stored manual custom user icons. */
  getAllUserIcons(): Record<string, string> {
    return { ...(_data.userIcons ?? {}) };
  },

  /** Persist a manual display-name override for a DM peer. */
  setDmNameOverride(zaloId: string, name: string): void {
    const cleanName = name.trim();
    if (!cleanName) return;

    let changed = false;
    if (!_data.dmNameOverrides) _data.dmNameOverrides = {};
    if (_data.dmNameOverrides[zaloId] !== cleanName) {
      _data.dmNameOverrides[zaloId] = cleanName;
      changed = true;
    }

    for (const entry of Object.values(_data.topics)) {
      if (entry.type !== 0 || entry.zaloId !== zaloId || entry.name === cleanName) continue;
      entry.name = cleanName;
      changed = true;
    }

    if (changed) persist(_data);
  },

  /** Persist a new topic ↔ Zalo mapping. */
  set(entry: TopicEntry): void {
    _data.topics[String(entry.topicId)] = entry;
    _data.zaloIndex[zaloKey(entry.zaloId, entry.type)] = entry.topicId;
    persist(_data);
  },

  /** Update the stored display name for an existing topic mapping. */
  updateName(topicId: number, name: string): void {
    const entry = _data.topics[String(topicId)];
    if (!entry || entry.name === name) return;
    entry.name = name;
    persist(_data);
  },

  /** All entries (for diagnostics). */
  all(): TopicEntry[] {
    return Object.values(_data.topics);
  },

  /** Record a pending prompt asking the user to provide a DM display name. */
  setPendingNamePrompt(entry: PendingNamePromptEntry): void {
    if (!_data.pendingNamePrompts) _data.pendingNamePrompts = {};
    _data.pendingNamePrompts[String(entry.topicId)] = entry;
    persist(_data);
  },

  /** Look up a pending name prompt by topic ID. */
  getPendingNamePrompt(topicId: number): PendingNamePromptEntry | undefined {
    return _data.pendingNamePrompts?.[String(topicId)];
  },

  /** Clear a pending name prompt for a topic. */
  clearPendingNamePrompt(topicId: number): void {
    if (!_data.pendingNamePrompts?.[String(topicId)]) return;
    delete _data.pendingNamePrompts[String(topicId)];
    persist(_data);
  },

  /** Add or update a tracked khac phuc topic. */
  upsertKpTopic(entry: KpTopicEntry): void {
    if (!_data.kpTopics) _data.kpTopics = {};
    _data.kpTopics[String(entry.topicId)] = entry;
    persist(_data);
  },

  /** Remove one tracked khac phuc topic by topicId. */
  removeKpTopic(topicId: number): KpTopicEntry | undefined {
    const entry = _data.kpTopics?.[String(topicId)];
    if (!entry) return undefined;
    delete _data.kpTopics![String(topicId)];
    persist(_data);
    return entry;
  },

  /** Remove all tracked khac phuc topics. */
  clearAllKpTopics(): number {
    const count = Object.keys(_data.kpTopics ?? {}).length;
    if (count === 0) return 0;
    _data.kpTopics = {};
    persist(_data);
    return count;
  },

  /** List tracked khac phuc topics. */
  listKpTopics(): KpTopicEntry[] {
    return Object.values(_data.kpTopics ?? {}).sort((a, b) => a.addedAt - b.addedAt);
  },

  /** Remove a mapping by Telegram topicId. Returns the removed entry or undefined. */
  remove(topicId: number): TopicEntry | undefined {
    const entry = _data.topics[String(topicId)];
    if (!entry) return undefined;
    delete _data.topics[String(topicId)];
    const key = zaloKey(entry.zaloId, entry.type);
    if (_data.zaloIndex[key] === topicId) {
      delete _data.zaloIndex[key];
    }
    if (_data.pendingNamePrompts?.[String(topicId)]) {
      delete _data.pendingNamePrompts[String(topicId)];
    }
    if (_data.kpTopics?.[String(topicId)]) {
      delete _data.kpTopics[String(topicId)];
    }
    persist(_data);
    return entry;
  },

  /** Re-read from disk (useful after external edits). */
  reload(): void {
    _data = load();
  },

  stats(): { topics: number; sizeBytes: number; pendingPrompts: number; overrides: number; kpTopics: number; userIcons: number } {
    const raw = JSON.stringify(_data);
    return {
      topics: Object.keys(_data.topics).length,
      sizeBytes: raw.length,
      pendingPrompts: Object.keys(_data.pendingNamePrompts ?? {}).length,
      overrides: Object.keys(_data.dmNameOverrides ?? {}).length,
      kpTopics: Object.keys(_data.kpTopics ?? {}).length,
      userIcons: Object.keys(_data.userIcons ?? {}).length,
    };
  },
};


export const pendingNamePromptStore = {
  getByTopicId(topicId: number): PendingNamePromptEntry | undefined {
    return store.getPendingNamePrompt(topicId);
  },

  getPendingNamePrompt(topicId: number): PendingNamePromptEntry | undefined {
    return store.getPendingNamePrompt(topicId);
  },

  set(entry: PendingNamePromptEntry): void {
    store.setPendingNamePrompt(entry);
  },

  setPendingNamePrompt(entry: PendingNamePromptEntry): void {
    store.setPendingNamePrompt(entry);
  },

  clearByTopicId(topicId: number): void {
    store.clearPendingNamePrompt(topicId);
  },

  clearPendingNamePrompt(topicId: number): void {
    store.clearPendingNamePrompt(topicId);
  },

  stats(): { pendingPrompts: number } {
    return { pendingPrompts: Object.keys(_data.pendingNamePrompts ?? {}).length };
  },
};

// ── Message ID mapping (in-memory, not persisted) ─────────────────────────────

/**
 * Data needed to quote a Zalo message when replying.
 * Field names match what zca-js sendMessage reads from the `quote` param.
 */
export interface ZaloQuoteData {
  msgId:    string;
  cliMsgId: string;
  uidFrom:  string;
  ts:       string;
  msgType:  string;
  content:  string | Record<string, unknown>;
  ttl:      number;
  /** The Zalo conversation ID (group ID or peer UID) this message belongs to. */
  zaloId:   string;
  /** 0 = DM, 1 = Group */
  threadType: 0 | 1;
}

export interface MsgSearchHit {
  tgMsgId: number;
  quote: ZaloQuoteData;
  text: string;
  snippet: string;
}

function normalizeMessageSearchValue(value: string): string {
  return value
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{Mn}/gu, '')
    .replace(/đ/g, 'd')
    .trim();
}

function collectSearchableStrings(value: unknown, sink: string[]): void {
  if (value == null) return;
  if (typeof value === 'string') {
    const text = value.trim();
    if (text) sink.push(text);
    return;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    sink.push(String(value));
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectSearchableStrings(item, sink);
    return;
  }
  if (typeof value === 'object') {
    for (const child of Object.values(value as Record<string, unknown>)) {
      collectSearchableStrings(child, sink);
    }
  }
}

function extractQuoteSearchText(content: ZaloQuoteData['content']): string {
  const values: string[] = [];
  collectSearchableStrings(content, values);
  return [...new Set(values)].join(' • ');
}

function buildMessageSearchSnippet(text: string): string {
  return text.length > 180 ? `${text.slice(0, 177)}…` : text;
}

const MSG_CACHE_MAX = 10000;

// ── Persistence helpers for msgStore ─────────────────────────────────────────
//
// On-disk format v2 (compact):
//   {
//     "v": 2,
//     "s": [str0, str1, ...],          ← string intern table
//     "p": [[zaloMsgId, tgMsgId], ...] ← pairs (same as v1)
//     "q": [[tgMsgId, msgId, cliMsgId, uidFromIdx, ts, msgTypeIdx,
//             content, ttl, zaloIdIdx, threadType], ...]
//   }
//   *Idx values are integer indices into s[].
//   Saves ~40-60% vs v1 by eliminating repeated field names and interning
//   zaloId / uidFrom / msgType strings (high repetition across entries).
//   Backward-compatible: v1 files without "v" field load fine.

interface MsgMapV1 {
  pairs:  [string, number][];
  quotes: [number, ZaloQuoteData][];
}
interface MsgMapV2 {
  v: 2;
  s: string[];
  p: [string, number][];
  q: [number, string, string, number, string, number, string | Record<string, unknown>, number, number, 0 | 1][];
}
type MsgMapFile = MsgMapV1 | MsgMapV2;

interface MsgMapData {
  pairs:  [string, number][];
  quotes: [number, ZaloQuoteData][];
}

const _msgMapFile = path.resolve(config.dataDir, 'msg-map.json');

function _loadMsgMap(): MsgMapData {
  if (!existsSync(_msgMapFile)) return { pairs: [], quotes: [] };
  try {
    let buf = readFileSync(_msgMapFile);
    // Detect gzip by magic bytes 0x1F 0x8B
    if (buf[0] === 0x1F && buf[1] === 0x8B) buf = gunzipSync(buf);
    const raw = JSON.parse(buf.toString('utf8')) as MsgMapFile;
    // v2 compact format
    if ('v' in raw && raw.v === 2) {
      const { s, p, q } = raw;
      // Filter out sentinel "0" / empty pairs (came from undefined realMsgId)
      const pairs = p.filter(([k]) => k && k !== '0');
      const quotes: [number, ZaloQuoteData][] = q.map(
        ([tgId, msgId, cliMsgId, uidIdx, ts, typeIdx, content, ttl, zaloIdx, threadType]) => [
          tgId,
          {
            msgId,
            cliMsgId,
            uidFrom:    s[uidIdx]!,
            ts,
            msgType:    s[typeIdx]!,
            content,
            ttl,
            zaloId:     s[zaloIdx]!,
            threadType,
          } satisfies ZaloQuoteData,
        ],
      );
      return { pairs, quotes };
    }
    // v1 legacy format — also filter zeros
    const v1 = raw as MsgMapData;
    return { pairs: v1.pairs.filter(([k]) => k && k !== '0'), quotes: v1.quotes };
  } catch { return { pairs: [], quotes: [] }; }
}

let _msgPersistTimer: ReturnType<typeof setTimeout> | null = null;
function _scheduleMsgPersist(): void {
  if (_msgPersistTimer) return;
  _msgPersistTimer = setTimeout(() => {
    _msgPersistTimer = null;
    try {
      mkdirSync(path.dirname(_msgMapFile), { recursive: true });

      // Build string intern table: collect all zaloId, uidFrom, msgType values
      const _internMap = new Map<string, number>();
      const _intern: string[] = [];
      const _idx = (s: string): number => {
        let i = _internMap.get(s);
        if (i === undefined) { i = _intern.length; _internMap.set(s, i); _intern.push(s); }
        return i;
      };

      const q: MsgMapV2['q'] = [];
      for (const [tgId, qt] of _tgToQuote) {
        q.push([
          tgId,
          qt.msgId,
          qt.cliMsgId,
          _idx(qt.uidFrom),
          qt.ts,
          _idx(qt.msgType),
          qt.content,
          qt.ttl,
          _idx(qt.zaloId),
          qt.threadType,
        ]);
      }

      const data: MsgMapV2 = {
        v: 2,
        s: _intern,
        // Skip sentinel "0" / empty keys — they carry no useful information
        p: _msgKeyOrder.filter(k => k && k !== '0').map(k => [k, _zaloToTg.get(k)!] as [string, number]),
        q,
      };
      // gzip the JSON — reduces file size ~70% with zero new deps
      const _tmpMsg = _msgMapFile + '.tmp';
      writeFileSync(_tmpMsg, gzipSync(JSON.stringify(data), { level: 9 }));
      renameSync(_tmpMsg, _msgMapFile);
    } catch (e) {
      console.warn('[msgStore] Failed to persist msg-map:', e);
    }
  }, 1000);
}

// ── In-memory state (pre-loaded from disk) ────────────────────────────────────

/** zaloMsgId → Telegram message_id (used to find TG reply target) */
const _zaloToTg = new Map<string, number>();
/** Telegram message_id → Zalo quote data (used when TG user replies) */
const _tgToQuote = new Map<number, ZaloQuoteData>();
/** Insertion-order keys for eviction */
const _msgKeyOrder: string[] = [];
/** Số lượng zaloMsgId trỏ đến mỗi tgMsgId (để tránh xoá quote sớm) */
const _tgRefCount = new Map<number, number>();

function _evictOne(): void {
  const old = _msgKeyOrder.shift();
  if (!old) return;
  const oldTg = _zaloToTg.get(old);
  _zaloToTg.delete(old);
  if (oldTg !== undefined) {
    const remaining = (_tgRefCount.get(oldTg) ?? 1) - 1;
    if (remaining <= 0) {
      _tgRefCount.delete(oldTg);
      _tgToQuote.delete(oldTg);
    } else {
      _tgRefCount.set(oldTg, remaining);
    }
  }
}

// Load persisted data immediately
{
  const saved = _loadMsgMap();
  for (const [zaloId, tgId] of saved.pairs) {
    if (!_zaloToTg.has(zaloId)) {
      _msgKeyOrder.push(zaloId);
      _tgRefCount.set(tgId, (_tgRefCount.get(tgId) ?? 0) + 1);
    }
    _zaloToTg.set(zaloId, tgId);
  }
  for (const [tgId, quote] of saved.quotes) {
    _tgToQuote.set(tgId, quote);
  }
  // Trim if over limit (file may have grown beyond MSG_CACHE_MAX)
  while (_msgKeyOrder.length > MSG_CACHE_MAX) _evictOne();
}

export const msgStore = {
  /**
   * Save a bidirectional mapping after a Zalo message is forwarded to Telegram.
   * @param tgMsgId      The Telegram message_id of the forwarded message.
   * @param zaloMsgIds   One or more Zalo IDs (msgId, realMsgId) that refer to the same message.
   * @param quote        Data needed to quote this message in future sends.
   */
  save(tgMsgId: number, zaloMsgIds: string[], quote: ZaloQuoteData): void {
    // Drop sentinel "0" and empty IDs — they are realMsgId=0 placeholders,
    // nobody ever queries getTgMsgId("0") so storing them is pure waste.
    const validIds = zaloMsgIds.filter(id => id && id !== '0');
    while (_msgKeyOrder.length + validIds.length > MSG_CACHE_MAX) _evictOne();
    for (const id of validIds) {
      if (!_zaloToTg.has(id)) {
        _tgRefCount.set(tgMsgId, (_tgRefCount.get(tgMsgId) ?? 0) + 1);
        _msgKeyOrder.push(id);
      }
      _zaloToTg.set(id, tgMsgId);
    }
    _tgToQuote.set(tgMsgId, quote);
    _scheduleMsgPersist();
  },

  /** Get the Telegram message_id for a given Zalo message ID. */
  getTgMsgId(zaloMsgId: string): number | undefined {
    return _zaloToTg.get(zaloMsgId);
  },

  /** Get the Zalo quote data for a given Telegram message_id (for TG→Zalo replies). */
  getQuote(tgMsgId: number): ZaloQuoteData | undefined {
    return _tgToQuote.get(tgMsgId);
  },

  /** Search recent bridged messages by textual content stored in quote payloads. */
  searchByContent(query: string, limit = 10): MsgSearchHit[] {
    const normalizedQuery = normalizeMessageSearchValue(query);
    if (!normalizedQuery) return [];

    const hits: MsgSearchHit[] = [];
    for (const [tgMsgId, quote] of [..._tgToQuote.entries()].reverse()) {
      const text = extractQuoteSearchText(quote.content);
      if (!text) continue;
      if (!normalizeMessageSearchValue(text).includes(normalizedQuery)) continue;
      hits.push({ tgMsgId, quote, text, snippet: buildMessageSearchSnippet(text) });
      if (hits.length >= limit) break;
    }
    return hits;
  },

  /** Count how many cached quote entries still contain searchable text. */
  getSearchableCount(): number {
    let count = 0;
    for (const quote of _tgToQuote.values()) {
      if (extractQuoteSearchText(quote.content)) count += 1;
    }
    return count;
  },

  /**
   * Patch quote metadata from a self-echo message.
   * This is crucial for TG→Zalo media messages: initial placeholder quote data
   * (msgType=webchat, content='[Voice]'...) is replaced with the real Zalo
   * payload so later replies render native quote previews in Zalo.
   */
  updateQuoteFromEcho(
    tgMsgId: number,
    patch: Partial<Pick<ZaloQuoteData, 'msgId' | 'cliMsgId' | 'msgType' | 'content' | 'ts' | 'ttl'>>,
  ): void {
    const quote = _tgToQuote.get(tgMsgId);
    if (!quote) return;
    Object.assign(quote, patch);
    _scheduleMsgPersist();
  },

  /**
   * Update the cliMsgId on an existing quote entry.
   * Used when the Zalo echo event provides the real cliMsgId after a TG→Zalo send.
   */
  updateQuoteCliMsgId(tgMsgId: number, cliMsgId: string): void {
    const quote = _tgToQuote.get(tgMsgId);
    if (quote) {
      quote.cliMsgId = cliMsgId;
      _scheduleMsgPersist();
    }
  },

  stats(): { cacheSize: number; keyOrderLen: number; quoteCount: number } {
    return { cacheSize: _zaloToTg.size, keyOrderLen: _msgKeyOrder.length, quoteCount: _tgToQuote.size };
  },
};

// ── User cache (persisted to disk, gzip compact) ──────────────────────────────
//
// On-disk format (user-cache.json.gz):
//   { "u": {"uid":"name",...}, "g": {"groupId":{"normName":"uid",...},...} }
//
// Techniques for minimum file size + maximum read speed:
//   • Flat objects (no per-entry field names) → uid/name stored once
//   • normName pre-computed at write → O(1) Map lookup at read, no re-normalize
//   • gzip level 9 → ~70% smaller (Vietnamese names compress extremely well)
//   • Debounced write (2 s) → batches rapid saves into one write
//   • In-memory Maps → all gets are O(1), disk only read on startup

/**
 * Lightweight cache of Zalo uid ↔ display name.
 * Populated automatically as messages arrive; used to resolve TG @mention text
 * back to a Zalo UID when forwarding TG → Zalo.
 */
const USER_CACHE_MAX  = 5000;
const _uidToName      = new Map<string, string>();
const _normToUid      = new Map<string, string>();
/** zaloId → (normalizedName → uid) — collision-safe per-group lookup */
const _groupNameToUid = new Map<string, Map<string, string>>();

function _normName(name: string): string {
  return name
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{Mn}/gu, '')
    .replace(/đ/g, 'd')
    .replace(/\s+/g, ' ')
    .trim();
}

// ── Persistence helpers ───────────────────────────────────────────────────────

const _userCacheFile = path.resolve(config.dataDir, 'user-cache.json.gz');

interface UserCacheDisk {
  /** uid → displayName */
  u: Record<string, string>;
  /** groupId → { normName → uid } */
  g: Record<string, Record<string, string>>;
}

function _loadUserCache(): void {
  if (!existsSync(_userCacheFile)) return;
  try {
    const raw = JSON.parse(gunzipSync(readFileSync(_userCacheFile)).toString('utf8')) as UserCacheDisk;
    for (const [uid, name] of Object.entries(raw.u ?? {})) {
      _uidToName.set(uid, name);
      _normToUid.set(_normName(name), uid);
    }
    for (const [gid, members] of Object.entries(raw.g ?? {})) {
      const m = new Map<string, string>();
      for (const [norm, uid] of Object.entries(members)) m.set(norm, uid);
      _groupNameToUid.set(gid, m);
    }
    console.log(`[userCache] Loaded ${_uidToName.size} users from disk`);
  } catch (e) {
    console.warn('[userCache] Failed to load cache:', e);
  }
}

let _userCacheDirty  = false;
let _userCacheTimer: ReturnType<typeof setTimeout> | null = null;

function _scheduleUserCachePersist(): void {
  _userCacheDirty = true;
  if (_userCacheTimer) return;
  _userCacheTimer = setTimeout(() => {
    _userCacheTimer = null;
    if (!_userCacheDirty) return;
    _userCacheDirty = false;
    try {
      mkdirSync(path.dirname(_userCacheFile), { recursive: true });
      const disk: UserCacheDisk = { u: {}, g: {} };
      for (const [uid, name] of _uidToName) disk.u[uid] = name;
      for (const [gid, m] of _groupNameToUid) {
        const obj: Record<string, string> = {};
        for (const [norm, uid] of m) obj[norm] = uid;
        disk.g[gid] = obj;
      }
      const _tmpUser = _userCacheFile + '.tmp';
      writeFileSync(_tmpUser, gzipSync(JSON.stringify(disk), { level: 9 }));
      renameSync(_tmpUser, _userCacheFile);
    } catch (e) {
      console.warn('[userCache] Failed to persist:', e);
    }
  }, 2000);
}

// Load from disk on startup
_loadUserCache();

// ── Public API ────────────────────────────────────────────────────────────────

export const userCache = {
  /** Record a Zalo user seen in a received message. */
  save(uid: string, displayName: string): void {
    // Evict oldest only if new uid (avoid eviction on name update)
    if (!_uidToName.has(uid) && _uidToName.size >= USER_CACHE_MAX) {
      const firstUid = _uidToName.keys().next().value;
      if (firstUid) {
        const oldName = _uidToName.get(firstUid);
        _uidToName.delete(firstUid);
        if (oldName) _normToUid.delete(_normName(oldName));
        // Xoá luôn trong _groupNameToUid để tránh rò rỉ
        for (const [, nameMap] of _groupNameToUid) {
          for (const [norm, uid2] of nameMap) {
            if (uid2 === firstUid) { nameMap.delete(norm); break; }
          }
        }
      }
    }
    _uidToName.set(uid, displayName);
    _normToUid.set(_normName(displayName), uid);
    _scheduleUserCachePersist();
  },

  /** Find a Zalo UID by (normalised) display name. Used for TG→Zalo mention. */
  resolveByName(rawName: string): string | undefined {
    return _normToUid.get(_normName(rawName));
  },

  /** Save display name scoped to a Zalo group for collision-safe resolution. */
  saveForGroup(uid: string, displayName: string, zaloId: string): void {
    this.save(uid, displayName);
    let m = _groupNameToUid.get(zaloId);
    if (!m) { m = new Map(); _groupNameToUid.set(zaloId, m); }
    m.set(_normName(displayName), uid);
    // persist already scheduled by save()
  },

  /** Resolve UID by name, preferring group-specific lookup over global. */
  resolveByNameInGroup(rawName: string, zaloId: string): string | undefined {
    const norm = _normName(rawName);
    return _groupNameToUid.get(zaloId)?.get(norm) ?? _normToUid.get(norm);
  },

  /** Get display name for a UID. */
  getName(uid: string): string | undefined {
    return _uidToName.get(uid);
  },

  stats(): { users: number; groups: number } {
    return { users: _uidToName.size, groups: _groupNameToUid.size };
  },
};

// ── Alias cache (danh bạ nickname) ───────────────────────────────────────────

/** userId → alias (tên danh bạ người dùng tự đặt) */
const _aliasMap = new Map<string, string>();
/** normalised alias → userId (reverse lookup for mention resolution) */
const _aliasNormToUid = new Map<string, string>();

export const aliasCache = {
  /** Bulk-load from getAliasList response */
  setAll(items: Array<{ userId: string; alias: string }>): void {
    _aliasMap.clear();
    _aliasNormToUid.clear();
    this.merge(items);
  },

  /** Merge aliases/contact display names into the existing cache. */
  merge(items: Array<{ userId: string; alias?: string; displayName?: string }>): void {
    for (const { userId, alias, displayName } of items) {
      const name = (alias ?? displayName)?.trim();
      if (name) {
        _aliasMap.set(userId, name);
        _aliasNormToUid.set(_normName(name), userId);
      }
    }
  },

  /** Number of cached contact display names / aliases. */
  size(): number {
    return _aliasMap.size;
  },

  /** Find a Zalo UID by alias name (for TG→Zalo mention via alias). */
  resolveByAlias(rawName: string): string | undefined {
    return _aliasNormToUid.get(_normName(rawName));
  },

  /** Get alias for a userId, or undefined if not set */
  get(userId: string): string | undefined {
    return _aliasMap.get(userId);
  },

  /** Preferred alias-first display name (alias if available, otherwise real name). */
  preferredName(userId: string, realName: string): string {
    const alias = _aliasMap.get(userId)?.trim();
    if (alias) return alias;
    const cleanReal = realName.trim();
    return cleanReal || `Zalo ${userId}`;
  },

  /**
   * Build display label: "Alias (Tên thật)" if alias differs from realName,
   * otherwise just realName.
   */
  label(userId: string, realName: string): string {
    const alias = _aliasMap.get(userId);
    if (!alias || alias === realName) return realName;
    return `${alias} (${realName})`;
  },
};

// ── Friends cache (in-memory, TTL-refreshed) ──────────────────────────────────

export interface ZaloFriend {
  zaloName?: string; // public profile name, not the address-book alias
  userId:      string;
  displayName: string;
  /** tên danh bạ (alias), nếu có */
  alias?:      string;
}

function upsertAliasFromFriend(friend: ZaloFriend): void {
  const preferredName = friend.alias?.trim() || friend.displayName?.trim();
  if (!preferredName) return;
  _aliasMap.set(friend.userId, preferredName);
  _aliasNormToUid.set(_normName(preferredName), friend.userId);
}

const FRIENDS_TTL_MS = 5 * 60 * 1000; // 5 minutes

let _friends:    ZaloFriend[] = [];
let _friendsTs:  number       = 0;

export const friendsCache = {
  /** Store a fresh friends list. */
  set(list: ZaloFriend[]): void {
    _friends   = list;
    _friendsTs = Date.now();
    for (const friend of list) upsertAliasFromFriend(friend);
  },

  /**
   * Search by substring (case/diacritic-insensitive).
   * Searches alias first, falls back to displayName.
   * Returns up to `limit` results.
   */
  search(query: string, limit = 10): ZaloFriend[] {
    const q = query.toLowerCase().normalize('NFD').replace(/\p{Mn}/gu, '');
    return _friends
      .filter(f => {
        const searchName = (f.alias || f.displayName || '').toLowerCase().normalize('NFD').replace(/\p{Mn}/gu, '');
        const realName   = f.displayName.toLowerCase().normalize('NFD').replace(/\p{Mn}/gu, '');
        return searchName.includes(q) || realName.includes(q);
      })
      .slice(0, limit);
  },

  /** True if the cache is still fresh. */
  isFresh(): boolean {
    return _friends.length > 0 && Date.now() - _friendsTs < FRIENDS_TTL_MS;
  },

  get(userId: string): ZaloFriend | undefined {
    return _friends.find(f => f.userId === userId);
  },

  getByUserId(userId: string): ZaloFriend | undefined {
    return _friends.find(f => f.userId === userId);
  },

  stats(): { count: number } {
    return { count: _friends.length };
  },
};

// ── Groups cache (in-memory, TTL-refreshed) ───────────────────────────────────

export interface ZaloGroup {
  groupId:     string;
  name:        string;
  totalMember: number;
}

const GROUPS_TTL_MS = 5 * 60 * 1000; // 5 minutes
let _groups:   ZaloGroup[] = [];
let _groupsTs: number      = 0;

export const groupsCache = {
  set(list: ZaloGroup[]): void {
    _groups   = list;
    _groupsTs = Date.now();
  },

  search(query: string, limit = 10): ZaloGroup[] {
    const q = query.toLowerCase().normalize('NFD').replace(/\p{Mn}/gu, '');
    return _groups
      .filter(g => {
        const n = g.name.toLowerCase().normalize('NFD').replace(/\p{Mn}/gu, '');
        return n.includes(q);
      })
      .slice(0, limit);
  },

  isFresh(): boolean {
    return _groups.length > 0 && Date.now() - _groupsTs < GROUPS_TTL_MS;
  },

  stats(): { count: number } {
    return { count: _groups.length };
  },
};

// ── Sent message store (TG→Zalo direction) ────────────────────────────────────

export interface SentMsgInfo {
  /** Zalo msgId(s) returned by api.sendMessage / api.sendVoice.
   *  Có thể nhiều msgId khi gửi album (mỗi file là một tin Zalo riêng). */
  msgIds:     (string | number)[];
  /** Zalo conversation ID */
  zaloId:     string;
  /** 0 = DM, 1 = Group */
  threadType: 0 | 1;
}

const _sentMap      = new Map<number, SentMsgInfo>(); // tgMsgId → info
const _sentByZaloId = new Map<string, number>();       // String(zaloMsgId) → tgMsgId

/** Insertion-order tracking for sentMap eviction (oldest first) */
const _sentKeyOrder: number[] = [];
const SENT_MAP_MAX = 5000;

/** zaloId values currently being sent by the bot (to handle echo race condition) */
const _pendingSendConvos = new Map<string, number>(); // zaloId → timestamp

export const sentMsgStore = {
  /** Record a message we sent from TG→Zalo. tgMsgId is the user's TG message. */
  save(tgMsgId: number, info: SentMsgInfo): void {
    // Evict oldest entry if at capacity (only count NEW tgMsgIds)
    if (!_sentMap.has(tgMsgId)) {
      _sentKeyOrder.push(tgMsgId);
      while (_sentKeyOrder.length > SENT_MAP_MAX) {
        const oldest = _sentKeyOrder.shift()!;
        const oldInfo = _sentMap.get(oldest);
        _sentMap.delete(oldest);
        if (oldInfo) {
          for (const mid of oldInfo.msgIds) {
            _sentByZaloId.delete(String(mid));
          }
        }
      }
    }
    _sentMap.set(tgMsgId, info);
    for (const mid of info.msgIds) {
      _sentByZaloId.set(String(mid), tgMsgId);
    }
  },

  get(tgMsgId: number): SentMsgInfo | undefined {
    return _sentMap.get(tgMsgId);
  },

  /**
   * Reverse lookup: given a Zalo msgId we sent (TG→Zalo direction),
   * return the original TG message_id. Used so Zalo replies to our
   * sent messages chain correctly on the TG side.
   */
  getByZaloMsgId(zaloMsgId: string): number | undefined {
    return _sentByZaloId.get(zaloMsgId);
  },

  /**
   * Mark a conversation (zaloId) as currently being sent to by the bot.
   * Call BEFORE api.sendMessage() to avoid race condition where Zalo echoes
   * back the message before the HTTP response (and sentMsgStore.save) arrives.
   */
  markSending(zaloId: string): void {
    _pendingSendConvos.set(zaloId, Date.now());
  },

  /** Call AFTER sentMsgStore.save() or on send error. */
  unmarkSending(zaloId: string): void {
    _pendingSendConvos.delete(zaloId);
  },

  /**
   * Returns true if the bot is currently sending (or just finished sending within
   * 15 s) to this zaloId — used to suppress isSelf echo in the Zalo listener.
   * Thời gian dài để cover cả upload file chậm.
   */
  isSendingTo(zaloId: string): boolean {
    const ts = _pendingSendConvos.get(zaloId);
    return ts !== undefined && Date.now() - ts < 15_000;
  },

  stats(): { entries: number } {
    return { entries: _sentMap.size };
  },
};

// ── Reaction summary store (Zalo→TG reaction aggregation) ────────────────────

export interface ReactionSummaryEntry {
  summaryTgMsgId: number | null;
  lastSentText: string;
  /** emoji → actor display names (ordered by arrival) */
  reactions: Record<string, string[]>;
  debounceTimer: ReturnType<typeof setTimeout> | null;
}

const _reactionSummaries = new Map<number, ReactionSummaryEntry>(); // tgMsgId → entry

export const reactionSummaryStore = {
  /** Add or update a reaction. Returns the entry for this tgMsgId. */
  upsert(tgMsgId: number, emoji: string, actorName: string): ReactionSummaryEntry {
    if (_reactionSummaries.size >= 500) {
      const toDelete: number[] = [];
      for (const [id, e] of _reactionSummaries) {
        if (e.debounceTimer === null && e.summaryTgMsgId !== null) toDelete.push(id);
        if (toDelete.length >= 250) break;
      }
      for (const id of toDelete) _reactionSummaries.delete(id);
    }
    let entry = _reactionSummaries.get(tgMsgId);
    if (!entry) {
      entry = { summaryTgMsgId: null, lastSentText: '', reactions: {}, debounceTimer: null };
      _reactionSummaries.set(tgMsgId, entry);
    }
    if (!entry.reactions[emoji]) entry.reactions[emoji] = [];
    if (!entry.reactions[emoji]!.includes(actorName)) {
      entry.reactions[emoji]!.push(actorName);
    }
    return entry;
  },

  setSummaryMsgId(tgMsgId: number, summaryMsgId: number): void {
    const entry = _reactionSummaries.get(tgMsgId);
    if (entry) entry.summaryTgMsgId = summaryMsgId;
  },

  stats(): { entries: number } {
    return { entries: _reactionSummaries.size };
  },

  buildText(entry: ReactionSummaryEntry): string {
    return Object.entries(entry.reactions)
      .filter(([, names]) => names.length > 0)
      .map(([emoji, names]) => `${emoji} ${names.join(', ')}`)
      .join('  ');
  },
};

const REACTION_ECHO_TTL_MS = 8_000;
const _pendingReactionEchoes = new Map<string, { count: number; ts: number }>();

function reactionEchoKey(zaloId: string, targetMsgId: string, icon: string): string {
  return `${zaloId}::${targetMsgId}::${icon}`;
}

function prunePendingReactionEchoes(now = Date.now()): void {
  for (const [key, entry] of _pendingReactionEchoes.entries()) {
    if (now - entry.ts > REACTION_ECHO_TTL_MS) _pendingReactionEchoes.delete(key);
  }
}

function decrementPendingReactionEcho(key: string): void {
  const entry = _pendingReactionEchoes.get(key);
  if (!entry) return;
  if (entry.count <= 1) {
    _pendingReactionEchoes.delete(key);
    return;
  }
  _pendingReactionEchoes.set(key, { ...entry, count: entry.count - 1 });
}

export const reactionEchoStore = {
  mark(zaloId: string, targetMsgId: string, icon: string): void {
    const now = Date.now();
    prunePendingReactionEchoes(now);
    const key = reactionEchoKey(zaloId, targetMsgId, icon);
    const existing = _pendingReactionEchoes.get(key);
    _pendingReactionEchoes.set(key, { count: (existing?.count ?? 0) + 1, ts: now });
  },

  consume(zaloId: string, targetMsgId: string, icon: string): boolean {
    const now = Date.now();
    prunePendingReactionEchoes(now);
    const key = reactionEchoKey(zaloId, targetMsgId, icon);
    const entry = _pendingReactionEchoes.get(key);
    if (!entry) return false;
    decrementPendingReactionEcho(key);
    return true;
  },

  cancel(zaloId: string, targetMsgId: string, icon: string): void {
    prunePendingReactionEchoes();
    const key = reactionEchoKey(zaloId, targetMsgId, icon);
    decrementPendingReactionEcho(key);
  },
};

// ── TG media group buffer (TG→Zalo album sync) ────────────────────────────────

export interface MediaGroupItem {
  fileId:    string;
  fname:     string;
  fileSize?: number;
  caption?:  string;
  captionMentions?: Array<{ pos: number; uid: string; len: number }>;
  tgMsgId?:  number;
}

interface MediaGroupBuffer {
  timer:      ReturnType<typeof setTimeout>;
  items:      MediaGroupItem[];
  topicId:    number;
  zaloId:     string;
  threadType: 0 | 1;
  replyToMsgId?: number;
}

const _mgBuffers = new Map<string, MediaGroupBuffer>();

export const mediaGroupStore = {
  /** Add a photo/video to an in-flight media group buffer. Returns the buffer. */
  add(
    groupId: string,
    item: MediaGroupItem,
    meta: Omit<MediaGroupBuffer, 'timer' | 'items'>,
    onFlush: (items: MediaGroupItem[], meta: Omit<MediaGroupBuffer, 'timer' | 'items'>) => void,
  ): void {
    const existing = _mgBuffers.get(groupId);
    if (existing) {
      clearTimeout(existing.timer);
      existing.items.push(item);
      existing.timer = setTimeout(() => {
        _mgBuffers.delete(groupId);
        onFlush(existing.items, existing);
      }, 500);
    } else {
      const buf: MediaGroupBuffer = {
        ...meta,
        items: [item],
        timer: setTimeout(() => {
          _mgBuffers.delete(groupId);
          onFlush(buf.items, buf);
        }, 500),
      };
      _mgBuffers.set(groupId, buf);
    }
  },
};

// ── Zalo album buffer (Zalo→TG multi-photo) ────────────────────────────────────
// Adaptive debounce buffer: mỗi ảnh đến reset soft timer → gom được cả album
// kể cả khi Zalo gửi ảnh rải rác hoặc không cấp childnumber (thực tế nhóm chat
// Zalo hay emit toàn bộ ảnh với childnumber=0). Hard timer đảm bảo flush chắc
// chắn sau một thời gian tối đa kể từ ảnh đầu tiên.

interface ZaloAlbumEntry {
  url:         string;
  msgId:       string;
  childnumber: number;
  addedAt:     number;
}

interface ZaloAlbumBuffer {
  captionHtml?: string; // in-memory only, resolved against the caption-bearing photo
  softTimer:  ReturnType<typeof setTimeout>;
  hardTimer:  ReturnType<typeof setTimeout>;
  entries:    ZaloAlbumEntry[];
  urls:       string[];              // snapshot đã sort, gán khi flush
  senderName: string;
  senderUid?: string;
  topicId:    number;
  tgBase:     { message_thread_id: number; reply_parameters?: { message_id: number; allow_sending_without_reply: boolean } };
  zaloMsgIds: string[];
  zaloQuote:  ZaloQuoteData | undefined;
}

const _zaloAlbumBuffers = new Map<string, ZaloAlbumBuffer>(); // key = `${threadId}:${uidFrom}`

// Cửa sổ gom album (ms). Mỗi ảnh mới reset soft timer về giá trị này, nên một
// album 10 ảnh đến rải rác trong vài giây vẫn được gom thành 1 lần flush.
// Override qua env ALBUM_DEBOUNCE_MS nếu cần tune.
const ALBUM_DEBOUNCE_MS = Number(process.env.ALBUM_DEBOUNCE_MS) > 0
  ? Number(process.env.ALBUM_DEBOUNCE_MS) : 600;
// Timeout cứng (ms) kể từ ảnh đầu tiên — flush chắc chắn để không treo vô hạn.
const ALBUM_MAX_WAIT_MS = Number(process.env.ALBUM_MAX_WAIT_MS) > 0
  ? Number(process.env.ALBUM_MAX_WAIT_MS) : 6000;

// So sánh msgId dạng chuỗi số (Zalo msgId là chuỗi số nguyên tăng dần theo
// thời gian gửi). Dùng BigInt để so sánh chính xác, fallback lexical.
function _cmpMsgId(a: string, b: string): number {
  try { return BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0; }
  catch { return a < b ? -1 : a > b ? 1 : 0; }
}

function _flushZaloAlbum(
  key: string,
  onFlush: (buf: Omit<ZaloAlbumBuffer, 'softTimer' | 'hardTimer' | 'entries'>) => void,
  meta: Omit<ZaloAlbumBuffer, 'softTimer' | 'hardTimer' | 'entries' | 'urls' | 'zaloMsgIds'>,
): void {
  const buf = _zaloAlbumBuffers.get(key);
  if (!buf) return;
  clearTimeout(buf.softTimer);
  clearTimeout(buf.hardTimer);
  _zaloAlbumBuffers.delete(key);
  // Sắp xếp giữ đúng thứ tự người gửi: ưu tiên childnumber nếu Zalo cấp
  // (đáng tin nhất), ngược lại theo msgId (chuỗi số tăng dần = thứ tự gửi thật).
  // KHÔNG sort theo addedAt vì event Zalo đến bridge có thể LỘN XỘN.
  const hasChildnum = buf.entries.some(e => e.childnumber > 0);
  const sorted = [...buf.entries].sort((a, b) =>
    hasChildnum ? a.childnumber - b.childnumber : _cmpMsgId(a.msgId, b.msgId));
  // Diagnostic: log thứ tự sort thật để xác minh field nào đúng.
  console.log(`[zaloAlbumStore] Flush key=${key} count=${sorted.length} hasChildnum=${hasChildnum} order=${sorted.map(e => e.msgId).join(',')}`);
  onFlush({ urls: sorted.map(e => e.url), zaloMsgIds: buf.zaloMsgIds, ...meta, captionHtml: buf.captionHtml });
}

export const zaloAlbumStore = {
  add(
    key: string,
    url: string,
    msgId: string,
    msgIds: string[],
    meta: Omit<ZaloAlbumBuffer, 'softTimer' | 'hardTimer' | 'entries' | 'urls' | 'zaloMsgIds'>,
    onFlush: (buf: Omit<ZaloAlbumBuffer, 'softTimer' | 'hardTimer' | 'entries'>) => void,
    childnumber = 0,
  ): void {
    const now = Date.now();
    const existing = _zaloAlbumBuffers.get(key);

    if (existing) {
      clearTimeout(existing.softTimer);
      // Dedup URL — Zalo group chat có thể re-emit cùng ảnh với msgId khác.
      if (!existing.entries.some(e => e.url === url)) {
        existing.entries.push({ url, msgId, childnumber, addedAt: now });
      } else {
        console.log(`[zaloAlbumStore] Skipping duplicate URL in album buffer (key=${key}, entries=${existing.entries.length})`);
      }
      // Both flush timers must retain the caption even if the last photo has none.
      existing.captionHtml ||= meta.captionHtml;
      existing.zaloMsgIds.push(...msgIds);
      // Reset soft timer (adaptive debounce) — gom thêm ảnh nếu album chưa kết thúc.
      existing.softTimer = setTimeout(() => _flushZaloAlbum(key, onFlush, meta), ALBUM_DEBOUNCE_MS);
      // Hard timer KHÔNG reset — đảm bảo flush sau ALBUM_MAX_WAIT_MS kể từ ảnh đầu.
    } else {
      const buf: ZaloAlbumBuffer = {
        ...meta,
        entries: [{ url, msgId, childnumber, addedAt: now }],
        urls: [],
        zaloMsgIds: [...msgIds],
        softTimer: setTimeout(() => _flushZaloAlbum(key, onFlush, meta), ALBUM_DEBOUNCE_MS),
        hardTimer: setTimeout(() => _flushZaloAlbum(key, onFlush, meta), ALBUM_MAX_WAIT_MS),
      };
      _zaloAlbumBuffers.set(key, buf);
    }
  },
};

// ── Poll store (Zalo ↔ TG native poll, persisted to disk) ─────────────────────

export interface PollEntry {
  pollId:           number;
  zaloGroupId:      string;
  tgPollMsgId:      number;    // TG message_id of the bot-owned clone poll
  tgOrigPollMsgId?: number;    // TG message_id of the user's original poll (to stopPoll on lock)
  tgPollUUID:       string;    // TG poll identifier from ctx.pollAnswer.poll_id
  tgScoreMsgId:     number;    // TG message_id of the editable vote-count text below
  tgThreadId:       number;    // Forum thread (topic) id
  options: {
    option_id: number;
    content:   string;
  }[];
}

const _pollFile = path.resolve(config.dataDir, 'polls.json.gz');

function _loadPolls(): void {
  if (!existsSync(_pollFile)) return;
  try {
    const buf = readFileSync(_pollFile);
    const raw = JSON.parse(gunzipSync(buf).toString('utf8')) as { entries: PollEntry[] };
    for (const entry of raw.entries ?? []) {
      _pollByZaloId.set(entry.pollId, entry);
      _pollByTgId.set(entry.tgPollMsgId, entry);
      _pollByUUID.set(entry.tgPollUUID, entry);
    }
    console.log(`[pollStore] Loaded ${raw.entries.length} polls from disk`);
  } catch (e) {
    console.warn('[pollStore] Failed to load polls:', e);
  }
}

let _pollPersistTimer: ReturnType<typeof setTimeout> | null = null;
function _schedulePollPersist(): void {
  if (_pollPersistTimer) return;
  _pollPersistTimer = setTimeout(() => {
    _pollPersistTimer = null;
    try {
      mkdirSync(path.dirname(_pollFile), { recursive: true });
      const entries: PollEntry[] = [];
      for (const e of _pollByZaloId.values()) entries.push(e);
      const tmp = _pollFile + '.tmp';
      writeFileSync(tmp, gzipSync(JSON.stringify({ entries }), { level: 9 }));
      renameSync(tmp, _pollFile);
    } catch (e) {
      console.warn('[pollStore] Failed to persist:', e);
    }
  }, 1500);
}

const _pollByZaloId = new Map<number, PollEntry>();       // pollId → entry
const _pollByTgId   = new Map<number, PollEntry>();       // tgPollMsgId → entry
const _pollByUUID   = new Map<string, PollEntry>();       // tgPollUUID → entry

// Load persisted polls on startup
_loadPolls();

export const pollStore = {
  save(entry: PollEntry): void {
    _pollByZaloId.set(entry.pollId, entry);
    _pollByTgId.set(entry.tgPollMsgId, entry);
    _pollByUUID.set(entry.tgPollUUID, entry);
    _schedulePollPersist();
  },

  getByPollId(pollId: number): PollEntry | undefined {
    return _pollByZaloId.get(pollId);
  },

  getByTgMsgId(tgMsgId: number): PollEntry | undefined {
    return _pollByTgId.get(tgMsgId);
  },

  getByTgPollUUID(uuid: string): PollEntry | undefined {
    return _pollByUUID.get(uuid);
  },

  /** Update tgScoreMsgId after editing */
  updateScoreMsg(pollId: number, newMsgId: number): void {
    const e = _pollByZaloId.get(pollId);
    if (e) {
      e.tgScoreMsgId = newMsgId;
      _schedulePollPersist();
    }
  },
};
