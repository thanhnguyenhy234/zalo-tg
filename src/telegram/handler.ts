import { execFile } from "child_process";
import { createReadStream } from "fs";
import { open, readFile, stat } from "fs/promises";
import path from "path";
import { type AttachmentSource, Reactions, ThreadType } from "zca-js";

const MAX_ZALO_TEXT_LENGTH = 2000;

function splitLongText(text: string): string[] {
	if (text.length <= MAX_ZALO_TEXT_LENGTH) return [text];
	const chunks: string[] = [];
	let start = 0;
	while (start < text.length) {
		let end = start + MAX_ZALO_TEXT_LENGTH;
		if (end >= text.length) {
			chunks.push(text.slice(start));
			break;
		}
		// Try to break at paragraph boundary
		const paraBreak = text.lastIndexOf("\n\n", end);
		if (paraBreak > start) {
			end = paraBreak;
		} else {
			const lineBreak = text.lastIndexOf("\n", end);
			if (lineBreak > start) {
				end = lineBreak;
			} else {
				const spaceBreak = text.lastIndexOf(" ", end);
				if (spaceBreak > start) {
					end = spaceBreak;
				}
			}
		}
		chunks.push(text.slice(start, end));
		start = end;
	}
	return chunks;
}

import { promisify } from "util";
import { config } from "../config.js";
import {
	aliasCache,
	friendsCache,
	groupsCache,
	markRecalled,
	mediaGroupStore,
	msgStore,
	pendingNamePromptStore,
	pollStore,
	reactionEchoStore,
	reactionSummaryStore,
	sentMsgStore,
	store,
	userCache,
	type ZaloQuoteData,
} from "../store.js";
import { unreadState } from "../unread-state.js";
import {
	findContact,
	generateContactKey,
	getContactsFilePath,
	loadContacts,
	parseContactInput,
	saveOrUpdateContact,
	type ContactEntry,
} from "../utils/contacts.js";
import { escapeHtml, senderEmoji, topicName } from "../utils/format.js";
import {
	cleanTemp,
	convertMp4ToGif,
	convertTgsToGif,
	convertToM4a,
	convertWebmToGif,
	downloadToTemp,
	extractVideoThumbnail,
} from "../utils/media.js";
import {
	appGetGroupInfo,
	appGetGroupMembersInfo,
	appGetReceivedFriendRequests,
	appGetSentFriendRequests,
} from "../zalo/appApi.js";
import { triggerQRLogin } from "../zalo/client.js";
import type { ZaloAPI } from "../zalo/types.js";
import { clearContactName, queueContactName } from "../zalo/contact-names.js";
import { syncTopicAlias } from "../zalo/topic-alias.js";
import { tgBot } from "./bot.js";

// Bridge start time (module load = process start)
const _bridgeStartTime = Date.now();

function extractZaloSentMsgId(result: unknown): string | number | undefined {
	const payload = result as {
		message?: { msgId?: string | number } | null;
		attachment?: Array<{ msgId?: string | number }>;
	};
	return payload?.message?.msgId ?? payload?.attachment?.[0]?.msgId;
}

const execFileAsync = promisify(execFile);

async function getLocalApiStatus(serverUrl: string): Promise<string> {
	const lines: string[] = [];

	let httpOk = false;
	let httpMs = -1;
	try {
		const axios = (await import("axios")).default;
		const t0 = Date.now();
		const res = await axios.get(`${serverUrl}/`, {
			timeout: 4000,
			validateStatus: () => true,
		});
		httpMs = Date.now() - t0;
		httpOk = res.status < 500;
	} catch {
		/* ignore */
	}

	if (httpOk) lines.push(`🟢 HTTP: <b>online</b> (${httpMs} ms)`);
	else lines.push("🔴 HTTP: <b>offline / ECONNREFUSED</b>");

	try {
		const { stdout } = await execFileAsync("pgrep", ["-a", "telegram-bot-api"]);
		const pid = stdout.trim().split(/\s+/)[0];
		if (pid) {
			lines.push(`⚙️ PID: <code>${pid}</code>`);
			try {
				const { stdout: mem } = await execFileAsync("ps", [
					"-p",
					pid,
					"-o",
					"rss=",
				]);
				const kb = Number.parseInt(mem.trim(), 10);
				if (!Number.isNaN(kb))
					lines.push(`💾 RAM: <code>${(kb / 1024).toFixed(1)} MB</code>`);
			} catch {
				/* ignore */
			}
		} else {
			lines.push("⚙️ Process: <b>không tìm thấy</b>");
		}
	} catch {
		lines.push("⚙️ Process: <b>không tìm thấy</b>");
	}

	const logPath = path.join(config.dataDir, "bot-api", "bot-api.log");
	try {
		const logStat = await stat(logPath);
		const sizeMb = (Number(logStat.size) / 1024 / 1024).toFixed(2);
		const fh = await open(logPath, "r");
		try {
			const buf = Buffer.alloc(Math.min(4096, Number(logStat.size)));
			await fh.read(
				buf,
				0,
				buf.length,
				Math.max(0, Number(logStat.size) - buf.length),
			);
			const tail = buf.toString("utf8").trim().split("\n").slice(-3).join("\n");
			const lastLine = tail.split("\n").pop() ?? "";
			const hasError = /error|crash|fatal|signal 6|no space/i.test(lastLine);
			lines.push(`📄 Log: <code>${sizeMb} MB</code> — dòng cuối:`);
			lines.push(`<pre>${escapeHtml(lastLine.slice(0, 200))}</pre>`);
			if (hasError) lines.push("⚠️ Phát hiện lỗi trong log!");
		} finally {
			await fh.close();
		}
	} catch {
		lines.push("📄 Log: <i>không đọc được</i>");
	}

	try {
		const { stdout } = await execFileAsync("df", ["-h", "/"]);
		const row = stdout.trim().split("\n")[1] ?? "";
		const cols = row.trim().split(/\s+/);
		if (cols.length >= 5) {
			lines.push(
				`💿 Disk /: ${cols[1]} total, ${cols[2]} used, ${cols[3]} avail (<b>${cols[4]}</b>)`,
			);
		}
	} catch {
		/* ignore */
	}

	return lines.join("\n");
}

// ── Mention resolution helper ──────────────────────────────────────────────

type TgEntity = {
	type: string;
	offset: number;
	length: number;
	user?: { first_name: string; last_name?: string };
};

/**
 * Resolve TG mention entities (or plain-text @Name patterns) in a string
 * to Zalo mention objects. Works for both msg.text+entities and
 * msg.caption+caption_entities.
 */
function resolveTgMentions(
	text: string,
	entities: ReadonlyArray<TgEntity> | undefined,
	forZaloGroup: boolean,
	zaloId?: string,
): Array<{ pos: number; uid: string; len: number }> {
	const result: Array<{ pos: number; uid: string; len: number }> = [];
	if (!forZaloGroup) return result;

	// 1. Named TG entities (@username or text_mention with user object)
	if (entities) {
		for (const e of entities) {
			if (e.type === "mention") {
				const rawName = text.slice(e.offset + 1, e.offset + e.length); // strip leading @
				const uid =
					(zaloId
						? userCache.resolveByNameInGroup(rawName, zaloId)
						: userCache.resolveByName(rawName)) ??
					aliasCache.resolveByAlias(rawName);
				if (uid) result.push({ pos: e.offset, uid, len: e.length });
			} else if (e.type === "text_mention" && e.user) {
				const rawName =
					e.user.first_name + (e.user.last_name ? ` ${e.user.last_name}` : "");
				const uid =
					(zaloId
						? userCache.resolveByNameInGroup(rawName, zaloId)
						: userCache.resolveByName(rawName)) ??
					aliasCache.resolveByAlias(rawName);
				if (uid) result.push({ pos: e.offset, uid, len: e.length });
			}
		}
	}

	// 2. Plain-text @Name patterns (only if no entity matched above)
	if (result.length === 0) {
		const atPattern = /@([\p{L}\p{N}_]+(?:\s[\p{L}\p{N}_]+){0,3})/gu;
		let m: RegExpExecArray | null;
		while ((m = atPattern.exec(text)) !== null) {
			const captured = m[1];
			if (/^(all|everyone|tất\s*cả)$/i.test(captured)) {
				result.push({ pos: m.index, uid: "-1", len: m[0].length });
				continue;
			}
			const words = captured.split(" ");
			for (let end = words.length; end >= 1; end--) {
				const candidate = words.slice(0, end).join(" ");
				const uid =
					(zaloId
						? userCache.resolveByNameInGroup(candidate, zaloId)
						: userCache.resolveByName(candidate)) ??
					aliasCache.resolveByAlias(candidate);
				if (uid) {
					result.push({ pos: m.index, uid, len: ("@" + candidate).length });
					break;
				}
			}
		}
	}

	return result;
}

/**
 * When a TG user replies to a forwarded Zalo message from ANOTHER person,
 * prepend "@Name " to the message so the recipient on Zalo sees who is being
 * addressed. Returns null when:
 *  - not a group (mentions don't apply in DMs)
 *  - replying to our own sent message (TG→Zalo direction)
 *  - no quote data / display name found
 */
function buildReplyAutoMention(
	replyToMsgId: number | undefined,
	threadType: ThreadType,
): {
	prefix: string;
	mention: { pos: number; uid: string; len: number };
} | null {
	if (replyToMsgId === undefined) return null;
	if (threadType !== ThreadType.Group) return null;
	// Skip if replying to a message WE sent (TG→Zalo direction)
	if (sentMsgStore.get(replyToMsgId) !== undefined) return null;
	const quote = msgStore.getQuote(replyToMsgId);
	if (!quote) return null;
	const name = userCache.getName(quote.uidFrom)?.trim();
	if (!name) return null;
	const mentionText = `@${name}`;
	return {
		prefix: `${mentionText} `,
		mention: { pos: 0, uid: quote.uidFrom, len: mentionText.length },
	};
}

function normalizeManualDisplayName(raw: string): string {
	return raw.replace(/\s+/g, " ").trim();
}

type ForumTopicIconSticker = {
	custom_emoji_id?: string;
	emoji?: string;
};

function summarizeForumTopicIconChoices(
	stickers: ForumTopicIconSticker[],
): string[] {
	const lines = stickers.map((sticker, index) => {
		const emoji = sticker.emoji?.trim() || "❔";
		const id = sticker.custom_emoji_id?.trim() || "unknown";
		return `${index + 1}. ${emoji} <code>${id}</code>`;
	});

	const chunks: string[] = [];
	const chunkLimit = 3500;
	let current = "";
	for (const line of lines) {
		const next = current
			? `${current}
${line}`
			: line;
		if (next.length > chunkLimit && current) {
			chunks.push(current);
			current = line;
		} else {
			current = next;
		}
	}
	if (current) chunks.push(current);
	return chunks;
}

async function resolveForumTopicIconEmojiId(
	input: string,
): Promise<string | null> {
	const clean = input.trim();
	if (!clean) return null;

	const stickers =
		(await tgBot.telegram.getForumTopicIconStickers()) as ForumTopicIconSticker[];
	if (/^\d+$/.test(clean)) {
		const index = Number.parseInt(clean, 10) - 1;
		const byIndex = stickers[index];
		if (byIndex?.custom_emoji_id) return byIndex.custom_emoji_id;
	}

	const byId = stickers.find((sticker) => sticker.custom_emoji_id === clean);
	if (byId?.custom_emoji_id) return byId.custom_emoji_id;

	const byEmoji = stickers.find((sticker) => sticker.emoji === clean);
	if (byEmoji?.custom_emoji_id) return byEmoji.custom_emoji_id;

	return null;
}

const renameQueue = new Map<string, Promise<string>>();

async function renameAndSync(topicId: number, uid: string, title: string, getApi: () => ZaloAPI | null) {
	const mapped = () => {
		const entry = store.getEntryByTopic(topicId);
		return entry?.type === 0 && entry.zaloId === uid &&
			store.getTopicByZalo(uid, 0) === topicId &&
			store.all().filter(t => t.type === 0 && t.zaloId === uid).length === 1;
	};
	if (!mapped()) return "⚠️ Liên kết topic với liên hệ Zalo không rõ ràng. Chưa đổi tên.";
	if (title === uid || title === "Zalo " + uid || title.length > 125)
		return "⚠️ Hãy nhập tên hợp lệ, tối đa 125 ký tự sau khi bỏ biểu tượng 👤.";
	const applied = await applyManualDmDisplayName(topicId, uid, title);
	if (!applied) return "⚠️ Không đổi được tên topic. Chưa cập nhật Zalo.";
	pendingNamePromptStore.clearPendingNamePrompt(topicId);
	let contactStatus = "";
	try {
		clearContactName(config.dataDir, topicId);
	} catch {
		contactStatus = "\n⚠️ Chưa chuẩn bị được đồng bộ danh bạ.";
	}
	const telegram = "✅ Telegram · <b>" + escapeHtml(title) + "</b>";
	try {
		const api = await waitForZaloApi(getApi, 5000);
		if (!api) throw new Error("Zalo offline");
		const current = () => getApi() === api && mapped() && store.getDmNameOverride(uid) === title;
		const { alias, phone } = await syncTopicAlias(api, config.dataDir, topicId, uid, title, current);
		if (!current()) throw new Error("Mapping changed");
		if (!contactStatus) {
			try {
				contactStatus = queueContactName(config.dataDir, topicId, uid, title, phone);
			} catch {
				contactStatus = "\n⚠️ Chưa xếp hàng đổi tên danh bạ. Gửi lại cùng lệnh để thử lại.";
			}
		}
		const label = alias === title ? "Tên gợi nhớ Zalo" : "Tên gợi nhớ Zalo (rút gọn)";
		return telegram + "\n✅ " + label + " · <b>" + escapeHtml(alias) + "</b>" + contactStatus;
	} catch (err) {
		console.warn("[set_topic_name] Zalo sync failed", topicId, (err as {code?: number})?.code);
		return telegram + "\n⚠️ Chưa xác nhận được tên gợi nhớ trên Zalo. Gửi lại cùng lệnh để thử lại.";
	}
}

async function applyManualDmDisplayName(
	topicId: number,
	zaloId: string,
	requestedName: string,
): Promise<boolean> {
	const cleanName = normalizeManualDisplayName(requestedName);
	if (!cleanName) return false;
	if (cleanName === zaloId || cleanName === `Zalo ${zaloId}`) return false;

	try {
		await tgBot.telegram.editForumTopic(config.telegram.groupId, topicId, {
			name: topicName(cleanName, 0),
		});
	} catch (err) {
		// Retrying after a partial failure must still reach Zalo.
		if (!(err instanceof Error && err.message.includes("TOPIC_NOT_MODIFIED"))) {
			console.warn("[set_topic_name] Telegram edit failed", topicId);
			return false;
		}
	}
	store.setDmNameOverride(zaloId, cleanName);
	userCache.save(zaloId, cleanName);
	aliasCache.merge([{ userId: zaloId, alias: cleanName }]);
	store.updateName(topicId, cleanName);
	return true;
}

async function applyManualGroupDisplayName(
	topicId: number,
	groupId: string,
	requestedName: string,
): Promise<boolean> {
	const cleanName = normalizeManualDisplayName(requestedName);
	if (!cleanName) return false;
	if (cleanName === groupId || cleanName === `Zalo ${groupId}`) return false;

	store.updateName(topicId, cleanName);

	try {
		await tgBot.telegram.editForumTopic(config.telegram.groupId, topicId, {
			name: topicName(cleanName, 1),
		});
		return true;
	} catch (err) {
		console.warn(
			`[TG→Zalo] Failed to rename group topic ${topicId} for ${groupId}:`,
			err,
		);
		return false;
	}
}

function normalizePhoneSearchQuery(query: string): string | null {
	const trimmed = query.trim();
	if (!trimmed) return null;
	if (!/^[+()\d.\s-]+$/.test(trimmed)) return null;

	const digitsOnly = trimmed.replace(/\D/g, "");
	if (digitsOnly.length < 9 || digitsOnly.length > 15) return null;

	return digitsOnly;
}

function buildTopicUrl(topicId: number): string {
	const chatId = String(config.telegram.groupId);
	const internalChatId = chatId.startsWith("-100")
		? chatId.slice(4)
		: chatId.replace(/^-/, "");
	return `https://t.me/c/${internalChatId}/${topicId}`;
}

function buildMessageUrl(messageId: number): string {
	const chatId = String(config.telegram.groupId);
	const internalChatId = chatId.startsWith("-100")
		? chatId.slice(4)
		: chatId.replace(/^-/, "");
	return `https://t.me/c/${internalChatId}/${messageId}`;
}

function truncateSearchLabel(value: string, limit = 48): string {
	const compact = value.replace(/\s+/g, " ").trim();
	return compact.length > limit ? `${compact.slice(0, limit - 1)}…` : compact;
}

type ZaloUnreadMark = {
	id: number | string;
	cliMsgId?: number;
	fromUid?: number;
	ts?: number;
};

type ZaloUnreadResponse = {
	data?: {
		convsGroup?: ZaloUnreadMark[];
		convsUser?: ZaloUnreadMark[];
	};
};

type ZaloMuteEntry = {
	id: string | number;
	duration: number;
	startTime: number;
	systemTime?: number;
	currentTime?: number;
};

type ZaloMuteResponse = {
	chatEntries?: ZaloMuteEntry[];
	groupChatEntries?: ZaloMuteEntry[];
};

type UnreadDashboardItem = {
	topicId: number;
	type: 0 | 1;
	name: string;
	muted: boolean;
	displayCount: string;
	numericSort: number;
	url: string;
};

type UnreadDashboardButton =
	| { text: string; callback_data: string }
	| { text: string; url: string };

const STALE_UNREAD_USER_MS = 60 * 1000;
const STALE_UNREAD_GROUP_MS = 12 * 60 * 60 * 1000;

function getStaleUnreadMs(type: 0 | 1): number {
	return type === 1 ? STALE_UNREAD_GROUP_MS : STALE_UNREAD_USER_MS;
}

function unreadConversationKey(zaloId: string, type: 0 | 1): string {
	return `${type}:${zaloId}`;
}

function isActiveMuteEntry(entry: ZaloMuteEntry): boolean {
	if (entry.duration === -1) return true;
	if (entry.duration <= 0) return false;

	const now =
		entry.currentTime ?? entry.systemTime ?? Math.floor(Date.now() / 1000);
	const expiresAt = entry.startTime + entry.duration;
	return now < expiresAt;
}

function truncateUnreadButtonLabel(value: string, limit = 42): string {
	const compact = value.replace(/\s+/g, " ").trim();
	return compact.length > limit ? `${compact.slice(0, limit - 1)}…` : compact;
}

function formatUnreadTopicLine(item: UnreadDashboardItem): string {
	const icon = item.type === 1 ? "👥" : "👤";
	return `• ${icon} <b>${escapeHtml(item.name)}</b> — ${item.displayCount} tin chưa đọc`;
}

async function buildUnreadDashboard(api: ZaloAPI): Promise<{
	text: string;
	replyMarkup: {
		inline_keyboard: UnreadDashboardButton[][];
	};
}> {
	let unreadResp: ZaloUnreadResponse | null = null;
	try {
		unreadResp = (await api.getUnreadMark()) as ZaloUnreadResponse;
	} catch (err) {
		console.error("[/unread] getUnreadMark failed:", err);
	}

	let muteUnavailable = false;
	const muteResp = await (api.getMute() as Promise<ZaloMuteResponse>).catch(
		(err) => {
			console.error("[/unread] getMute failed:", err);
			muteUnavailable = true;
			return null;
		},
	);

	const merged = new Map<
		string,
		{
			zaloId: string;
			type: 0 | 1;
			count?: number;
			manualMarks: number;
		}
	>();

	for (const entry of unreadState.all()) {
		if (Date.now() - entry.updatedAt >= getStaleUnreadMs(entry.type)) continue;
		merged.set(unreadConversationKey(entry.zaloId, entry.type), {
			zaloId: entry.zaloId,
			type: entry.type,
			count: entry.count,
			manualMarks: 0,
		});
	}

	const pushUnreadMarks = (
		items: ZaloUnreadMark[] | undefined,
		type: 0 | 1,
	) => {
		for (const item of items ?? []) {
			const zaloId = String(item.id);
			const key = unreadConversationKey(zaloId, type);
			const existing = merged.get(key);
			if (existing) {
				existing.manualMarks += 1;
			} else {
				merged.set(key, {
					zaloId,
					type,
					manualMarks: 1,
				});
			}
		}
	};

	pushUnreadMarks(unreadResp?.data?.convsUser, 0);
	pushUnreadMarks(unreadResp?.data?.convsGroup, 1);

	const mutedKeys = new Set<string>();
	for (const entry of muteResp?.chatEntries ?? []) {
		if (isActiveMuteEntry(entry))
			mutedKeys.add(unreadConversationKey(String(entry.id), 0));
	}
	for (const entry of muteResp?.groupChatEntries ?? []) {
		if (isActiveMuteEntry(entry))
			mutedKeys.add(unreadConversationKey(String(entry.id), 1));
	}

	const soundOn: UnreadDashboardItem[] = [];
	const soundOff: UnreadDashboardItem[] = [];
	let unmappedCount = 0;
	let hasApproximateCount = false;

	for (const entry of merged.values()) {
		const topicId = store.getTopicByZalo(entry.zaloId, entry.type);
		if (topicId === undefined) {
			unmappedCount += 1;
			continue;
		}

		const topicEntry = store.getEntryByTopic(topicId);
		const fallbackCount = entry.manualMarks > 1 ? entry.manualMarks : undefined;
		const numericCount =
			entry.count && entry.count > 0 ? entry.count : fallbackCount;
		const displayCount =
			numericCount && numericCount > 0
				? String(numericCount)
				: `≥${Math.max(1, entry.manualMarks)}`;

		if (!(numericCount && numericCount > 0)) hasApproximateCount = true;

		const item: UnreadDashboardItem = {
			topicId,
			type: entry.type,
			name:
				topicEntry?.name ??
				(entry.type === 1 ? `Nhóm ${entry.zaloId}` : `Chat ${entry.zaloId}`),
			muted: mutedKeys.has(unreadConversationKey(entry.zaloId, entry.type)),
			displayCount,
			numericSort: numericCount ?? Math.max(1, entry.manualMarks),
			url: buildTopicUrl(topicId),
		};

		if (item.muted) soundOff.push(item);
		else soundOn.push(item);
	}

	const sorter = (a: UnreadDashboardItem, b: UnreadDashboardItem) =>
		b.numericSort - a.numericSort || a.name.localeCompare(b.name, "vi");
	soundOn.sort(sorter);
	soundOff.sort(sorter);

	const now = new Date().toLocaleTimeString("vi-VN", { hour12: false });
	const lines: string[] = [
		"📬 <b>Topic có tin Zalo chưa đọc</b>",
		`🕒 Cập nhật: <code>${now}</code>`,
		"",
	];

	if (soundOn.length === 0 && soundOff.length === 0) {
		lines.push(
			"✅ Hiện không có topic nào đang có unread signal mà bridge nhìn thấy.",
		);
	} else {
		lines.push(`1️⃣ <b>Vẫn bật thông báo trên Zalo</b> (${soundOn.length})`);
		if (soundOn.length === 0) lines.push("• Không có topic nào.");
		else lines.push(...soundOn.map(formatUnreadTopicLine));

		lines.push("", `2️⃣ <b>Đã tắt thông báo trên Zalo</b> (${soundOff.length})`);
		if (soundOff.length === 0) lines.push("• Không có topic nào.");
		else lines.push(...soundOff.map(formatUnreadTopicLine));
	}

	if (unmappedCount > 0) {
		lines.push(
			"",
			`⚠️ Bỏ qua ${unmappedCount} cuộc trò chuyện unread chưa có topic bridge.`,
		);
	}
	if (hasApproximateCount) {
		lines.push(
			"",
			"ℹ️ Ký hiệu <code>≥1</code> nghĩa là bridge mới biết chắc đang còn unread, nhưng chưa có số đếm mới đủ tin cậy.",
		);
	}
	lines.push(
		"",
		"🧠 Nguồn dữ liệu: unread cache do bridge quan sát khi tin nhắn đi vào + mark unread thủ công của Zalo nếu có.",
	);
	lines.push(
		"⏱ Chat 1:1 sẽ tự ẩn nếu bridge không còn thấy unread signal mới trong khoảng 1 phút; group giữ lâu hơn cho tới khi có clear signal đáng tin cậy.",
	);
	if (muteUnavailable) {
		lines.push(
			"",
			"⚠️ Tạm thời không đọc được trạng thái mute từ Zalo, nên tất cả topic đang được xếp vào nhóm bật thông báo.",
		);
	}

	const inline_keyboard: UnreadDashboardButton[][] = [
		[{ text: "🔄 Làm mới", callback_data: "ur:refresh" }],
	];

	for (const item of [...soundOn, ...soundOff]) {
		const icon = item.type === 1 ? "👥" : "👤";
		inline_keyboard.push([
			{
				text: `${icon} ${truncateUnreadButtonLabel(`${item.name} (${item.displayCount})`)}`,
				url: item.url,
			},
		]);
	}

	return {
		text: lines.join("\n"),
		replyMarkup: { inline_keyboard },
	};
}

type ZaloAliasListResponse = {
	items?: Array<{ userId?: string; alias?: string }>;
};

async function getAllFriendAliases(
	api: ZaloAPI,
): Promise<Array<{ userId: string; alias: string }>> {
	const items: Array<{ userId: string; alias: string }> = [];
	const pageSize = 200;
	const maxPages = 20;

	for (let page = 1; page <= maxPages; page += 1) {
		const resp = (await api.getAliasList(pageSize, page)) as
			| ZaloAliasListResponse
			| undefined;
		const pageItems = Array.isArray(resp?.items) ? resp.items : [];

		for (const item of pageItems) {
			const userId = typeof item?.userId === "string" ? item.userId.trim() : "";
			const alias = typeof item?.alias === "string" ? item.alias.trim() : "";
			if (userId && alias) items.push({ userId, alias });
		}

		if (pageItems.length < pageSize) break;
	}

	return items;
}

function formatFriendSearchLabel(friend: {
	userId: string;
	displayName: string;
	alias?: string;
}): string {
	const displayName = friend.displayName.trim() || `Zalo ${friend.userId}`;
	return aliasCache.label(friend.userId, displayName);
}

function preferredDmTopicName(userId: string, realName: string): string {
	const displayName = realName.trim() || `Zalo ${userId}`;
	return aliasCache.preferredName(userId, displayName);
}

async function refreshFriendsCache(api: ZaloAPI): Promise<void> {
	const [raw, aliasItems] = await Promise.all([
		api.getAllFriends() as Promise<
			Array<{ userId: string; displayName: string; zaloName?: string }> | undefined
		>,
		getAllFriendAliases(api).catch((err) => {
			console.error("[/search] getAliasList failed:", err);
			return [];
		}),
	]);

	aliasCache.setAll(aliasItems);
	const aliasMap = new Map(aliasItems.map((item) => [item.userId, item.alias]));

	if (raw) {
		friendsCache.set(
			raw.map((friend) => ({
				userId: friend.userId,
				displayName: friend.displayName,
				zaloName: friend.zaloName,
				alias: aliasMap.get(friend.userId),
			})),
		);
	}
}

type OpenPhoneSearchUser = {
	uid?: string;
	display_name?: string;
	zalo_name?: string;
};

type EnsuredDmTopic = {
	topicId: number;
	url: string;
	status: "existing" | "created";
	userId: string;
	displayName: string;
};

async function ensureDmTopicForUser(
	user: OpenPhoneSearchUser,
): Promise<EnsuredDmTopic> {
	if (!user.uid) throw new Error("Thiếu uid từ findUser");

	const cachedFriend = friendsCache.getByUserId(user.uid);
	const displayName = cachedFriend
		? preferredDmTopicName(user.uid, cachedFriend.displayName)
		: preferredDmTopicName(
				user.uid,
				user.display_name || user.zalo_name || `Zalo ${user.uid}`,
			);

	const existingTopicId = store.getTopicByZalo(user.uid, 0);
	if (existingTopicId !== undefined) {
		return {
			topicId: existingTopicId,
			url: buildTopicUrl(existingTopicId),
			status: "existing",
			userId: user.uid,
			displayName,
		};
	}

	const topic = await tgBot.telegram.createForumTopic(
		config.telegram.groupId,
		`👤 ${displayName}`.slice(0, 128),
		{ icon_color: 0xff93b2 },
	);
	const topicId = topic.message_thread_id;
	store.set({ topicId, zaloId: user.uid, type: 0, name: displayName });
	console.log(
		`[open_phone] Created DM topic "${displayName}" (topicId=${topicId})`,
	);

	return {
		topicId,
		url: buildTopicUrl(topicId),
		status: "created",
		userId: user.uid,
		displayName,
	};
}

/** Track in-progress QR login so we don't stack multiple flows. */
let qrLoginInProgress = false;

/** True while /login QR flow is running (used to suppress expected kick noise). */
export function isQrLoginInProgress(): boolean {
	return qrLoginInProgress;
}

/** Rate-limit "Zalo not connected" notices per topic (ms). */
const ZALO_NOT_READY_NOTICE_COOLDOWN_MS = 30_000;
const zaloNotReadyNoticeAt = new Map<number, number>();

/**
 * Wait briefly for Zalo API to become ready (covers boot race / reconnect window).
 * Returns the API once available, or null if still unavailable after timeout.
 */
async function waitForZaloApi(
	getApi: () => ZaloAPI | null,
	timeoutMs = 30_000,
	pollMs = 250,
): Promise<ZaloAPI | null> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const api = getApi();
		if (api) return api;
		await new Promise((r) => setTimeout(r, pollMs));
	}
	return getApi();
}

async function notifyZaloNotReady(
	topicId: number,
	reason: string,
): Promise<void> {
	const now = Date.now();
	const last = zaloNotReadyNoticeAt.get(topicId) ?? 0;
	if (now - last < ZALO_NOT_READY_NOTICE_COOLDOWN_MS) return;
	zaloNotReadyNoticeAt.set(topicId, now);
	console.warn(`[TG→Zalo] ${reason} (topicId=${topicId})`);
	const hint = qrLoginInProgress
		? "Đang đăng nhập QR Zalo — gửi lại tin sau khi login xong."
		: "Zalo chưa kết nối. Dùng /login nếu cần, rồi gửi lại tin này.";
	await tgBot.telegram
		.sendMessage(
			config.telegram.groupId,
			`⚠️ <b>Chưa gửi sang Zalo</b>\n${hint}`,
			{ message_thread_id: topicId, parse_mode: "HTML" },
		)
		.catch(() => undefined);
}

/**
 * Start a Zalo QR login flow and forward the QR image + status messages
 * back to the Telegram chat/topic where /login was sent.
 */
async function handleLoginCommand(
	chatId: number,
	threadId: number | undefined,
	onNewApi: (api: ZaloAPI) => void,
): Promise<void> {
	if (qrLoginInProgress) {
		await tgBot.telegram.sendMessage(
			chatId,
			"⏳ Đang có phiên đăng nhập khác đang chạy. Vui lòng chờ...",
			threadId ? { message_thread_id: threadId } : {},
		);
		return;
	}

	qrLoginInProgress = true;
	const msgOpts = threadId ? { message_thread_id: threadId } : {};

	try {
		await tgBot.telegram.sendMessage(
			chatId,
			"🔄 Đang tạo mã QR Zalo...",
			msgOpts,
		);

		const newApi = await triggerQRLogin({
			onQRReady: async (imagePath) => {
				const stream = createReadStream(imagePath);
				try {
					await tgBot.telegram.sendPhoto(
						chatId,
						{ source: stream },
						{
							...msgOpts,
							caption:
								"📱 Mở ứng dụng <b>Zalo</b> → Cài đặt → Quét mã QR để đăng nhập.",
							parse_mode: "HTML",
						},
					);
				} finally {
					stream.destroy();
				}
			},
			onExpired: async () => {
				await tgBot.telegram.sendMessage(
					chatId,
					"⏰ QR hết hạn, đang tạo mã mới...",
					msgOpts,
				);
			},
			onScanned: async (displayName) => {
				await tgBot.telegram.sendMessage(
					chatId,
					`✅ Đã quét! Chờ xác nhận từ <b>${displayName}</b>...`,
					{ ...msgOpts, parse_mode: "HTML" },
				);
			},
			onDeclined: async () => {
				await tgBot.telegram.sendMessage(
					chatId,
					"❌ Đăng nhập bị từ chối trên điện thoại.",
					msgOpts,
				);
			},
			onSuccess: async () => {
				await tgBot.telegram.sendMessage(
					chatId,
					"🎉 Đăng nhập Zalo thành công! Bridge đang hoạt động.",
					msgOpts,
				);
			},
		});

		onNewApi(newApi);
	} catch (err) {
		await tgBot.telegram
			.sendMessage(chatId, `❌ Đăng nhập thất bại: ${String(err)}`, msgOpts)
			.catch(() => undefined);
	} finally {
		qrLoginInProgress = false;
	}
}

/**
 * Wire up Telegram → Zalo forwarding.
 *
 * @param initialApi  Starting Zalo API (null if not yet logged in).
 * @param onZaloLogin Called with the new API after a successful /login so the
 *                    caller can re-attach the Zalo listener on the fresh API.
 */
export function setupTelegramHandler(
	initialApi: ZaloAPI | null,
	onZaloLogin: (api: ZaloAPI) => Promise<void>,
): (api: ZaloAPI) => void {
	/** Mutable reference so /login can swap in a new API instance. */
	let currentApi: ZaloAPI | null = initialApi;

	/** Exposed setter so index.ts can inject the auto-logged-in API. */
	const setCurrentApi = (api: ZaloAPI) => {
		currentApi = api;
	};

	tgBot.command("login", async (ctx) => {
		const isPrivate = ctx.chat.type === "private";
		const isFromGroup = ctx.chat.id === config.telegram.groupId;
		if (!isPrivate && !isFromGroup) {
			console.log(
				`[/login] Bỏ qua từ chat ${ctx.chat.id} (không phải group ${config.telegram.groupId} hoặc DM)`,
			);
			return;
		}
		const threadId = isFromGroup ? ctx.message.message_thread_id : undefined;
		await handleLoginCommand(ctx.chat.id, threadId, (newApi) => {
			currentApi = newApi;
			void onZaloLogin(newApi).catch((e: unknown) =>
				console.error("[/login] onZaloLogin error:", e),
			);
		});
	});

	// /topic – manage bridge topic mappings
	// Usage inside a topic:  /topic info | /topic delete
	// Usage from General:    /topic list
	tgBot.command("topic", async (ctx) => {
		if (ctx.chat.id !== config.telegram.groupId) return;
		const topicId =
			"message_thread_id" in ctx.message
				? (ctx.message.message_thread_id as number | undefined)
				: undefined;
		const arg = (ctx.message.text ?? "").split(/\s+/)[1]?.toLowerCase() ?? "";
		const replyOpts = topicId ? { message_thread_id: topicId } : {};

		if (arg === "list" || !arg) {
			const all = store.all();
			if (all.length === 0) {
				await ctx.telegram.sendMessage(
					config.telegram.groupId,
					"📭 Chưa có topic nào.",
					replyOpts,
				);
				return;
			}
			const lines = all.map(
				(e) =>
					`• <b>${e.name}</b> — topicId=${e.topicId}, zaloId=${e.zaloId}, type=${e.type === 1 ? "group" : "dm"}`,
			);
			await ctx.telegram.sendMessage(
				config.telegram.groupId,
				`📋 <b>Bridge topics</b> (${all.length}):\n${lines.join("\n")}`,
				{ ...replyOpts, parse_mode: "HTML" },
			);
			return;
		}

		if (!topicId) {
			await ctx.telegram.sendMessage(
				config.telegram.groupId,
				"⚠️ Lệnh này phải được gửi trong một topic cụ thể.",
				replyOpts,
			);
			return;
		}

		if (arg === "info") {
			const entry = store.getEntryByTopic(topicId);
			if (!entry) {
				await ctx.telegram.sendMessage(
					config.telegram.groupId,
					"❌ Topic này chưa được map.",
					replyOpts,
				);
				return;
			}
			await ctx.telegram.sendMessage(
				config.telegram.groupId,
				`ℹ️ <b>${entry.name}</b>\nzaloId: <code>${entry.zaloId}</code>\ntype: ${entry.type === 1 ? "group" : "dm"}`,
				{ ...replyOpts, parse_mode: "HTML" },
			);
			return;
		}

		if (arg === "delete") {
			const removed = store.remove(topicId);
			if (!removed) {
				await ctx.telegram.sendMessage(
					config.telegram.groupId,
					"❌ Topic này chưa được map.",
					replyOpts,
				);
				return;
			}
			await ctx.telegram.sendMessage(
				config.telegram.groupId,
				`🗑️ Đã xoá mapping: <b>${removed.name}</b> (zaloId=${removed.zaloId})`,
				{ ...replyOpts, parse_mode: "HTML" },
			);
			return;
		}

		await ctx.telegram.sendMessage(
			config.telegram.groupId,
			"❓ Dùng: <code>/topic list</code> | <code>/topic info</code> | <code>/topic delete</code>",
			{ ...replyOpts, parse_mode: "HTML" },
		);
	});

	tgBot.command("add_kp", async (ctx) => {
		if (ctx.chat.id !== config.telegram.groupId) return;

		const topicId =
			"message_thread_id" in ctx.message
				? (ctx.message.message_thread_id as number | undefined)
				: undefined;
		const replyOpts = topicId ? { message_thread_id: topicId } : {};

		if (!topicId) {
			await ctx.telegram.sendMessage(
				config.telegram.groupId,
				"⚠️ Lệnh này phải được gửi trong một topic cụ thể.",
				replyOpts,
			);
			return;
		}

		const entry = store.getEntryByTopic(topicId);
		if (!entry) {
			await ctx.telegram.sendMessage(
				config.telegram.groupId,
				"❌ Topic này chưa được map.",
				replyOpts,
			);
			return;
		}

		const url = buildTopicUrl(topicId);
		store.upsertKpTopic({
			topicId,
			name: entry.name,
			url,
			zaloId: entry.zaloId,
			type: entry.type,
			addedAt: Date.now(),
		});
		await ctx.telegram.sendMessage(
			config.telegram.groupId,
			`✅ Đã thêm topic <b>${escapeHtml(entry.name)}</b> vào danh sách khắc phục.
🔗 <a href="${url}">Mở topic</a>`,
			{ ...replyOpts, parse_mode: "HTML" },
		);
	});

	tgBot.command("list_kp", async (ctx) => {
		if (ctx.chat.id !== config.telegram.groupId) return;

		const topicId =
			"message_thread_id" in ctx.message
				? (ctx.message.message_thread_id as number | undefined)
				: undefined;
		const replyOpts = topicId ? { message_thread_id: topicId } : {};
		const entries = store.listKpTopics();
		if (entries.length === 0) {
			await ctx.telegram.sendMessage(
				config.telegram.groupId,
				"📭 Chưa có topic nào trong danh sách khắc phục.",
				{ ...replyOpts, parse_mode: "HTML" },
			);
			return;
		}

		const refreshedEntries = entries.map((entry) => {
			const latestTopic = store.getEntryByTopic(entry.topicId);
			if (!latestTopic || latestTopic.name === entry.name) return entry;
			const refreshed = {
				...entry,
				name: latestTopic.name,
				zaloId: latestTopic.zaloId,
				type: latestTopic.type,
			};
			store.upsertKpTopic(refreshed);
			return refreshed;
		});

		const lines = refreshedEntries.map(
			(entry, index) =>
				`${index + 1}. <a href="${entry.url}">${escapeHtml(entry.name)}</a> <code>(topicId=${entry.topicId})</code>`,
		);
		const chunks: string[] = [];
		let current = `📋 <b>Danh sách topic khắc phục</b> (${entries.length}):
`;
		for (const line of lines) {
			const next = `${current}
${line}`;
			if (next.length > 3500 && current) {
				chunks.push(current);
				current = line;
			} else {
				current = next;
			}
		}
		if (current) chunks.push(current);

		for (const chunk of chunks) {
			await ctx.telegram.sendMessage(config.telegram.groupId, chunk, {
				...replyOpts,
				parse_mode: "HTML",
			});
		}
	});

	tgBot.command("clear_all_kp", async (ctx) => {
		if (ctx.chat.id !== config.telegram.groupId) return;

		const topicId =
			"message_thread_id" in ctx.message
				? (ctx.message.message_thread_id as number | undefined)
				: undefined;
		const replyOpts = topicId ? { message_thread_id: topicId } : {};
		const entries = store.listKpTopics();
		if (entries.length === 0) {
			await ctx.telegram.sendMessage(
				config.telegram.groupId,
				"📭 Danh sách khắc phục đang trống.",
				{ ...replyOpts, parse_mode: "HTML" },
			);
			return;
		}

		store.clearAllKpTopics();

		let iconUpdated = 0;
		for (const entry of entries) {
			try {
				await ctx.telegram.editForumTopic(
					config.telegram.groupId,
					entry.topicId,
					{ icon_custom_emoji_id: "5420216386448270341" },
				);
				iconUpdated += 1;
			} catch (err) {
				console.warn(
					`[KP] Failed to reset topic icon for topicId=${entry.topicId}:`,
					err,
				);
			}
		}

		await ctx.telegram.sendMessage(
			config.telegram.groupId,
			iconUpdated === entries.length
				? `🧹 Đã xoá toàn bộ ${entries.length} topic khỏi danh sách khắc phục và đổi icon cho tất cả.`
				: `🧹 Đã xoá toàn bộ ${entries.length} topic khỏi danh sách khắc phục; đổi icon thành công ${iconUpdated}/${entries.length} topic.`,
			{ ...replyOpts, parse_mode: "HTML" },
		);
	});

	tgBot.command("clear_kp", async (ctx) => {
		if (ctx.chat.id !== config.telegram.groupId) return;

		const topicId =
			"message_thread_id" in ctx.message
				? (ctx.message.message_thread_id as number | undefined)
				: undefined;
		const replyOpts = topicId ? { message_thread_id: topicId } : {};

		if (!topicId) {
			await ctx.telegram.sendMessage(
				config.telegram.groupId,
				"⚠️ Lệnh này phải được gửi trong một topic cụ thể.",
				replyOpts,
			);
			return;
		}

		const removed = store.removeKpTopic(topicId);
		if (!removed) {
			await ctx.telegram.sendMessage(
				config.telegram.groupId,
				"ℹ️ Topic hiện tại chưa có trong danh sách khắc phục.",
				{ ...replyOpts, parse_mode: "HTML" },
			);
			return;
		}

		let iconUpdated = false;
		try {
			await ctx.telegram.editForumTopic(config.telegram.groupId, topicId, {
				icon_custom_emoji_id: "5420216386448270341",
			});
			iconUpdated = true;
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			if (message.includes("TOPIC_NOT_MODIFIED")) {
				iconUpdated = true;
			} else {
				console.warn(
					"[KP] Failed to reset topic icon for topicId=" + topicId + ":",
					err,
				);
			}
		}

		await ctx.telegram.sendMessage(
			config.telegram.groupId,
			iconUpdated
				? `🗑️ Đã xoá topic <b>${escapeHtml(removed.name)}</b> khỏi danh sách khắc phục và đổi icon topic.`
				: `🗑️ Đã xoá topic <b>${escapeHtml(removed.name)}</b> khỏi danh sách khắc phục, nhưng chưa đổi được icon topic.`,
			{ ...replyOpts, parse_mode: "HTML" },
		);
	});

	tgBot.command(
		["set_user_icon", "set_user_emoji", "set_icon"],
		async (ctx) => {
			if (ctx.chat.id !== config.telegram.groupId) return;

			const topicId =
				"message_thread_id" in ctx.message
					? (ctx.message.message_thread_id as number | undefined)
					: undefined;
			const replyOpts = topicId ? { message_thread_id: topicId } : {};

			const replyTo =
				"reply_to_message" in ctx.message
					? (ctx.message as { reply_to_message?: { message_id: number } })
							.reply_to_message
					: undefined;
			const quote = replyTo ? msgStore.getQuote(replyTo.message_id) : undefined;
			const entry = topicId ? store.getEntryByTopic(topicId) : undefined;

			const rawText = "text" in ctx.message ? (ctx.message.text ?? "") : "";
			const rawArgs = rawText
				.replace(
					/^\/(?:set_user_icon|set_user_emoji|set_icon)(?:@[A-Za-z0-9_]+)?\s*/i,
					"",
				)
				.trim();
			const parts = rawArgs ? rawArgs.split(/\s+/) : [];

			const isClearWord = (s: string) =>
				["clear", "reset", "remove", "none", "del", "delete"].includes(
					s.toLowerCase(),
				);

			const getUserDisplayName = (uid: string): string => {
				return (
					userCache.getName(uid) ||
					aliasCache.get(uid) ||
					(entry?.type === 0 && entry.zaloId === uid
						? entry.name
						: undefined) ||
					uid
				);
			};

			// Case a: List custom icons
			if (parts.length === 1 && parts[0]!.toLowerCase() === "list") {
				const allIcons = store.getAllUserIcons();
				const entries = Object.entries(allIcons);
				if (entries.length === 0) {
					await ctx.telegram.sendMessage(
						config.telegram.groupId,
						"ℹ️ Chưa có icon tuỳ chỉnh nào được lưu.",
						{ ...replyOpts, parse_mode: "HTML" },
					);
					return;
				}
				const lines = [
					"📋 <b>Danh sách user icon tuỳ chỉnh:</b>",
					"━━━━━━━━━━━━━━━━",
					...entries.map(([uid, icon]) => {
						const name = getUserDisplayName(uid);
						return `• <code>${uid}</code>: ${icon} (<b>${escapeHtml(name)}</b>)`;
					}),
				];
				await ctx.telegram.sendMessage(
					config.telegram.groupId,
					lines.join("\n"),
					{ ...replyOpts, parse_mode: "HTML" },
				);
				return;
			}

			// Determine target UID and action
			const contextUid =
				quote?.uidFrom || (entry?.type === 0 ? entry.zaloId : undefined);

			// Case f: No args -> Show current icon or usage guide
			if (parts.length === 0) {
				if (contextUid) {
					const currentCustom = store.getUserIcon(contextUid);
					const activeEmoji = senderEmoji(contextUid);
					const name = getUserDisplayName(contextUid);
					const text = [
						`👤 User: <b>${escapeHtml(name)}</b> (<code>${contextUid}</code>)`,
						`🎨 Icon hiện tại: ${activeEmoji} ${currentCustom ? "<i>(tuỳ chỉnh)</i>" : "<i>(mặc định)</i>"}`,
						"",
						"💡 <b>Cách đổi:</b> <code>/set_user_icon &lt;icon&gt;</code>",
						"💡 <b>Cách xoá:</b> <code>/set_user_icon clear</code>",
					].join("\n");
					await ctx.telegram.sendMessage(config.telegram.groupId, text, {
						...replyOpts,
						parse_mode: "HTML",
					});
					return;
				}

				// No context -> Help guide
				const helpText = [
					"📖 <b>Hướng dẫn đặt icon user Zalo:</b>",
					"━━━━━━━━━━━━━━━━",
					"• <b>Đổi icon qua reply:</b> Reply tin nhắn Zalo + <code>/set_user_icon 👑</code>",
					"• <b>Đổi icon trong topic DM:</b> <code>/set_user_icon 🌸</code>",
					"• <b>Đổi icon theo UID:</b> <code>/set_user_icon &lt;uid&gt; &lt;icon&gt;</code>",
					"• <b>Xoá icon tuỳ chỉnh:</b> <code>/set_user_icon clear</code> hoặc <code>/set_user_icon &lt;uid&gt; clear</code>",
					"• <b>Xem icon hiện tại:</b> <code>/set_user_icon</code> (khi reply hoặc trong DM)",
					"• <b>Xem danh sách:</b> <code>/set_user_icon list</code>",
				].join("\n");
				await ctx.telegram.sendMessage(config.telegram.groupId, helpText, {
					...replyOpts,
					parse_mode: "HTML",
				});
				return;
			}

			// Case e: Reset / Clear
			if (parts.length === 1 && isClearWord(parts[0]!)) {
				if (!contextUid) {
					await ctx.telegram.sendMessage(
						config.telegram.groupId,
						"⚠️ Hãy reply tin nhắn Zalo, dùng trong topic DM, hoặc chỉ định UID: <code>/set_user_icon &lt;uid&gt; clear</code>",
						{ ...replyOpts, parse_mode: "HTML" },
					);
					return;
				}
				const deleted = store.deleteUserIcon(contextUid);
				const name = getUserDisplayName(contextUid);
				const defaultEmoji = senderEmoji(contextUid);
				const msg = deleted
					? `✅ Đã xoá icon tuỳ chỉnh của <b>${escapeHtml(name)}</b> (<code>${contextUid}</code>).\nTrở về icon mặc định: ${defaultEmoji}`
					: `ℹ️ User <b>${escapeHtml(name)}</b> (<code>${contextUid}</code>) chưa có icon tuỳ chỉnh nào. (Mặc định: ${defaultEmoji})`;
				await ctx.telegram.sendMessage(config.telegram.groupId, msg, {
					...replyOpts,
					parse_mode: "HTML",
				});
				return;
			}

			if (parts.length >= 2 && isClearWord(parts[1]!)) {
				const targetUid = parts[0]!;
				const deleted = store.deleteUserIcon(targetUid);
				const name = getUserDisplayName(targetUid);
				const defaultEmoji = senderEmoji(targetUid);
				const msg = deleted
					? `✅ Đã xoá icon tuỳ chỉnh của <b>${escapeHtml(name)}</b> (<code>${targetUid}</code>).\nTrở về icon mặc định: ${defaultEmoji}`
					: `ℹ️ User <b>${escapeHtml(name)}</b> (<code>${targetUid}</code>) chưa có icon tuỳ chỉnh nào. (Mặc định: ${defaultEmoji})`;
				await ctx.telegram.sendMessage(config.telegram.groupId, msg, {
					...replyOpts,
					parse_mode: "HTML",
				});
				return;
			}

			// Setting icon
			if (parts.length === 1) {
				if (!contextUid) {
					if (/^\d{5,}$/.test(parts[0]!)) {
						const targetUid = parts[0]!;
						const currentCustom = store.getUserIcon(targetUid);
						const activeEmoji = senderEmoji(targetUid);
						const name = getUserDisplayName(targetUid);
						const text = [
							`👤 User: <b>${escapeHtml(name)}</b> (<code>${targetUid}</code>)`,
							`🎨 Icon hiện tại: ${activeEmoji} ${currentCustom ? "<i>(tuỳ chỉnh)</i>" : "<i>(mặc định)</i>"}`,
							"",
							`💡 <b>Cách đổi:</b> <code>/set_user_icon ${targetUid} &lt;icon&gt;</code>`,
							`💡 <b>Cách xoá:</b> <code>/set_user_icon ${targetUid} clear</code>`,
						].join("\n");
						await ctx.telegram.sendMessage(config.telegram.groupId, text, {
							...replyOpts,
							parse_mode: "HTML",
						});
						return;
					}

					await ctx.telegram.sendMessage(
						config.telegram.groupId,
						"⚠️ Vui lòng reply tin nhắn Zalo, dùng trong topic DM, hoặc chỉ định UID: <code>/set_user_icon &lt;uid&gt; &lt;icon&gt;</code>",
						{ ...replyOpts, parse_mode: "HTML" },
					);
					return;
				}

				const icon = parts[0]!.trim();
				store.setUserIcon(contextUid, icon);
				const name = getUserDisplayName(contextUid);
				await ctx.telegram.sendMessage(
					config.telegram.groupId,
					`✅ Đã đặt icon cho <b>${escapeHtml(name)}</b> (<code>${contextUid}</code>): ${icon}`,
					{ ...replyOpts, parse_mode: "HTML" },
				);
				return;
			}

			let targetUid: string;
			let icon: string;
			if (/^\d{5,}$/.test(parts[0]!)) {
				targetUid = parts[0]!;
				icon = parts.slice(1).join(" ").trim();
			} else if (contextUid) {
				targetUid = contextUid;
				icon = parts.join(" ").trim();
			} else {
				targetUid = parts[0]!;
				icon = parts.slice(1).join(" ").trim();
			}

			store.setUserIcon(targetUid, icon);
			const name = getUserDisplayName(targetUid);
			await ctx.telegram.sendMessage(
				config.telegram.groupId,
				`✅ Đã đặt icon cho <b>${escapeHtml(name)}</b> (<code>${targetUid}</code>): ${icon}`,
				{ ...replyOpts, parse_mode: "HTML" },
			);
		},
	);

	tgBot.command("set_topic_name", async (ctx) => {
		if (ctx.chat.id !== config.telegram.groupId) return;

		const topicId =
			"message_thread_id" in ctx.message
				? (ctx.message.message_thread_id as number | undefined)
				: undefined;
		const replyOpts = topicId ? { message_thread_id: topicId } : {};

		if (!topicId) {
			await ctx.telegram.sendMessage(
				config.telegram.groupId,
				"⚠️ Lệnh này phải được gửi trong một topic cụ thể.",
				replyOpts,
			);
			return;
		}

		const entry = store.getEntryByTopic(topicId);
		if (!entry) {
			await ctx.telegram.sendMessage(
				config.telegram.groupId,
				"❌ Topic này chưa được map.",
				replyOpts,
			);
			return;
		}

		const requestedName = normalizeManualDisplayName(
			(ctx.message.text ?? "").replace(
				/^\/set_topic_name(?:@[A-Za-z0-9_]+)?\s*/i,
				"",
			),
		);
		if (!requestedName) {
			await ctx.telegram.sendMessage(
				config.telegram.groupId,
				"⚠️ Dùng: <code>/set_topic_name Tên mới</code>",
				{ ...replyOpts, parse_mode: "HTML" },
			);
			return;
		}

		if (entry.type === 0 && config.syncTopicAlias) {
			if (!ctx.from || ctx.from.is_bot || !config.telegram.allowedPrivateUserIds.includes(ctx.from.id)) {
				await ctx.telegram.sendMessage(config.telegram.groupId, "⚠️ Tài khoản này chưa được phép đổi tên liên hệ.", replyOpts);
				return;
			}
			const title = requestedName.replace(/^👤\s*/u, "").normalize("NFC");
			if (!title) {
				await ctx.telegram.sendMessage(config.telegram.groupId, "⚠️ Hãy nhập tên liên hệ.", replyOpts);
				return;
			}
			// Serialize edits for the same contact, including the Telegram edit.
			const uid = entry.zaloId;
			const previous = renameQueue.get(uid) ?? Promise.resolve("");
			const task = previous.catch(() => "").then(() =>
				renameAndSync(topicId, uid, title, () => currentApi));
			renameQueue.set(uid, task);
			try {
				await ctx.telegram.sendMessage(config.telegram.groupId, await task,
					{ ...replyOpts, parse_mode: "HTML" });
			} finally {
				if (renameQueue.get(uid) === task) renameQueue.delete(uid);
			}
			return;
		}

		const applied =
			entry.type === 1
				? await applyManualGroupDisplayName(
						topicId,
						entry.zaloId,
						requestedName,
				  )
				: await applyManualDmDisplayName(
						topicId,
						entry.zaloId,
						requestedName,
				  );

		if (entry.type === 0) {
			pendingNamePromptStore.clearPendingNamePrompt(topicId);
		}

		await ctx.telegram.sendMessage(
			config.telegram.groupId,
			applied
				? `✅ Đã đổi tên topic thành <b>${escapeHtml(requestedName)}</b>.`
				: `⚠️ Không đổi được tên topic trên Telegram.`,
			{ ...replyOpts, parse_mode: "HTML" },
		);
	});

	tgBot.command("set_topic_color", async (ctx) => {
		if (ctx.chat.id !== config.telegram.groupId) return;

		const topicId =
			"message_thread_id" in ctx.message
				? (ctx.message.message_thread_id as number | undefined)
				: undefined;
		const replyOpts = topicId ? { message_thread_id: topicId } : {};

		await ctx.telegram.sendMessage(
			config.telegram.groupId,
			"ℹ️ Telegram hiện không hỗ trợ đổi <b>icon_color</b> của topic sau khi đã tạo. " +
				"Bot chỉ đổi được màu lúc <b>createForumTopic</b>; còn topic đã có chỉ sửa được tên hoặc <b>icon_custom_emoji_id</b>.",
			{ ...replyOpts, parse_mode: "HTML" },
		);
	});

	tgBot.command("set_topic_icon_emoji", async (ctx) => {
		if (ctx.chat.id !== config.telegram.groupId) return;

		const topicId =
			"message_thread_id" in ctx.message
				? (ctx.message.message_thread_id as number | undefined)
				: undefined;
		const replyOpts = topicId ? { message_thread_id: topicId } : {};

		if (!topicId) {
			await ctx.telegram.sendMessage(
				config.telegram.groupId,
				"⚠️ Lệnh này phải được gửi trong một topic cụ thể.",
				replyOpts,
			);
			return;
		}

		const rawArg = (ctx.message.text ?? "")
			.replace(/^\/set_topic_icon_emoji(?:@[A-Za-z0-9_]+)?\s*/i, "")
			.trim();
		if (!rawArg || rawArg.toLowerCase() === "list") {
			const stickers =
				(await ctx.telegram.getForumTopicIconStickers()) as ForumTopicIconSticker[];
			const chunks = summarizeForumTopicIconChoices(stickers);
			if (chunks.length === 0) {
				await ctx.telegram.sendMessage(
					config.telegram.groupId,
					"ℹ️ Không lấy được danh sách topic icon từ Telegram lúc này.",
					{ ...replyOpts, parse_mode: "HTML" },
				);
				return;
			}

			for (const [index, chunk] of chunks.entries()) {
				const header =
					index === 0
						? `ℹ️ Dùng <code>/set_topic_icon_emoji &lt;emoji hoặc custom_emoji_id&gt;</code>.

Toàn bộ icon hỗ trợ (${stickers.length}):
`
						: `ℹ️ Icon hỗ trợ (tiếp ${index + 1}/${chunks.length}):
`;
				await ctx.telegram.sendMessage(
					config.telegram.groupId,
					`${header}${chunk}`,
					{ ...replyOpts, parse_mode: "HTML" },
				);
			}
			return;
		}

		const normalized = rawArg.toLowerCase();
		if (
			normalized == "none" ||
			normalized == "clear" ||
			normalized == "remove"
		) {
			try {
				await ctx.telegram.editForumTopic(config.telegram.groupId, topicId, {
					icon_custom_emoji_id: "",
				});
				await ctx.telegram.sendMessage(
					config.telegram.groupId,
					"✅ Đã gỡ custom emoji icon của topic.",
					{ ...replyOpts, parse_mode: "HTML" },
				);
			} catch (err) {
				await ctx.telegram.sendMessage(
					config.telegram.groupId,
					`❌ Không gỡ được topic icon: <code>${escapeHtml(err instanceof Error ? err.message : String(err))}</code>`,
					{ ...replyOpts, parse_mode: "HTML" },
				);
			}
			return;
		}

		const iconId = await resolveForumTopicIconEmojiId(rawArg);
		if (!iconId) {
			await ctx.telegram.sendMessage(
				config.telegram.groupId,
				"⚠️ Không tìm thấy topic icon hợp lệ. Dùng <code>/set_topic_icon_emoji list</code> để xem danh sách hỗ trợ và số thứ tự.",
				{ ...replyOpts, parse_mode: "HTML" },
			);
			return;
		}

		try {
			await ctx.telegram.editForumTopic(config.telegram.groupId, topicId, {
				icon_custom_emoji_id: iconId,
			});
			await ctx.telegram.sendMessage(
				config.telegram.groupId,
				`✅ Đã đổi topic icon sang <code>${escapeHtml(iconId)}</code>.`,
				{ ...replyOpts, parse_mode: "HTML" },
			);
		} catch (err) {
			await ctx.telegram.sendMessage(
				config.telegram.groupId,
				`❌ Không đổi được topic icon: <code>${escapeHtml(err instanceof Error ? err.message : String(err))}</code>`,
				{ ...replyOpts, parse_mode: "HTML" },
			);
		}
	});

	// /group_info - show Zalo group metadata and member names for the current topic.
	// Usage inside a Zalo group topic: /group_info [all] or /group_infoall
	const handleGroupInfoCommand = async (
		ctx: {
			chat?: { id: number };
			message: { text?: string; message_thread_id?: number };
			telegram: typeof tgBot.telegram;
		},
		forceAll = false,
	) => {
		if (!ctx.chat || ctx.chat.id !== config.telegram.groupId) return;
		const topicId = ctx.message.message_thread_id;
		const replyOpts = topicId ? { message_thread_id: topicId } : {};

		if (!topicId) {
			await ctx.telegram.sendMessage(
				config.telegram.groupId,
				"⚠️ Hãy gửi <code>/group_info</code> trong topic của nhóm Zalo cần xem.",
				{ ...replyOpts, parse_mode: "HTML" },
			);
			return;
		}

		const entry = store.getEntryByTopic(topicId);
		if (!entry || entry.type !== 1) {
			await ctx.telegram.sendMessage(
				config.telegram.groupId,
				"❌ Topic này không phải nhóm Zalo.",
				replyOpts,
			);
			return;
		}

		if (!currentApi) {
			await ctx.telegram.sendMessage(
				config.telegram.groupId,
				"❌ Zalo chưa kết nối",
				replyOpts,
			);
			return;
		}

		const showAll = forceAll || /\ball\b/i.test(ctx.message.text ?? "");
		const groupId = entry.zaloId;

		try {
			let groupData = await appGetGroupInfo(groupId);
			if (!groupData) {
				const info = (await currentApi.getGroupInfo(groupId)) as
					| {
							gridInfoMap?: Record<
								string,
								{
									name?: string;
									avt?: string;
									memVerList?: string[];
									currentMems?: Array<{
										id: string;
										dName?: string;
										zaloName?: string;
									}>;
									totalMember?: number;
									hasMoreMember?: number;
								}
							>;
					  }
					| undefined;
				groupData = info?.gridInfoMap?.[groupId] ?? null;
			}

			if (!groupData) {
				await ctx.telegram.sendMessage(
					config.telegram.groupId,
					"❌ Không lấy được thông tin nhóm từ Zalo API. Có thể session hết hạn hoặc Zalo đang giới hạn request.",
					replyOpts,
				);
				return;
			}

			const knownNames = new Map<string, string>();
			for (const member of groupData.currentMems ?? []) {
				const name = member.dName?.trim() || member.zaloName?.trim();
				if (member.id && name) knownNames.set(member.id, name);
			}

			const memberUids = Array.from(
				new Set(
					(groupData.memVerList ?? [])
						.map((value) => String(value).split("_")[0])
						.filter(Boolean),
				),
			);

			const missingUids = memberUids.filter((uid) => !knownNames.has(uid));
			if (missingUids.length > 0) {
				const appNames = await appGetGroupMembersInfo(missingUids).catch(
					() => null,
				);
				for (const uid of missingUids) {
					const name = appNames?.get(uid);
					if (name) knownNames.set(uid, name);
				}
			}

			const members = memberUids
				.map((uid) => {
					const aliasName = aliasCache.get(uid)?.trim();
					const profileName = knownNames.get(uid);
					return {
						uid,
						name: aliasName || profileName || uid,
						profileName,
						isAlias: Boolean(aliasName),
					};
				})
				.sort((a, b) => a.name.localeCompare(b.name, "vi"));

			const groupName = groupData.name?.trim() || entry.name;
			const totalMember = groupData.totalMember ?? memberUids.length;
			const resolvedCount = members.filter(
				(member) => member.name !== member.uid,
			).length;
			const displayLimit = showAll ? members.length : 120;
			const visibleMembers = members.slice(0, displayLimit);

			const headerLines = [
				`👥 <b>${escapeHtml(groupName)}</b>`,
				`Zalo ID: <code>${escapeHtml(groupId)}</code>`,
				`Thành viên: <b>${totalMember}</b>`,
				`Đọc được tên: <b>${resolvedCount}/${memberUids.length}</b>`,
			];
			if (!showAll && members.length > displayLimit) {
				headerLines.push(
					"",
					`ℹ️ Đang hiện ${displayLimit}/${members.length} người. Gõ <code>/group_info all</code> để xem hết.`,
				);
			}

			const lines = visibleMembers.map((member, index) => {
				const suffix =
					member.name === member.uid
						? ` <code>${escapeHtml(member.uid)}</code>`
						: member.isAlias &&
								member.profileName &&
								member.profileName !== member.name
							? ` <i>(${escapeHtml(member.profileName)})</i>`
							: "";
				return `${index + 1}. ${escapeHtml(member.name)}${suffix}`;
			});

			const chunks: string[] = [];
			let current = headerLines.join("\n") + "\n\n";
			for (const line of lines) {
				const candidate = current + line + "\n";
				if (candidate.length > 3500 && current.trim()) {
					chunks.push(current.trimEnd());
					current = line + "\n";
				} else {
					current = candidate;
				}
			}
			if (current.trim()) chunks.push(current.trimEnd());

			for (const chunk of chunks) {
				await ctx.telegram.sendMessage(config.telegram.groupId, chunk, {
					...replyOpts,
					parse_mode: "HTML",
				});
			}
		} catch (err) {
			await ctx.telegram.sendMessage(
				config.telegram.groupId,
				`❌ Lỗi lấy thông tin nhóm: <code>${escapeHtml(err instanceof Error ? err.message : String(err))}</code>`,
				{ ...replyOpts, parse_mode: "HTML" },
			);
		}
	};

	tgBot.command("group_info", async (ctx) => handleGroupInfoCommand(ctx));
	tgBot.command("group_infoall", async (ctx) =>
		handleGroupInfoCommand(ctx, true),
	);

	tgBot.command("recall", async (ctx) => {
		if (ctx.chat.id !== config.telegram.groupId) return;
		if (!currentApi) {
			await ctx.reply("❌ Zalo chưa kết nối");
			return;
		}

		const replyTo =
			"reply_to_message" in ctx.message
				? (ctx.message as { reply_to_message?: { message_id: number } })
						.reply_to_message
				: undefined;

		if (!replyTo) {
			await ctx.reply("ℹ️ Reply vào tin nhắn mình đã gửi rồi gõ /recall");
			return;
		}

		// 1. Try sentMsgStore (TG->Zalo messages we sent)
		const sent = sentMsgStore.get(replyTo.message_id);
		if (sent) {
			const { ThreadType } = await import("zca-js");
			const zaloThreadType =
				sent.threadType === 1 ? ThreadType.Group : ThreadType.User;

			try {
				let recalled = 0;
				for (const mid of sent.msgIds) {
					await currentApi.undo(
						{ msgId: mid, cliMsgId: 0 },
						sent.zaloId,
						zaloThreadType,
					);
					markRecalled(String(mid));
					recalled++;
				}
				console.log(
					`[TG→Zalo] Recall ${recalled} msgIds=[${sent.msgIds}] zaloId=${sent.zaloId}`,
				);
				await ctx.reply(`✅ Đã thu hồi ${recalled} tin nhắn trên Zalo`);
			} catch (err) {
				console.error("[TG→Zalo] Recall error:", err);
				await ctx.reply(
					`❌ Thu hồi thất bại: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
			return;
		}

		// 2. Fallback: try msgStore (Zalo->TG forwarded messages)
		const quote = msgStore.getQuote(replyTo.message_id);
		if (!quote) {
			await ctx.reply(
				"❌ Không tìm thấy tin nhắn đã gửi (chỉ thu hồi được tin mình gửi từ Telegram hoặc tin từ Zalo đã forward)",
			);
			return;
		}

		const { ThreadType } = await import("zca-js");
		const zaloThreadType =
			quote.threadType === 1 ? ThreadType.Group : ThreadType.User;
		try {
			await currentApi.undo(
				{
					msgId: Number(quote.msgId),
					cliMsgId: quote.cliMsgId ? Number(quote.cliMsgId) : 0,
				},
				quote.zaloId,
				zaloThreadType,
			);
			markRecalled(quote.msgId);
			console.log(
				`[TG→Zalo] Recall msgId=${quote.msgId} zaloId=${quote.zaloId} (Zalo->TG)`,
			);
			await ctx.reply("✅ Đã thu hồi tin nhắn trên Zalo");
		} catch (err) {
			console.error("[TG→Zalo] Recall error (Zalo->TG):", err);
			await ctx.reply(
				`❌ Thu hồi thất bại: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
	});

	tgBot.command("search", async (ctx) => {
		if (ctx.chat.id !== config.telegram.groupId) return;
		const threadId =
			"message_thread_id" in ctx.message
				? (ctx.message.message_thread_id as number | undefined)
				: undefined;
		const replyOpts = threadId ? { message_thread_id: threadId } : {};

		const query = (ctx.message.text ?? "")
			.replace(/^\/search(?:@[A-Za-z0-9_]+)?\s*/i, "")
			.trim();
		if (!query) {
			await ctx.telegram.sendMessage(
				config.telegram.groupId,
				"🔍 Cú pháp: <code>/search Tên lưu, tên thật hoặc số điện thoại</code>\nHỗ trợ cả <code>/search ...</code> lẫn <code>/search@zalo_tele_bridge_bot ...</code>.\nVí dụ số: <code>094.495.3545</code> hoặc <code>094 593 5345</code>.",
				{ ...replyOpts, parse_mode: "HTML" },
			);
			return;
		}

		if (!currentApi) {
			await ctx.telegram.sendMessage(
				config.telegram.groupId,
				"❌ Zalo chưa kết nối",
				replyOpts,
			);
			return;
		}

		if (!friendsCache.isFresh()) {
			try {
				await refreshFriendsCache(currentApi);
			} catch (err) {
				console.error("[/search] refreshFriendsCache failed:", err);
			}
		}

		const phoneQuery = normalizePhoneSearchQuery(query);
		if (phoneQuery) {
			try {
				const user = (await currentApi.findUser(phoneQuery)) as
					| {
							uid?: string;
							display_name?: string;
							zalo_name?: string;
					  }
					| undefined;

				if (!user?.uid) {
					await ctx.telegram.sendMessage(
						config.telegram.groupId,
						`🔍 Không tìm thấy tài khoản Zalo cho số <b>${phoneQuery}</b>.`,
						{ ...replyOpts, parse_mode: "HTML" },
					);
					return;
				}

				const cachedFriend = friendsCache.getByUserId(user.uid);
				const displayName = cachedFriend
					? formatFriendSearchLabel(cachedFriend)
					: aliasCache.label(
							user.uid,
							user.display_name || user.zalo_name || `Zalo ${user.uid}`,
						);
				const existingTopicId = store.getTopicByZalo(user.uid, 0);
				const button: { text: string; callback_data: string } =
					existingTopicId !== undefined
						? { text: `👤 ${displayName} ✅`, callback_data: `sc:${user.uid}` }
						: { text: `👤 ${displayName}`, callback_data: `sc:${user.uid}` };

				await ctx.telegram.sendMessage(
					config.telegram.groupId,
					`📱 Tìm thấy theo số <b>${phoneQuery}</b>:

✅ = đã có topic • Nhấn để mở nếu đã map, hoặc tạo nếu chưa có`,
					{
						...replyOpts,
						parse_mode: "HTML",
						reply_markup: {
							inline_keyboard: [[button]],
						},
					},
				);
				return;
			} catch (err) {
				console.error("[/search] findUser failed:", err);
				await ctx.telegram.sendMessage(
					config.telegram.groupId,
					`❌ Lỗi tìm số điện thoại <b>${phoneQuery}</b>: ${err instanceof Error ? err.message : String(err)}`,
					{ ...replyOpts, parse_mode: "HTML" },
				);
				return;
			}
		}

		// Refresh groups cache if stale
		if (!groupsCache.isFresh()) {
			try {
				const rawGroups = (await currentApi.getAllGroups()) as
					| { gridVerMap?: Record<string, string> }
					| undefined;
				const groupIds = Object.keys(rawGroups?.gridVerMap ?? {});
				if (groupIds.length > 0) {
					// Fetch info in batches of 50
					const BATCH = 50;
					const allGroupInfo: Array<{
						groupId: string;
						name: string;
						totalMember: number;
					}> = [];
					for (let i = 0; i < groupIds.length; i += BATCH) {
						const batch = groupIds.slice(i, i + BATCH);
						try {
							const info = (await currentApi.getGroupInfo(batch)) as
								| {
										gridInfoMap?: Record<
											string,
											{ name: string; totalMember: number }
										>;
								  }
								| undefined;
							for (const [gid, g] of Object.entries(info?.gridInfoMap ?? {})) {
								allGroupInfo.push({
									groupId: gid,
									name: g.name,
									totalMember: g.totalMember,
								});
							}
						} catch {
							/* skip batch on error */
						}
					}
					groupsCache.set(allGroupInfo);
				}
			} catch (err) {
				console.error("[/search] getAllGroups failed:", err);
			}
		}

		const friendResults = friendsCache.search(query, 8);
		const groupResults = groupsCache.search(query, 8);

		if (friendResults.length === 0 && groupResults.length === 0) {
			await ctx.telegram.sendMessage(
				config.telegram.groupId,
				`🔍 Không tìm thấy bạn bè hay nhóm nào khớp bí danh, tên thật hoặc số điện thoại "<b>${query}</b>".`,
				{ ...replyOpts, parse_mode: "HTML" },
			);
			return;
		}

		const buttons: Array<
			Array<
				{ text: string; callback_data: string } | { text: string; url: string }
			>
		> = [];
		for (const f of friendResults) {
			const existingTopicId = store.getTopicByZalo(f.userId, 0);
			const label = formatFriendSearchLabel(f);
			buttons.push([
				existingTopicId !== undefined
					? { text: `👤 ${label} ✅`, callback_data: `sc:${f.userId}` }
					: { text: `👤 ${label}`, callback_data: `sc:${f.userId}` },
			]);
		}
		for (const g of groupResults) {
			const existingTopicId = store.getTopicByZalo(g.groupId, 1);
			buttons.push([
				existingTopicId !== undefined
					? {
							text: `👥 ${g.name} (${g.totalMember} TV) ✅`,
							callback_data: `sg:${g.groupId}`,
						}
					: {
							text: `👥 ${g.name} (${g.totalMember} TV)`,
							callback_data: `sg:${g.groupId}`,
						},
			]);
		}

		const parts: string[] = [`🔍 Kết quả "<b>${query}</b>":`, ""];
		if (friendResults.length > 0)
			parts.push(`👤 <b>Bạn bè</b> (${friendResults.length}):`);
		if (groupResults.length > 0)
			parts.push(`👥 <b>Nhóm</b> (${groupResults.length}):`);
		parts.push(
			"",
			"✅ = đã có topic • Nhấn để mở nếu đã map, hoặc tạo nếu chưa có",
		);

		await ctx.telegram.sendMessage(config.telegram.groupId, parts.join("\n"), {
			...replyOpts,
			parse_mode: "HTML",
			reply_markup: { inline_keyboard: buttons },
		});
	});

	tgBot.command(["send_contact", "contact", "card", "danhba"], async (ctx) => {
		if (ctx.chat.id !== config.telegram.groupId) return;
		const threadId =
			"message_thread_id" in ctx.message
				? (ctx.message.message_thread_id as number | undefined)
				: undefined;
		const replyOpts = threadId ? { message_thread_id: threadId } : {};

		const text = ctx.message.text ?? "";
		const query = text
			.replace(
				/^\/(?:send_contact|contact|card|danhba)(?:@[A-Za-z0-9_]+)?\s*/i,
				"",
			)
			.trim();

		const contactsFilePath = getContactsFilePath();

		// 1. Không tham số hoặc `/send_contact list`
		if (!query || query.toLowerCase() === "list") {
			const contacts = loadContacts();
			if (contacts.length === 0) {
				const sampleToml = `# Tạo file tại: ${contactsFilePath}\n\n[sep_hung]\nname = "Nguyễn Văn Hùng"\nphone = "0988123456"\nnote = "Giám đốc Sở"\n\n[[contacts]]\nname = "Bác Sĩ Nam"\nphone = "0912345678"`;
				await ctx.telegram.sendMessage(
					config.telegram.groupId,
					`📇 <b>Danh bạ Zalo</b>\n\n` +
						`File cấu hình: <code>${escapeHtml(contactsFilePath)}</code>\n` +
						`<i>(Chưa có liên hệ nào hoặc file chưa tồn tại)</i>\n\n` +
						`<b>Mẫu file TOML:</b>\n<pre><code class="language-toml">${escapeHtml(sampleToml)}</code></pre>\n\n` +
						`ℹ️ <i>Sửa file trên máy home/Dropbox, bot sẽ tự cập nhật ngay.</i>`,
					{ ...replyOpts, parse_mode: "HTML" },
				);
				return;
			}

			const lines = contacts.map((c, idx) => {
				const phoneStr = c.phone
					? ` • 📞 <code>${escapeHtml(c.phone)}</code>`
					: "";
				const emailStr = c.email
					? ` • ✉️ <code>${escapeHtml(c.email)}</code>`
					: "";
				const uidStr = c.uid
					? `\n   UID: <code>${escapeHtml(c.uid)}</code>`
					: "";
				const noteStr = c.note ? `\n   <i>(${escapeHtml(c.note)})</i>` : "";
				return `<b>${idx + 1}. ${escapeHtml(c.name)}</b> (<code>${escapeHtml(c.key)}</code>)${phoneStr}${emailStr}${uidStr}${noteStr}`;
			});

			const msgContent =
				`📇 <b>Danh bạ Zalo (${contacts.length} liên hệ)</b>\n` +
				`File: <code>${escapeHtml(contactsFilePath)}</code>\n\n` +
				`${lines.join("\n\n")}\n\n` +
				`💡 <b>Cách gửi thông tin liên hệ:</b>\n` +
				`• Chuyển vào topic DM/Group muốn gửi\n` +
				`• Gõ: <code>/send_contact &lt;key | tên | số điện thoại | UID&gt;</code>\n` +
				`• Ví dụ: <code>/send_contact sep_hung</code> hoặc <code>/send_contact 0988123456</code>`;

			await ctx.telegram.sendMessage(config.telegram.groupId, msgContent, {
				...replyOpts,
				parse_mode: "HTML",
			});
			return;
		}

		// 2. Có tham số query: kiểm tra topic
		if (!threadId) {
			await ctx.telegram.sendMessage(
				config.telegram.groupId,
				"❌ Vui lòng sử dụng lệnh này bên trong topic DM hoặc Group Zalo cần gửi.",
				{ ...replyOpts, parse_mode: "HTML" },
			);
			return;
		}

		const entry = store.getEntryByTopic(threadId);
		if (!entry) {
			await ctx.telegram.sendMessage(
				config.telegram.groupId,
				"❌ Topic này không liên kết với cuộc trò chuyện Zalo nào.",
				{ ...replyOpts, parse_mode: "HTML" },
			);
			return;
		}

		if (!currentApi) {
			await ctx.telegram.sendMessage(
				config.telegram.groupId,
				"❌ Zalo chưa kết nối.",
				{ ...replyOpts, parse_mode: "HTML" },
			);
			return;
		}

		const contact = findContact(query);
		if (!contact) {
			await ctx.telegram.sendMessage(
				config.telegram.groupId,
				`❌ Không tìm thấy liên hệ nào khớp với: <code>${escapeHtml(query)}</code>\n\nGõ <code>/send_contact</code> để xem danh sách có sẵn.`,
				{ ...replyOpts, parse_mode: "HTML" },
			);
			return;
		}

		// Gửi liên hệ sang Zalo
		sentMsgStore.markSending(entry.zaloId);
		try {
			const zaloThreadType =
				entry.type === 1 ? ThreadType.Group : ThreadType.User;

			let sentSuccess = false;
			let zaloMsgId: string | number | undefined;

			if (contact.uid) {
				// Có UID: Thử gửi danh thiếp Zalo
				try {
					const cardRes = (await currentApi.sendCard(
						{
							userId: contact.uid,
							phoneNumber: contact.phone,
						},
						entry.zaloId,
						zaloThreadType,
					)) as
						| { msgId?: number | string; message?: { msgId?: number | string } }
						| undefined;

					zaloMsgId = cardRes?.msgId ?? cardRes?.message?.msgId;
					sentSuccess = true;
				} catch (cardErr) {
					console.warn(
						`[TG→Zalo] sendCard failed, falling back to text:`,
						cardErr,
					);
					const fallbackText =
						`📇 Danh bạ: ${contact.name}` +
						(contact.phone ? `\n📞 SĐT: ${contact.phone}` : "") +
						(contact.email ? `\n✉️ Email: ${contact.email}` : "") +
						(contact.note ? `\n📝 Ghi chú: ${contact.note}` : "");
					const textRes = (await currentApi.sendMessage(
						{ msg: fallbackText },
						entry.zaloId,
						zaloThreadType,
					)) as { message?: { msgId?: number | string } } | undefined;
					zaloMsgId = textRes?.message?.msgId;

					await ctx.telegram.sendMessage(
						config.telegram.groupId,
						`⚠️ Không gửi được dạng thẻ danh thiếp (do Zalo hạn chế loại chat), đã tự động gửi tin nhắn văn bản thông tin liên hệ của <b>${escapeHtml(contact.name)}</b>.`,
						{ ...replyOpts, parse_mode: "HTML" },
					);
					sentSuccess = true;
				}
			} else {
				// KHÔNG CÓ UID: Trực tiếp gửi tin nhắn văn bản thông tin liên hệ
				const infoText =
					`📇 Danh bạ: ${contact.name}` +
					(contact.phone ? `\n📞 SĐT: ${contact.phone}` : "") +
					(contact.email ? `\n✉️ Email: ${contact.email}` : "") +
					(contact.note ? `\n📝 Ghi chú: ${contact.note}` : "");

				const textRes = (await currentApi.sendMessage(
					{ msg: infoText },
					entry.zaloId,
					zaloThreadType,
				)) as { message?: { msgId?: number | string } } | undefined;
				zaloMsgId = textRes?.message?.msgId;
				sentSuccess = true;
			}

			if (sentSuccess) {
				if (zaloMsgId !== undefined) {
					const numZaloMsgId = Number(zaloMsgId);
					sentMsgStore.save(ctx.message.message_id, {
						msgIds: [!Number.isNaN(numZaloMsgId) ? numZaloMsgId : 0],
						zaloId: entry.zaloId,
						threadType: entry.type,
					});
					const ownUid = String(currentApi.getOwnId?.() ?? "");
					msgStore.save(ctx.message.message_id, [String(zaloMsgId)], {
						msgId: String(zaloMsgId),
						cliMsgId: "",
						uidFrom: ownUid,
						ts: String(Math.floor(Date.now() / 1000)),
						msgType: "webchat",
						content: `📇 [Danh bạ] ${contact.name}${contact.phone ? ` - ${contact.phone}` : ""}${contact.email ? ` - ${contact.email}` : ""}`,
						ttl: 0,
						zaloId: entry.zaloId,
						threadType: entry.type,
					});
				}

				await ctx.telegram.sendMessage(
					config.telegram.groupId,
					`✅ Đã gửi thông tin liên hệ của <b>${escapeHtml(contact.name)}</b> sang Zalo!`,
					{ ...replyOpts, parse_mode: "HTML" },
				);
			}
		} catch (err) {
			console.error("[TG→Zalo] /send_contact error:", err);
			await ctx.telegram.sendMessage(
				config.telegram.groupId,
				`❌ Lỗi gửi thông tin liên hệ: <code>${escapeHtml(err instanceof Error ? err.message : String(err))}</code>`,
				{ ...replyOpts, parse_mode: "HTML" },
			);
		} finally {
			sentMsgStore.unmarkSending(entry.zaloId);
		}
	});

	tgBot.command(["add_contact", "set_contact", "save_contact"], async (ctx) => {
		if (ctx.chat.id !== config.telegram.groupId) return;
		const threadId =
			"message_thread_id" in ctx.message
				? (ctx.message.message_thread_id as number | undefined)
				: undefined;
		const replyOpts = threadId ? { message_thread_id: threadId } : {};

		const text = ctx.message.text ?? "";
		const cmdArgs = text
			.replace(
				/^\/(?:add_contact|set_contact|save_contact)(?:@[A-Za-z0-9_]+)?\s*/i,
				"",
			)
			.trim();

		let rawContent = cmdArgs;
		let overrideKey: string | undefined;

		const repliedMsg =
			"reply_to_message" in ctx.message
				? ctx.message.reply_to_message
				: undefined;
		const repliedText = repliedMsg
			? ("text" in repliedMsg ? (repliedMsg.text ?? "") : "") ||
				("caption" in repliedMsg ? (repliedMsg.caption ?? "") : "")
			: "";

		if (repliedText) {
			if (cmdArgs) {
				const aliasMatch = cmdArgs.match(/^\[?\s*([a-zA-Z0-9_-]+)\s*\]?$/);
				if (aliasMatch) {
					overrideKey = aliasMatch[1];
				}
			}
			rawContent = repliedText;
		}

		const contactsFilePath = getContactsFilePath();

		// Nếu không có nội dung cả từ lệnh lẫn reply -> hiển thị hướng dẫn chi tiết
		if (!rawContent) {
			const guideText =
				`📝 <b>Hướng dẫn Thêm / Cập nhật Danh bạ Zalo</b>\n\n` +
				`File lưu trữ: <code>${escapeHtml(contactsFilePath)}</code>\n\n` +
				`<b>Cách 1: Sao chép danh thiếp / vCard (Nhiều dòng)</b>\n` +
				`Gõ lệnh kèm thông tin:\n` +
				`<code>/add_contact\n` +
				`Name: C Kiều Anh Syt\n` +
				`Mobile: 098 669 62 86\n` +
				`Home: nguyenkieuanhvp85@gmail.com\n` +
				`Note: Sở Y tế</code>\n\n` +
				`<b>Cách 2: Reply tin nhắn chứa danh thiếp</b>\n` +
				`• Reply tin nhắn thông tin liên hệ\n` +
				`• Gõ: <code>/add_contact</code> (hoặc <code>/add_contact [alias]</code> để đặt key riêng)\n\n` +
				`<b>Cách 3: Cú pháp nhanh 1 dòng</b>\n` +
				`• <code>/add_contact [kieu_anh] C Kiều Anh Syt 0986696286 nguyenkieuanhvp85@gmail.com</code>\n` +
				`• Hoặc tự sinh key: <code>/add_contact C Kiều Anh Syt 0986696286</code>\n\n` +
				`<i>(Hỗ trợ các trường: Name/Tên, Mobile/Phone/SĐT, Home/Email, Note/Ghi chú, UID, Key/Alias)</i>`;

			await ctx.telegram.sendMessage(config.telegram.groupId, guideText, {
				...replyOpts,
				parse_mode: "HTML",
			});
			return;
		}

		// Parse thông tin
		const parsed = parseContactInput(rawContent);
		if (overrideKey) {
			parsed.key = overrideKey;
		}

		if (!parsed.name && !parsed.phone) {
			await ctx.telegram.sendMessage(
				config.telegram.groupId,
				`❌ Không nhận diện được <b>Tên</b> hoặc <b>Số điện thoại</b> trong nội dung.\n\nVui lòng kiểm tra lại định dạng hoặc gõ <code>/add_contact</code> để xem hướng dẫn.`,
				{ ...replyOpts, parse_mode: "HTML" },
			);
			return;
		}

		const key =
			parsed.key ||
			generateContactKey(parsed.name || parsed.phone || "contact");
		const name = parsed.name || key;

		const finalEntry: ContactEntry = {
			key,
			name,
		};
		if (parsed.phone) finalEntry.phone = parsed.phone;
		if (parsed.email) finalEntry.email = parsed.email;
		if (parsed.uid) finalEntry.uid = parsed.uid;
		if (parsed.note) finalEntry.note = parsed.note;

		try {
			const { isNew, entry: saved } = saveOrUpdateContact(finalEntry);

			const details: string[] = [
				`🔑 <b>Key (alias):</b> <code>${escapeHtml(saved.key)}</code>`,
				`👤 <b>Tên:</b> <b>${escapeHtml(saved.name)}</b>`,
			];
			if (saved.phone)
				details.push(`📞 <b>SĐT:</b> <code>${escapeHtml(saved.phone)}</code>`);
			if (saved.email)
				details.push(`✉️ <b>Email:</b> <code>${escapeHtml(saved.email)}</code>`);
			if (saved.uid)
				details.push(`🆔 <b>UID:</b> <code>${escapeHtml(saved.uid)}</code>`);
			if (saved.note)
				details.push(`📝 <b>Ghi chú:</b> <i>${escapeHtml(saved.note)}</i>`);

			const successMsg =
				`✅ <b>Đã ${isNew ? "thêm mới" : "cập nhật"} liên hệ danh bạ thành công!</b>\n\n` +
				`${details.join("\n")}\n\n` +
				`📁 <i>File:</i> <code>${escapeHtml(contactsFilePath)}</code>\n` +
				`💡 <i>Để gửi liên hệ này, vào topic Zalo và gõ:</i>\n` +
				`<code>/send_contact ${escapeHtml(saved.key)}</code>`;

			await ctx.telegram.sendMessage(config.telegram.groupId, successMsg, {
				...replyOpts,
				parse_mode: "HTML",
			});
		} catch (err) {
			console.error("[TG] /add_contact error:", err);
			await ctx.telegram.sendMessage(
				config.telegram.groupId,
				`❌ Lỗi khi lưu danh bạ: <code>${escapeHtml(err instanceof Error ? err.message : String(err))}</code>`,
				{ ...replyOpts, parse_mode: "HTML" },
			);
		}
	});


	tgBot.command("unread", async (ctx) => {
		const isPrivate = ctx.chat.type === "private";
		const isFromGroup = ctx.chat.id === config.telegram.groupId;
		const isAllowedPrivate =
			isPrivate &&
			ctx.from !== undefined &&
			config.telegram.allowedPrivateUserIds.includes(ctx.from.id);

		if (!isFromGroup && !isAllowedPrivate) {
			if (isPrivate) {
				await ctx.telegram.sendMessage(
					ctx.chat.id,
					"❌ Lệnh này chỉ dùng trong group bridge hoặc từ private chat đã được cấp quyền.",
				);
			} else {
				console.log(
					`[/unread] Bỏ qua từ chat ${ctx.chat.id} (không phải group ${config.telegram.groupId} hoặc private allowlist)`,
				);
			}
			return;
		}

		const targetChatId = ctx.chat.id;
		const threadId =
			isFromGroup && "message_thread_id" in ctx.message
				? (ctx.message.message_thread_id as number | undefined)
				: undefined;
		const replyOpts = threadId ? { message_thread_id: threadId } : {};

		if (!currentApi) {
			await ctx.telegram.sendMessage(
				targetChatId,
				"❌ Zalo chưa kết nối",
				replyOpts,
			);
			return;
		}

		try {
			const dashboard = await buildUnreadDashboard(currentApi);
			await ctx.telegram.sendMessage(targetChatId, dashboard.text, {
				...replyOpts,
				parse_mode: "HTML",
				reply_markup: dashboard.replyMarkup,
			});
		} catch (err) {
			console.error("[/unread]", err);
			await ctx.telegram.sendMessage(
				targetChatId,
				`❌ Không thể tải danh sách unread: ${escapeHtml(err instanceof Error ? err.message : String(err))}`,
				{ ...replyOpts, parse_mode: "HTML" },
			);
		}
	});

	tgBot.command("open_phone", async (ctx) => {
		const isPrivate = ctx.chat.type === "private";
		const isFromGroup = ctx.chat.id === config.telegram.groupId;
		if (!isPrivate && !isFromGroup) return;

		const threadId =
			isFromGroup && "message_thread_id" in ctx.message
				? (ctx.message.message_thread_id as number | undefined)
				: undefined;
		const replyOpts = threadId ? { message_thread_id: threadId } : {};

		if (!currentApi) {
			await ctx.telegram.sendMessage(
				ctx.chat.id,
				"❌ Zalo chưa kết nối",
				replyOpts,
			);
			return;
		}

		const text =
			ctx.message && "text" in ctx.message ? (ctx.message.text ?? "") : "";
		const [headerLine = "", ...bodyLines] = text.split(/\r?\n/);
		const parts = headerLine.trim().split(/\s+/).filter(Boolean);
		const phoneQuery = normalizePhoneSearchQuery(parts[1] ?? "");
		const requestId = parts[2]?.trim();
		const payloadMessage = bodyLines.join("\n").trim();

		if (!phoneQuery) {
			await ctx.telegram.sendMessage(
				ctx.chat.id,
				"⚠️ Dùng: <code>/open_phone &lt;số điện thoại&gt; [request_id]</code>\nVí dụ: <code>/open_phone 0912345678 req123</code>",
				{ ...replyOpts, parse_mode: "HTML" },
			);
			return;
		}

		if (!friendsCache.isFresh()) {
			try {
				await refreshFriendsCache(currentApi);
			} catch (err) {
				console.error("[/open_phone] refreshFriendsCache failed:", err);
			}
		}

		try {
			const user = (await currentApi.findUser(phoneQuery)) as
				| OpenPhoneSearchUser
				| undefined;
			if (!user?.uid) {
				const lines = [
					`❌ Không tìm thấy tài khoản Zalo cho số <code>${phoneQuery}</code>.`,
				];
				if (requestId)
					lines.push(`<code>REQUEST_ID=${escapeHtml(requestId)}</code>`);
				await ctx.telegram.sendMessage(ctx.chat.id, lines.join("\n"), {
					...replyOpts,
					parse_mode: "HTML",
				});
				return;
			}

			const topic = await ensureDmTopicForUser(user);
			if (payloadMessage) {
				await ctx.telegram.sendMessage(
					config.telegram.groupId,
					payloadMessage,
					{ message_thread_id: topic.topicId },
				);
			}

			await ctx.telegram.sendMessage(
				ctx.chat.id,
				[
					`✅ Topic sẵn sàng cho <b>${escapeHtml(topic.displayName)}</b>.`,
					`📱 <code>${phoneQuery}</code>`,
					`🔗 <code>${escapeHtml(topic.url)}</code>`,
				].join("\n"),
				{
					...replyOpts,
					parse_mode: "HTML",
				},
			);
		} catch (err) {
			console.error("[/open_phone]", err);
			const lines = [
				`❌ Lỗi mở topic cho số <code>${phoneQuery}</code>: ${escapeHtml(err instanceof Error ? err.message : String(err))}`,
			];
			if (requestId)
				lines.push(`<code>REQUEST_ID=${escapeHtml(requestId)}</code>`);
			await ctx.telegram.sendMessage(ctx.chat.id, lines.join("\n"), {
				...replyOpts,
				parse_mode: "HTML",
			});
		}
	});

	tgBot.command("message_search", async (ctx) => {
		if (ctx.chat.id !== config.telegram.groupId) return;
		const threadId =
			"message_thread_id" in ctx.message
				? (ctx.message.message_thread_id as number | undefined)
				: undefined;
		const replyOpts = threadId ? { message_thread_id: threadId } : {};

		const query = (ctx.message.text ?? "")
			.replace(/^\/message_search(?:@[A-Za-z0-9_]+)?\s*/i, "")
			.trim();
		if (!query) {
			await ctx.telegram.sendMessage(
				config.telegram.groupId,
				"🔎 Cú pháp: /message_search <từ khóa>\nTìm trong các tin nhắn Zalo đã được sync gần đây qua bridge (dựa trên cache cục bộ hiện có, không phải toàn bộ lịch sử cloud).",
				replyOpts,
			);
			return;
		}

		const searchableCount = msgStore.getSearchableCount();
		const hits = msgStore.searchByContent(query, 8);
		if (hits.length === 0) {
			await ctx.telegram.sendMessage(
				config.telegram.groupId,
				`🔎 Không tìm thấy nội dung phù hợp với: ${query}\n(Hiện chỉ tìm trong ${searchableCount} tin nhắn đã sync còn nằm trong cache gần đây.)`,
				replyOpts,
			);
			return;
		}

		const lines = [
			`🔎 Kết quả nội dung cho: ${query}`,
			`Tìm trong ${searchableCount} tin nhắn đã sync gần đây.`,
			"",
		];
		const buttons: Array<Array<{ text: string; url: string }>> = [];

		hits.forEach((hit, index) => {
			const topicId = store.getTopicByZalo(
				hit.quote.zaloId,
				hit.quote.threadType,
			);
			const entry =
				topicId !== undefined ? store.getEntryByTopic(topicId) : undefined;
			const sourceName =
				entry?.name ??
				(hit.quote.threadType === 1
					? `Nhóm ${hit.quote.zaloId}`
					: `Chat ${hit.quote.zaloId}`);
			lines.push(`${index + 1}. ${sourceName}`);
			lines.push(`   ${hit.snippet}`);
			lines.push("");
			buttons.push([
				{
					text: `${index + 1}. ${truncateSearchLabel(sourceName)}`,
					url: buildMessageUrl(hit.tgMsgId),
				},
			]);
		});

		lines.push("↗ Nhấn nút để mở đúng tin nhắn trong Telegram.");

		await ctx.telegram.sendMessage(config.telegram.groupId, lines.join("\n"), {
			...replyOpts,
			reply_markup: { inline_keyboard: buttons },
		});
	});

	// /addgroup — list all groups without a topic and let user pick
	tgBot.command("addgroup", async (ctx) => {
		if (ctx.chat.id !== config.telegram.groupId) return;
		const threadId =
			"message_thread_id" in ctx.message
				? (ctx.message.message_thread_id as number | undefined)
				: undefined;
		const replyOpts = threadId ? { message_thread_id: threadId } : {};

		if (!currentApi) {
			await ctx.telegram.sendMessage(
				config.telegram.groupId,
				"❌ Zalo chưa kết nối",
				replyOpts,
			);
			return;
		}

		// Refresh groups cache if stale
		if (!groupsCache.isFresh()) {
			await ctx.telegram.sendMessage(
				config.telegram.groupId,
				"⏳ Đang tải danh sách nhóm...",
				replyOpts,
			);
			try {
				const rawGroups = (await currentApi.getAllGroups()) as
					| { gridVerMap?: Record<string, string> }
					| undefined;
				const groupIds = Object.keys(rawGroups?.gridVerMap ?? {});
				const BATCH = 50;
				const allGroupInfo: Array<{
					groupId: string;
					name: string;
					totalMember: number;
				}> = [];
				for (let i = 0; i < groupIds.length; i += BATCH) {
					const batch = groupIds.slice(i, i + BATCH);
					try {
						const info = (await currentApi.getGroupInfo(batch)) as
							| {
									gridInfoMap?: Record<
										string,
										{ name: string; totalMember: number }
									>;
							  }
							| undefined;
						for (const [gid, g] of Object.entries(info?.gridInfoMap ?? {})) {
							allGroupInfo.push({
								groupId: gid,
								name: g.name,
								totalMember: g.totalMember,
							});
						}
					} catch {
						/* skip */
					}
				}
				groupsCache.set(allGroupInfo);
			} catch (err) {
				console.error("[/addgroup] failed:", err);
				await ctx.telegram.sendMessage(
					config.telegram.groupId,
					"❌ Không lấy được danh sách nhóm.",
					replyOpts,
				);
				return;
			}
		}

		// Show unmapped groups (no topic yet), sorted by name
		const unmapped = groupsCache
			.search("", 50)
			.filter((g) => store.getTopicByZalo(g.groupId, 1) === undefined)
			.sort((a, b) => a.name.localeCompare(b.name, "vi"));

		if (unmapped.length === 0) {
			await ctx.telegram.sendMessage(
				config.telegram.groupId,
				"✅ Tất cả nhóm Zalo đã có topic rồi!",
				replyOpts,
			);
			return;
		}

		const buttons = unmapped.slice(0, 30).map((g) => [
			{
				text: `👥 ${g.name} (${g.totalMember} TV)`,
				callback_data: `sg:${g.groupId}`,
			},
		]);

		await ctx.telegram.sendMessage(
			config.telegram.groupId,
			`📋 <b>Nhóm chưa có topic</b> (${unmapped.length}):\nNhấn để tạo topic:`,
			{
				...replyOpts,
				parse_mode: "HTML",
				reply_markup: { inline_keyboard: buttons },
			},
		);
	});

	// ── /addfriend <số điện thoại> ─────────────────────────────────────────────
	tgBot.command("addfriend", async (ctx) => {
		if (ctx.chat.id !== config.telegram.groupId) return;
		const threadId =
			"message_thread_id" in ctx.message
				? (ctx.message.message_thread_id as number | undefined)
				: undefined;
		const replyOpts = threadId ? { message_thread_id: threadId } : {};

		if (!currentApi) {
			await ctx.telegram.sendMessage(
				config.telegram.groupId,
				"❌ Zalo chưa kết nối",
				replyOpts,
			);
			return;
		}

		const text = ctx.message && "text" in ctx.message ? ctx.message.text : "";
		const phone = text.split(/\s+/)[1]?.replace(/[^0-9+]/g, "");
		if (!phone) {
			await ctx.telegram.sendMessage(
				config.telegram.groupId,
				"⚠️ Dùng: <code>/addfriend &lt;số điện thoại&gt;</code>\nVí dụ: <code>/addfriend 0912345678</code>",
				{ ...replyOpts, parse_mode: "HTML" },
			);
			return;
		}

		try {
			const user = (await currentApi.findUser(phone)) as
				| {
						uid?: string;
						display_name?: string;
						zalo_name?: string;
						avatar?: string;
						globalId?: string;
				  }
				| undefined;

			if (!user?.uid) {
				await ctx.telegram.sendMessage(
					config.telegram.groupId,
					`❌ Không tìm thấy người dùng với SĐT <code>${phone}</code>`,
					{ ...replyOpts, parse_mode: "HTML" },
				);
				return;
			}

			const name = user.display_name ?? user.zalo_name ?? `UID ${user.uid}`;
			const status = (await currentApi.getFriendRequestStatus(user.uid)) as
				| {
						is_friend?: number;
						is_requested?: number;
						is_requesting?: number;
				  }
				| undefined;

			let statusLine = "";
			if (status?.is_friend) statusLine = "✅ Đã là bạn bè";
			else if (status?.is_requesting) statusLine = "⏳ Đang chờ họ chấp nhận";
			else if (status?.is_requested)
				statusLine = "📩 Họ đang chờ bạn chấp nhận";

			const keyboard = statusLine
				? []
				: [
						[
							{
								text: `➕ Kết bạn với ${name}`,
								callback_data: `af:${user.uid}`,
							},
						],
					];

			await ctx.telegram.sendMessage(
				config.telegram.groupId,
				`👤 <b>${name}</b>\n📱 ${phone}${statusLine ? `\n${statusLine}` : ""}`,
				{
					...replyOpts,
					parse_mode: "HTML",
					...(keyboard.length
						? { reply_markup: { inline_keyboard: keyboard } }
						: {}),
				},
			);
		} catch (err) {
			console.error("[/addfriend]", err);
			await ctx.telegram.sendMessage(
				config.telegram.groupId,
				"❌ Lỗi tìm kiếm người dùng.",
				replyOpts,
			);
		}
	});

	// ── /friendrequests ────────────────────────────────────────────────────────
	async function getFriendRequestsMessage(page: number) {
		if (!currentApi) throw new Error("Zalo chưa kết nối");

		let [sentReqs, recvRecommends, groupInvites] = await Promise.all([
			appGetSentFriendRequests(500),
			appGetReceivedFriendRequests(500),
			currentApi.getGroupInviteBoxList({ invPerPage: 100 }) as Promise<any>,
		]);

		if (!sentReqs || Object.keys(sentReqs).length === 0) {
			sentReqs = (await currentApi.getSentFriendRequest()) as any;
		}
		if (!recvRecommends || recvRecommends.length === 0) {
			const webRec = (await currentApi.getFriendRecommendations()) as any;
			recvRecommends = webRec?.recommItems || [];
		}

		const receivedReqs = (recvRecommends ?? [])
			.filter(
				(item: any) => item.dataInfo?.recommType === 2 || item.recommType === 2,
			)
			.map((item: any) => item.dataInfo || item);
		const sentList = Object.values(sentReqs ?? {});
		const invites = groupInvites?.invitations ?? [];

		const allItems: Array<{ type: "recv" | "sent" | "group"; data: any }> = [
			...receivedReqs.map((d: any) => ({ type: "recv" as const, data: d })),
			...sentList.map((d: any) => ({ type: "sent" as const, data: d })),
			...invites.map((d: any) => ({ type: "group" as const, data: d })),
		];

		if (allItems.length === 0) {
			return {
				text: "✅ Không có lời mời nào đang chờ.",
				reply_markup: undefined,
			};
		}

		const PAGE_SIZE = 10;
		const totalPages = Math.ceil(allItems.length / PAGE_SIZE);
		const safePage = Math.max(0, Math.min(page, totalPages - 1));
		const pagedItems = allItems.slice(
			safePage * PAGE_SIZE,
			(safePage + 1) * PAGE_SIZE,
		);

		const parts: string[] = [
			`📋 <b>Danh sách lời mời (Trang ${safePage + 1}/${totalPages})</b>
`,
		];
		const inlineKeyboards: any[] = [];

		const pagedRecv = pagedItems.filter((i) => i.type === "recv");
		if (pagedRecv.length > 0) {
			parts.push(`📥 <b>Nhận được:</b>`);
			for (const { data: u } of pagedRecv) {
				const name = escapeHtml(u.displayName || u.zaloName || u.userId);
				const msg = u.recommInfo?.message
					? ` — "${escapeHtml(u.recommInfo.message)}"`
					: "";
				parts.push(`• ${name}${msg}`);
				inlineKeyboards.push([
					{
						text: `✅ Chấp nhận ${u.displayName || u.zaloName}`,
						callback_data: `afr:${u.userId}`,
					},
				]);
			}
		}

		const pagedSent = pagedItems.filter((i) => i.type === "sent");
		if (pagedSent.length > 0) {
			parts.push(`
📤 <b>Đã gửi:</b>`);
			for (const { data: u } of pagedSent) {
				const name = escapeHtml(
					u.displayName || u.zaloName || u.userId || "không rõ",
				);
				const msg = u.fReqInfo?.message
					? ` — "${escapeHtml(u.fReqInfo.message)}"`
					: "";
				parts.push(`• ${name}${msg}`);
				inlineKeyboards.push([
					{
						text: `❌ Thu hồi lời mời ${name}`,
						callback_data: `ufr:${u.userId}`,
					},
				]);
			}
		}

		const pagedGroup = pagedItems.filter((i) => i.type === "group");
		if (pagedGroup.length > 0) {
			parts.push(`
📬 <b>Nhóm:</b>`);
			for (const { data: inv } of pagedGroup) {
				const g = inv.groupInfo;
				const exp = new Date(Number(inv.expiredTs) * 1000).toLocaleDateString(
					"vi-VN",
				);
				parts.push(`• 👥 <b>${escapeHtml(g.name)}</b> (${g.totalMember} TV)
  Mời bởi: ${escapeHtml(inv.inviterInfo.dName)} · HH: ${exp}`);
				inlineKeyboards.push([
					{ text: `✅ Tham gia ${g.name}`, callback_data: `jgi:${g.groupId}` },
				]);
			}
		}

		const navButtons: Array<{ text: string; callback_data: string }> = [];
		if (safePage > 0) {
			navButtons.push({
				text: "⬅️ Trang trước",
				callback_data: `frq_pg:${safePage - 1}`,
			});
		}
		if (safePage < totalPages - 1) {
			navButtons.push({
				text: "Trang sau ➡️",
				callback_data: `frq_pg:${safePage + 1}`,
			});
		}
		if (navButtons.length > 0) {
			inlineKeyboards.push(navButtons);
		}

		return {
			text: parts.join("\n"),
			reply_markup:
				inlineKeyboards.length > 0
					? { inline_keyboard: inlineKeyboards }
					: undefined,
		};
	}

	tgBot.command("friendrequests", async (ctx) => {
		if (ctx.chat.id !== config.telegram.groupId) return;
		const threadId =
			"message_thread_id" in ctx.message
				? (ctx.message.message_thread_id as number | undefined)
				: undefined;
		const replyOpts = threadId ? { message_thread_id: threadId } : {};

		if (!currentApi) {
			await ctx.telegram.sendMessage(
				config.telegram.groupId,
				"❌ Zalo chưa kết nối",
				replyOpts,
			);
			return;
		}

		try {
			const { text, reply_markup } = await getFriendRequestsMessage(0);
			await ctx.telegram.sendMessage(config.telegram.groupId, text, {
				...replyOpts,
				parse_mode: "HTML",
				...(reply_markup ? { reply_markup } : {}),
			});
		} catch (err) {
			console.error("[/friendrequests]", err);
			await ctx.telegram.sendMessage(
				config.telegram.groupId,
				"❌ Lỗi lấy danh sách lời mời.",
				replyOpts,
			);
		}
	});

	// ── /joingroup <link> ──────────────────────────────────────────────────────
	tgBot.command("joingroup", async (ctx) => {
		if (ctx.chat.id !== config.telegram.groupId) return;
		const threadId =
			"message_thread_id" in ctx.message
				? (ctx.message.message_thread_id as number | undefined)
				: undefined;
		const replyOpts = threadId ? { message_thread_id: threadId } : {};

		if (!currentApi) {
			await ctx.telegram.sendMessage(
				config.telegram.groupId,
				"❌ Zalo chưa kết nối",
				replyOpts,
			);
			return;
		}

		const text = ctx.message && "text" in ctx.message ? ctx.message.text : "";
		const link = text.split(/\s+/)[1]?.trim();
		if (!link) {
			await ctx.telegram.sendMessage(
				config.telegram.groupId,
				"⚠️ Dùng: <code>/joingroup &lt;link nhóm Zalo&gt;</code>",
				{ ...replyOpts, parse_mode: "HTML" },
			);
			return;
		}

		try {
			// Thử lấy info link trước (API cần object { link })
			let groupName: string | undefined;
			let totalMember: number | undefined;
			try {
				const linkInfo = (await currentApi.getGroupLinkInfo({ link })) as
					| {
							name?: string;
							totalMember?: number;
					  }
					| undefined;
				groupName = linkInfo?.name;
				totalMember = linkInfo?.totalMember;
			} catch {
				/* info fetch failure is non-fatal */
			}

			await currentApi.joinGroupLink(link);

			const memberText = totalMember ? ` (${totalMember} TV)` : "";
			await ctx.telegram.sendMessage(
				config.telegram.groupId,
				groupName
					? `✅ Đã tham gia nhóm <b>${escapeHtml(groupName)}</b>${memberText}!`
					: "✅ Đã gửi yêu cầu tham gia nhóm thành công!",
				{ ...replyOpts, parse_mode: "HTML" },
			);
			groupsCache.set([]);
		} catch (err) {
			const errCode = (err as { code?: number })?.code;
			const errMsg = err instanceof Error ? err.message : String(err);
			console.error("[/joingroup]", err);
			// code 178 = already a member, 240 = requires admin approval
			if (errCode === 178 || errMsg.includes("178")) {
				await ctx.telegram.sendMessage(
					config.telegram.groupId,
					"⚠️ Bạn đã là thành viên nhóm này rồi.",
					replyOpts,
				);
			} else if (
				errCode === 240 ||
				errMsg.toLowerCase().includes("waiting") ||
				errMsg.includes("240")
			) {
				await ctx.telegram.sendMessage(
					config.telegram.groupId,
					"⏳ Nhóm yêu cầu duyệt thành viên. Yêu cầu tham gia đã được gửi — chờ admin duyệt.",
					replyOpts,
				);
			} else {
				await ctx.telegram.sendMessage(
					config.telegram.groupId,
					"❌ Không thể tham gia nhóm. Link có thể đã hết hạn hoặc không hợp lệ.",
					replyOpts,
				);
			}
		}
	});

	// ── /leavegroup ─────────────────────────────────────────────────────────────
	// Phải gửi trong topic của nhóm muốn rời. Hiển thị confirm button.
	tgBot.command("leavegroup", async (ctx) => {
		if (ctx.chat.id !== config.telegram.groupId) return;
		const threadId =
			"message_thread_id" in ctx.message
				? (ctx.message.message_thread_id as number | undefined)
				: undefined;
		const replyOpts = threadId ? { message_thread_id: threadId } : {};

		if (!threadId) {
			await ctx.telegram.sendMessage(
				config.telegram.groupId,
				"⚠️ Hãy gửi lệnh này <b>trong topic của nhóm</b> muốn rời.",
				{ ...replyOpts, parse_mode: "HTML" },
			);
			return;
		}

		const entry = store.getEntryByTopic(threadId);
		if (!entry || entry.type !== 1) {
			await ctx.telegram.sendMessage(
				config.telegram.groupId,
				"❌ Topic này không phải nhóm Zalo.",
				replyOpts,
			);
			return;
		}

		if (!currentApi) {
			await ctx.telegram.sendMessage(
				config.telegram.groupId,
				"❌ Zalo chưa kết nối",
				replyOpts,
			);
			return;
		}

		await ctx.telegram.sendMessage(
			config.telegram.groupId,
			`⚠️ Bạn chắc muốn rời nhóm <b>${entry.name}</b>?\nBot sẽ rời nhóm Zalo và xoá topic này.`,
			{
				...replyOpts,
				parse_mode: "HTML",
				reply_markup: {
					inline_keyboard: [
						[
							{ text: "✅ Rời nhóm", callback_data: `lg:${threadId}` },
							{ text: "❌ Huỷ", callback_data: "lg:cancel" },
						],
					],
				},
			},
		);
	});

	// /status — bridge uptime, topic count, Zalo account
	tgBot.command("status", async (ctx) => {
		if (ctx.chat.id !== config.telegram.groupId) return;
		const replyOpts = ctx.message.message_thread_id
			? { message_thread_id: ctx.message.message_thread_id }
			: {};
		const uptimeSec = Math.floor((Date.now() - _bridgeStartTime) / 1000);
		const h = Math.floor(uptimeSec / 3600);
		const m = Math.floor((uptimeSec % 3600) / 60);
		const s = uptimeSec % 60;
		const uptimeStr = `${h}g ${m}p ${s}s`;
		const all = store.all();
		const groupCount = all.filter((e) => e.type === 1).length;
		const dmCount = all.length - groupCount;
		let accountLine = "\n👤 Zalo: <b>chưa kết nối</b>";
		if (currentApi) {
			try {
				const info = (await currentApi.fetchAccountInfo()) as {
					profile?: { displayName?: string; zaloName?: string };
				};
				const name =
					info?.profile?.displayName ?? info?.profile?.zaloName ?? "?";
				accountLine = `\n👤 Zalo: <b>${escapeHtml(name)}</b> 🟢`;
			} catch {
				accountLine = "\n👤 Zalo: đã kết nối 🟢";
			}
		}

		let localApiSection = "";
		if (config.telegram.localServer) {
			const apiDetail = await getLocalApiStatus(
				config.telegram.localServer,
			).catch(() => "❓ Không kiểm tra được");
			localApiSection = `\n\n🤖 <b>Local Bot API</b> (<code>${config.telegram.localServer}</code>)\n${apiDetail}`;
		} else {
			localApiSection =
				"\n\n🌐 <b>Bot API</b>: official <code>api.telegram.org</code> (50 MB limit)";
		}

		await ctx.telegram.sendMessage(
			config.telegram.groupId,
			`📊 <b>Trạng thái Bridge</b>${accountLine}\n` +
				`⏱ Uptime: <code>${uptimeStr}</code>\n` +
				`📌 Topics: <b>${all.length}</b> (${groupCount} nhóm, ${dmCount} DM)` +
				localApiSection,
			{ parse_mode: "HTML" },
		);
	});

	// ── Admin panel ──────────────────────────────────────────────────────────

	// ── /update — manual update check ────────────────────────────────────────
	tgBot.command("update", async (ctx) => {
		if (ctx.chat.id !== config.telegram.groupId) return;
		const { triggerUpdateCheck } = await import("../updater.js");
		const found = await triggerUpdateCheck(ctx.telegram);
		if (!found) {
			await ctx.reply("✅ Bridge đã ở phiên bản mới nhất.", {
				parse_mode: "HTML",
			});
		}
	});

	/** Reusable back-to-menu markup */
	const adminBackMarkup = () => ({
		inline_keyboard: [[{ text: "◀️ Quay lại", callback_data: "admin:menu" }]],
	});

	tgBot.command("admin", async (ctx) => {
		if (ctx.chat.id !== config.telegram.groupId) return;

		// /admin lookup — reply to a message to see its mapping
		const text = "text" in ctx.message ? (ctx.message.text ?? "") : "";
		const parts = text.split(/\s+/);
		if (parts.length >= 2 && parts[1] === "lookup") {
			const reply =
				"reply_to_message" in ctx.message
					? (ctx.message as { reply_to_message?: { message_id: number } })
							.reply_to_message
					: undefined;
			if (!reply) {
				await ctx.reply(
					"ℹ️ Reply vào tin nhắn muốn tra mapping rồi gõ /admin lookup",
				);
				return;
			}
			const sent = sentMsgStore.get(reply.message_id);
			const quote = msgStore.getQuote(reply.message_id);
			const lines: string[] = [
				`🔍 <b>Mapping tgMsgId=${reply.message_id}</b>`,
				`━━━━━━━━━━━━━━━━`,
			];
			if (sent) {
				lines.push(`📤 <b>sentMsgStore</b>`);
				lines.push(`   MsgIds: <code>[${sent.msgIds.join(", ")}]</code>`);
				lines.push(`   ZaloId: <code>${sent.zaloId}</code>`);
				lines.push(
					`   Type:   <code>${sent.threadType === 1 ? "Group" : "User"}</code>`,
				);
			} else {
				lines.push(`📤 sentMsgStore: <i>không tìm thấy</i>`);
			}
			if (quote) {
				lines.push(`💬 <b>msgStore quote</b>`);
				lines.push(`   MsgId:    <code>${quote.msgId}</code>`);
				lines.push(`   CliMsgId: <code>${quote.cliMsgId}</code>`);
				lines.push(`   UidFrom:  <code>${quote.uidFrom}</code>`);
			} else {
				lines.push(`💬 msgStore quote: <i>không tìm thấy</i>`);
			}
			await ctx.reply(lines.join("\n"), {
				parse_mode: "HTML",
				reply_markup: adminBackMarkup(),
			});
			return;
		}

		const markup = {
			inline_keyboard: [
				[{ text: "📊 Trạng thái", callback_data: "admin:status" }],
				[{ text: "🗄 Dung lượng cache", callback_data: "admin:cache" }],
				[{ text: "🔍 Tra mapping", callback_data: "admin:lookup" }],
				[{ text: "↩️ Đóng", callback_data: "admin:close" }],
			],
		};
		await ctx.reply("🛠 <b>ADMIN PANEL</b>\nChọn một mục bên dưới:", {
			parse_mode: "HTML",
			reply_markup: markup,
		});
	});

	tgBot.on("callback_query", async (ctx) => {
		const data =
			"data" in ctx.callbackQuery ? ctx.callbackQuery.data : undefined;

		if (data?.startsWith("lock_poll:")) {
			const pollId = Number(data.slice("lock_poll:".length));
			const entry = pollStore.getByPollId(pollId);
			if (!entry || !currentApi) {
				await ctx.answerCbQuery("❌ Không tìm thấy bình chọn.");
				return;
			}
			try {
				await doLockPoll(entry, currentApi);
				await ctx.answerCbQuery("✅ Đã khoá bình chọn");
			} catch (err) {
				console.error("[TG→Zalo] lock_poll callback error:", err);
				try {
					await ctx.answerCbQuery("❌ Lỗi khoá bình chọn");
				} catch {
					/* ignore */
				}
			}
			return;
		}

		if (data === "ur:refresh") {
			if (!currentApi) {
				await ctx.answerCbQuery("❌ Zalo chưa kết nối");
				return;
			}
			try {
				const dashboard = await buildUnreadDashboard(currentApi);
				await ctx.answerCbQuery("🔄 Đã làm mới");
				await ctx.editMessageText(dashboard.text, {
					parse_mode: "HTML",
					reply_markup: dashboard.replyMarkup,
				});
			} catch (err) {
				console.error("[cb/ur]", err);
				await ctx.answerCbQuery("❌ Không thể làm mới");
			}
			return;
		}

		// ── lg: leave group confirm ──────────────────────────────────────────────
		if (data?.startsWith("lg:")) {
			if (data === "lg:cancel") {
				await ctx.answerCbQuery("❌ Đã huỷ");
				await ctx.editMessageReplyMarkup(undefined);
				return;
			}
			const topicId = Number(data.slice(3));
			const entry = store.getEntryByTopic(topicId);
			if (!entry || !currentApi) {
				await ctx.answerCbQuery("❌ Không tìm thấy topic");
				return;
			}
			try {
				await currentApi.leaveGroup(entry.zaloId);
				store.remove(topicId);
				groupsCache.set([]);
				await ctx.answerCbQuery("✅ Đã rời nhóm");
				await ctx.editMessageReplyMarkup(undefined);
				// Đóng topic (close = archive, không xoá hẳn để còn lịch sử)
				await ctx.telegram
					.closeForumTopic(config.telegram.groupId, topicId)
					.catch(() => undefined);
				await ctx.telegram
					.sendMessage(
						config.telegram.groupId,
						`🚪 Đã rời nhóm <b>${entry.name}</b> và đóng topic.`,
						{ message_thread_id: topicId, parse_mode: "HTML" },
					)
					.catch(() => undefined);
			} catch (err) {
				console.error("[cb/lg]", err);
				await ctx.answerCbQuery("❌ Rời nhóm thất bại");
			}
			return;
		}

		// ── fr: accept/reject incoming friend request from Zalo ─────────────────
		if (data?.startsWith("fr:")) {
			const parts = data.split(":");
			const action = parts[1]; // 'accept' or 'reject'
			const fromUid = parts[2];
			if (!fromUid || !currentApi) {
				await ctx.answerCbQuery("❌ Zalo chưa kết nối");
				return;
			}
			try {
				if (action === "accept") {
					await currentApi.acceptFriendRequest(fromUid);
					await ctx.answerCbQuery("✅ Đã chấp nhận kết bạn!");
					await ctx.editMessageReplyMarkup(undefined);
					await ctx
						.editMessageText(
							(ctx.callbackQuery.message && "text" in ctx.callbackQuery.message
								? (ctx.callbackQuery.message.text ?? "")
								: "") + "\n\n✅ Đã chấp nhận",
							{ parse_mode: "HTML" },
						)
						.catch(() => undefined);
				} else {
					await currentApi.rejectFriendRequest(fromUid);
					await ctx.answerCbQuery("✅ Đã từ chối");
					await ctx.editMessageReplyMarkup(undefined);
					await ctx
						.editMessageText(
							(ctx.callbackQuery.message && "text" in ctx.callbackQuery.message
								? (ctx.callbackQuery.message.text ?? "")
								: "") + "\n\n❌ Đã từ chối",
							{ parse_mode: "HTML" },
						)
						.catch(() => undefined);
				}
			} catch (err) {
				console.error("[cb/fr]", err);
				await ctx.answerCbQuery("❌ Thao tác thất bại");
			}
			return;
		}

		// ── af: send friend request ──────────────────────────────────────────────
		if (data?.startsWith("af:")) {
			const userId = data.slice(3);
			if (!currentApi) {
				await ctx.answerCbQuery("❌ Zalo chưa kết nối");
				return;
			}
			try {
				await currentApi.sendFriendRequest(
					"Xin chào! Mình muốn kết bạn với bạn 😊",
					userId,
				);
				await ctx.answerCbQuery("✅ Đã gửi lời mời kết bạn!");
				await ctx.editMessageReplyMarkup(undefined);
			} catch (err) {
				console.error("[cb/af]", err);
				await ctx.answerCbQuery("❌ Gửi lời mời thất bại");
			}
			return;
		}

		// ── frq_pg: friend requests pagination ────────────────────────────────────
		if (data?.startsWith("frq_pg:")) {
			const page = Number(data.slice(7));
			try {
				const { text, reply_markup } = await getFriendRequestsMessage(page);
				await ctx.editMessageText(text, {
					parse_mode: "HTML",
					reply_markup,
				});
				await ctx.answerCbQuery();
			} catch (err) {
				console.error("[cb/frq_pg]", err);
				await ctx.answerCbQuery("❌ Lỗi tải trang");
			}
			return;
		}

		// ── afr: accept friend request ────────────────────────────────────────────
		if (data?.startsWith("afr:")) {
			const userId = data.slice(4);
			if (!currentApi) {
				await ctx.answerCbQuery("❌ Zalo chưa kết nối");
				return;
			}
			try {
				await currentApi.acceptFriendRequest(userId);
				await ctx.answerCbQuery("✅ Đã chấp nhận lời mời kết bạn!");
				await ctx.editMessageReplyMarkup(undefined);
			} catch (err) {
				console.error("[cb/afr]", err);
				await ctx.answerCbQuery("❌ Không thể chấp nhận lời mời");
			}
			return;
		}

		// ── ufr: undo friend request ──────────────────────────────────────────────
		if (data?.startsWith("ufr:")) {
			const userId = data.slice(4);
			if (!currentApi) {
				await ctx.answerCbQuery("❌ Zalo chưa kết nối");
				return;
			}
			try {
				await currentApi.undoFriendRequest(userId);
				await ctx.answerCbQuery("✅ Đã thu hồi lời mời kết bạn!");
			} catch (err) {
				console.error("[cb/ufr]", err);
				await ctx.answerCbQuery("❌ Không thể thu hồi lời mời");
			}
			return;
		}

		// ── gm: approve / reject group join request ──────────────────────────────
		if (data?.startsWith("gm:")) {
			const parts = data.split(":"); // gm:<action>:<groupId>:<uid>
			const action = parts[1]; // 'approve' or 'reject'
			const groupId = parts[2];
			const uid = parts[3];
			if (!uid || !groupId || !currentApi) {
				await ctx.answerCbQuery("❌ Zalo chưa kết nối");
				return;
			}
			try {
				await currentApi.reviewPendingMemberRequest(
					{ members: [uid], isApprove: action === "approve" },
					groupId,
				);
				const label = action === "approve" ? "✅ Đã duyệt" : "❌ Đã từ chối";
				await ctx.answerCbQuery(label);
				await ctx.editMessageReplyMarkup(undefined);
				const prevText =
					ctx.callbackQuery.message && "text" in ctx.callbackQuery.message
						? (ctx.callbackQuery.message.text ?? "")
						: "";
				await ctx
					.editMessageText(prevText + `\n\n${label}`, { parse_mode: "HTML" })
					.catch(() => undefined);
			} catch (err) {
				console.error("[cb/gm]", err);
				await ctx.answerCbQuery("❌ Thao tác thất bại");
			}
			return;
		}

		// ── jgi: join group from invite box ─────────────────────────────────────
		if (data?.startsWith("jgi:")) {
			const groupId = data.slice(4);
			if (!currentApi) {
				await ctx.answerCbQuery("❌ Zalo chưa kết nối");
				return;
			}
			try {
				await currentApi.joinGroupInviteBox(groupId);
				await ctx.answerCbQuery("✅ Đã tham gia nhóm!");
				await ctx.editMessageReplyMarkup(undefined);
				groupsCache.set([]);
			} catch (err) {
				const errCode = (err as { code?: number })?.code;
				console.error("[cb/jgi]", err);
				if (errCode === 240) {
					await ctx.answerCbQuery("⏳ Yêu cầu đã gửi — chờ admin duyệt");
				} else {
					await ctx.answerCbQuery("❌ Không thể tham gia nhóm");
				}
			}
			return;
		}

		// ── admin: admin panel callbacks ───────────────────────────────────────
		if (data?.startsWith("admin:")) {
			const action = data.slice(6);
			if (action === "close") {
				await ctx.deleteMessage().catch(() => undefined);
				return;
			}
			if (action === "menu") {
				const markup = {
					inline_keyboard: [
						[{ text: "📊 Trạng thái", callback_data: "admin:status" }],
						[{ text: "🗄 Dung lượng cache", callback_data: "admin:cache" }],
						[{ text: "🔍 Tra mapping", callback_data: "admin:lookup" }],
						[{ text: "↩️ Đóng", callback_data: "admin:close" }],
					],
				};
				await ctx.editMessageText(
					"🛠 <b>ADMIN PANEL</b>\nChọn một mục bên dưới:",
					{ parse_mode: "HTML", reply_markup: markup },
				);
				return;
			}
			if (action === "status") {
				const uptimeSec = Math.floor((Date.now() - _bridgeStartTime) / 1000);
				const h = Math.floor(uptimeSec / 3600);
				const m = Math.floor((uptimeSec % 3600) / 60);
				const s = uptimeSec % 60;
				const all = store.all();
				const topicStats = store.stats();
				const uptimeBar =
					"█".repeat(Math.min(h, 24)) + "░".repeat(Math.max(0, 24 - h));
				let zaloStatus = "🔴 Chưa kết nối";
				if (currentApi) {
					try {
						const info = (await currentApi.fetchAccountInfo()) as {
							profile?: { displayName?: string };
						};
						zaloStatus = `🟢 ${escapeHtml(info?.profile?.displayName ?? "?")}`;
					} catch {
						zaloStatus = "🟢 Đã kết nối";
					}
				}
				const text =
					`📊 <b>TRẠNG THÁI</b>\n` +
					`━━━━━━━━━━━━━━━━\n` +
					`⏱ <b>Uptime</b>\n` +
					`   ${uptimeBar} <code>${h}g ${m}p ${s}s</code>\n` +
					`👤 <b>Zalo</b>\n` +
					`   ${zaloStatus}\n` +
					`📌 <b>Topics</b>\n` +
					`   Tổng: <b>${all.length}</b> | Nhóm: <code>${all.filter((e) => e.type === 1).length}</code> | DM: <code>${all.filter((e) => e.type === 0).length}</code>\n` +
					`💾 <b>Topic file</b>\n` +
					`   ${(topicStats.sizeBytes / 1024).toFixed(1)} KB`;
				await ctx.editMessageText(text, {
					parse_mode: "HTML",
					reply_markup: adminBackMarkup(),
				});
				return;
			}
			if (action === "cache") {
				const m = msgStore.stats();
				const uc = userCache.stats();
				const fc = friendsCache.stats();
				const gc = groupsCache.stats();
				const sm = sentMsgStore.stats();
				const rs = reactionSummaryStore.stats();
				const mPct = Math.round((m.cacheSize / 10000) * 100);
				const smPct = Math.round((sm.entries / 5000) * 100);
				const ucPct = Math.round((uc.users / 5000) * 100);
				const mBar =
					"█".repeat(Math.min(Math.round(mPct / 5), 20)) +
					"░".repeat(Math.max(0, 20 - Math.round(mPct / 5)));
				const text =
					`🗄 <b>DUNG LƯỢNG CACHE</b>\n` +
					`━━━━━━━━━━━━━━━━\n` +
					`📨 <b>msgStore</b>\n` +
					`   ${mBar} <code>${m.cacheSize}/10000</code> (${mPct}%)\n` +
					`   Keys: <code>${m.cacheSize}</code> | Order: <code>${m.keyOrderLen}</code> | Quotes: <code>${m.quoteCount}</code>\n` +
					`📤 <b>sentMsgStore</b>\n` +
					`   <code>${sm.entries}/5000</code> (${smPct}%)\n` +
					`👥 <b>userCache</b>\n` +
					`   <code>${uc.users}/5000</code> (${ucPct}%) | Groups: <code>${uc.groups}</code>\n` +
					`👫 <b>friendsCache</b>: <code>${fc.count}</code>\n` +
					`🏘 <b>groupsCache</b>: <code>${gc.count}</code>\n` +
					`❤️ <b>reactionSummaries</b>: <code>${rs.entries}</code>`;
				await ctx.editMessageText(text, {
					parse_mode: "HTML",
					reply_markup: adminBackMarkup(),
				});
				return;
			}
			if (action === "lookup") {
				await ctx.editMessageText(
					"🔍 <b>TRA MAPPING</b>\n" +
						"━━━━━━━━━━━━━━━━\n" +
						"Reply vào tin nhắn cần tra rồi gõ:\n" +
						"<code>/admin lookup</code>",
					{ parse_mode: "HTML", reply_markup: adminBackMarkup() },
				);
				return;
			}
			return;
		}

		if (!data?.startsWith("sc:") && !data?.startsWith("sg:")) return;

		const isGroup = data.startsWith("sg:");
		const entityId = data.slice(3);
		if (!entityId) {
			await ctx.answerCbQuery("❌ Dữ liệu không hợp lệ");
			return;
		}
		const threadType: 0 | 1 = isGroup ? 1 : 0;

		// Check if topic already exists and is still alive on Telegram
		const existing = store.getTopicByZalo(entityId, threadType);
		if (existing !== undefined) {
			// Verify the topic still exists by sending a test (or use getForumTopicIconStickers as a proxy)
			// Verify the topic is still alive by actually sending a message to it.
			// sendChatAction doesn't validate thread existence — sendMessage does.
			let topicAlive = false;
			let probeMsg: { message_id: number } | undefined;
			try {
				probeMsg = await ctx.telegram.sendMessage(
					config.telegram.groupId,
					"💬 Topic đang hoạt động. Nhấn để xem.",
					{
						message_thread_id: existing,
						reply_markup: {
							inline_keyboard: [
								[{ text: "Mở topic ↗", url: buildTopicUrl(existing) }],
							],
						},
					},
				);
				topicAlive = true;
			} catch (checkErr) {
				const checkMsg =
					checkErr instanceof Error ? checkErr.message : String(checkErr);
				const lowerCheckMsg = checkMsg.toLowerCase();
				if (
					lowerCheckMsg.includes("topic_closed") ||
					lowerCheckMsg.includes("message thread is closed")
				) {
					try {
						await ctx.telegram.reopenForumTopic(
							config.telegram.groupId,
							existing,
						);
						console.log(
							`[sc/sg] Topic ${existing} was closed for ${entityId} — reopened successfully`,
						);
					} catch (reopenErr) {
						console.error(
							`[sc/sg] Topic ${existing} was closed for ${entityId} — reopen failed, keeping mapping:`,
							reopenErr,
						);
					}
					topicAlive = true;
				} else if (
					lowerCheckMsg.includes("message thread not found") ||
					lowerCheckMsg.includes("thread not found")
				) {
					console.warn(
						`[TopicRecovery] Removing mapping topic=${existing} zalo=${entityId} reason=${checkMsg}`,
					);
					store.remove(existing);
				} else {
					// Unknown error (e.g. rate limit) — assume alive, don't recreate
					topicAlive = true;
				}
			}
			if (topicAlive) {
				await ctx.answerCbQuery("ℹ️ Topic đã tồn tại");
				return;
			}
			// Topic gone — fall through to recreate
		}

		// Resolve display name
		let displayName: string | undefined;
		if (!isGroup) {
			const cachedFriend = friendsCache.getByUserId(entityId);
			const realNameFromCache = cachedFriend?.displayName?.trim();
			if (realNameFromCache) {
				displayName = preferredDmTopicName(entityId, realNameFromCache);
			}
			if (!displayName) {
				try {
					const resp = (await currentApi?.getUserInfo(entityId)) as
						| {
								changed_profiles?: Record<
									string,
									{ displayName?: string; zaloName?: string }
								>;
								unchanged_profiles?: Record<
									string,
									{ displayName?: string; zaloName?: string }
								>;
						  }
						| undefined;
					const uidKey = entityId.includes("_") ? entityId : `${entityId}_0`;
					const profile =
						resp?.changed_profiles?.[uidKey] ??
						resp?.changed_profiles?.[entityId] ??
						resp?.unchanged_profiles?.[uidKey] ??
						resp?.unchanged_profiles?.[entityId];
					const realName =
						profile?.displayName?.trim() || profile?.zaloName?.trim();
					if (realName) displayName = preferredDmTopicName(entityId, realName);
				} catch {
					/* ignore */
				}
			}
			if (!displayName) displayName = `Zalo ${entityId}`;
		} else {
			displayName = groupsCache
				.search("", Number.MAX_SAFE_INTEGER)
				.find((g) => g.groupId === entityId)?.name;
			if (!displayName) {
				try {
					const info = (await currentApi?.getGroupInfo(entityId)) as
						| {
								gridInfoMap?: Record<string, { name: string }>;
						  }
						| undefined;
					displayName = info?.gridInfoMap?.[entityId]?.name;
				} catch {
					/* ignore */
				}
			}
			if (!displayName) displayName = `Nhóm ${entityId}`;
		}

		// Create TG forum topic
		try {
			const icon = isGroup ? 0x6fb9f0 : 0xff93b2;
			const prefix = isGroup ? "👥" : "👤";
			const topic = await ctx.telegram.createForumTopic(
				config.telegram.groupId,
				`${prefix} ${displayName}`.slice(0, 128),
				{ icon_color: icon },
			);
			const topicId = topic.message_thread_id;
			store.set({
				topicId,
				zaloId: entityId,
				type: threadType,
				name: displayName,
			});
			console.log(
				`[search/cb] Created ${isGroup ? "group" : "DM"} topic "${displayName}" (topicId=${topicId})`,
			);

			await ctx.answerCbQuery("✅ Đã tạo topic!");
			await ctx.telegram.sendMessage(
				config.telegram.groupId,
				isGroup
					? `✅ Đã tạo topic cho nhóm <b>${displayName}</b>.\nTin nhắn từ nhóm sẽ xuất hiện tại đây.`
					: `✅ Đã tạo topic cho <b>${displayName}</b>.\nNhắn tin tại đây để chat với họ qua Zalo.`,
				{ message_thread_id: topicId, parse_mode: "HTML" },
			);
		} catch (err) {
			console.error("[search/cb] createForumTopic failed:", err);
			await ctx.answerCbQuery("❌ Tạo topic thất bại");
		}
	});

	// Bot phải là admin và allowed_updates phải có "message_reaction"
	tgBot.on("message_reaction", async (ctx) => {
		try {
			if (!currentApi) return;
			const update = ctx.messageReaction;
			if (!update) return;

			// Determine which reaction was added (new_reaction - old_reaction)
			type EmojiReaction = { type: "emoji"; emoji: string };
			const isEmoji = (r: { type: string }): r is EmojiReaction =>
				r.type === "emoji";
			const oldEmojis = new Set(
				update.old_reaction
					// eslint-disable-next-line @typescript-eslint/no-explicit-any
					.filter((r) => isEmoji(r as any))
					// eslint-disable-next-line @typescript-eslint/no-explicit-any
					.map((r) => (r as any).emoji as string),
			);
			const added = update.new_reaction
				// eslint-disable-next-line @typescript-eslint/no-explicit-any
				.filter(
					(r) =>
						isEmoji(r as any) && !oldEmojis.has((r as any).emoji as string),
				);

			// If nothing was added (only removed), skip
			if (added.length === 0) return;

			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			const tgEmoji = (added[0] as any).emoji as string;

			// Map TG emoji → Zalo Reactions icon
			// Zalo Reactions enum values are the icon strings used in addReaction
			const TG_TO_ZALO: Record<string, string> = {
				"❤": "/-heart",
				"❤️": "/-heart",
				"👍": "/-strong",
				"👎": "/-weak",
				"😄": ":>",
				"😁": ":>",
				"😢": ":-((",
				"😭": ":((",
				"😮": ":o",
				"😱": ":o",
				"😡": ":-h",
				"🤬": ":-h",
				"😘": ":-*",
				"🥰": ";xx",
				"😍": ";xx",
				"🤣": Reactions.TEARS_OF_JOY,
				"😂": Reactions.TEARS_OF_JOY,
				"💩": "/-shit",
				"🌹": "/-rose",
				"💔": "/-break",
				"😕": ";-/",
				"🤔": ";-/",
				"😉": ";-)",
				"👌": "/-ok",
				"✌️": "/-v",
				"✌": "/-v",
				"🙏": "_()_",
				"👊": "/-punch",
				"🤯": ":o",
				"🎉": "/-bd",
				"🏆": "/-ok",
				"💯": "/-ok",
				"😎": "x-)",
				"🤩": "x-)",
				"🔥": "/-heart",
			};

			const zaloIcon = TG_TO_ZALO[tgEmoji];
			if (!zaloIcon) {
				console.log(
					`[TG→Zalo] Reaction: no Zalo map for TG emoji "${tgEmoji}"`,
				);
				return;
			}

			// Look up Zalo quote data for this TG message
			const tgMsgId = update.message_id;
			const quote = msgStore.getQuote(tgMsgId);
			if (!quote) {
				console.log(`[TG→Zalo] Reaction: no Zalo quote for TG msg ${tgMsgId}`);
				return;
			}

			const { ThreadType } = await import("zca-js");
			const zaloThreadType =
				quote.threadType === 1 ? ThreadType.Group : ThreadType.User;

			reactionEchoStore.mark(quote.zaloId, quote.msgId, zaloIcon);
			try {
				await currentApi.addReaction(zaloIcon as Reactions, {
					data: { msgId: quote.msgId, cliMsgId: quote.cliMsgId },
					threadId: quote.zaloId,
					type: zaloThreadType,
				});
			} catch (err) {
				reactionEchoStore.cancel(quote.zaloId, quote.msgId, zaloIcon);
				throw err;
			}
			unreadState.clear(quote.zaloId, quote.threadType);
			console.log(
				`[TG→Zalo] Reaction "${tgEmoji}" → Zalo "${zaloIcon}" on msg ${quote.msgId}`,
			);
		} catch (err) {
			console.error("[TG→Zalo] Reaction error:", err);
		}
	});

	/**
	 * Look up Zalo quote data for a TG reply chain.
	 * Tries msgStore first (for Zalo→TG and TG→Zalo text messages).
	 * Only returns a quote if cliMsgId has been confirmed by the Zalo echo
	 * (non-empty, non-"0") — otherwise Zalo rejects with code 114.
	 */
	function getZaloQuote(
		tgMsgId: number | undefined,
	): ZaloQuoteData | undefined {
		if (tgMsgId === undefined) return undefined;
		const fromMsgStore = msgStore.getQuote(tgMsgId);
		if (fromMsgStore) {
			// cliMsgId is empty/"0" while waiting for the Zalo echo to confirm it
			if (!fromMsgStore.cliMsgId || fromMsgStore.cliMsgId === "0") {
				console.log(
					`[TG→Zalo] getZaloQuote: found in msgStore but cliMsgId not yet confirmed (${fromMsgStore.cliMsgId}) — skipping quote for tgMsgId=${tgMsgId}`,
				);
				return undefined;
			}
			console.log(
				`[TG→Zalo] getZaloQuote: found in msgStore for tgMsgId=${tgMsgId} msgId=${fromMsgStore.msgId} cliMsgId=${fromMsgStore.cliMsgId}`,
			);
			return fromMsgStore;
		}
		console.log(
			`[TG→Zalo] getZaloQuote: no quote found for tgMsgId=${tgMsgId}`,
		);
		return undefined;
	}

	tgBot.on("message", async (ctx) => {
		try {
			const msg = ctx.message;
			if (ctx.from?.is_bot) return;
			// Only handle messages from our bridge group
			if (ctx.chat.id !== config.telegram.groupId) return;

			// Must originate from a topic (all bridged conversations live in topics)
			const topicId =
				"message_thread_id" in msg
					? (msg.message_thread_id as number | undefined)
					: undefined;
			if (!topicId) return;

			// Wait for Zalo during boot/reconnect instead of silently dropping.
			let api = currentApi;
			if (!api) {
				console.warn(
					"[TG→Zalo] currentApi is null – waiting up to 30s for Zalo...",
				);
				api = await waitForZaloApi(() => currentApi, 30_000);
			}
			if (!api) {
				await notifyZaloNotReady(
					topicId,
					"Zalo still not connected after wait – message not forwarded",
				);
				return;
			}

			// Look up the corresponding Zalo conversation
			const entry = store.getEntryByTopic(topicId);
			if (!entry) {
				console.warn(`[TG→Zalo] No Zalo mapping for topicId=${topicId}`);
				return;
			}

			const { zaloId } = entry;
			// Ensure numeric value is correctly mapped to ThreadType enum at runtime
			const threadType: ThreadType =
				entry.type === 1 ? ThreadType.Group : ThreadType.User;

			// Helper: send TG error notification back to the same topic
			const notifyError = async (action: string, err: unknown) => {
				const errMsg = err instanceof Error ? err.message : String(err);
				const code = (err as { code?: number })?.code;
				console.error(
					`[TG→Zalo] ${action} failed (zaloId=${zaloId}, type=${threadType}):`,
					err,
				);

				// Provide a friendlier explanation for common Zalo error codes
				let hint = "";
				if (code === 114) {
					hint =
						threadType === ThreadType.User
							? "\n💡 <i>Zalo từ chối: chưa kết bạn hoặc người dùng đã bật giới hạn tin nhắn từ người lạ.</i>"
							: "\n💡 <i>Zalo từ chối tham số (code 114).</i>";
				} else if (code === -216) {
					hint =
						"\n💡 <i>Phiên đăng nhập Zalo hết hạn. Dùng /login để đăng nhập lại.</i>";
				}

				await tgBot.telegram
					.sendMessage(
						config.telegram.groupId,
						`⚠️ Gửi thất bại: <b>${action}</b>\n<code>${errMsg}${code != null ? ` (code ${code})` : ""}</code>${hint}`,
						{ message_thread_id: topicId, parse_mode: "HTML" },
					)
					.catch(() => undefined);
			};

			if ("text" in msg && msg.text) {
				const replyToMsgId = msg.reply_to_message?.message_id;
				const pendingNamePrompt =
					pendingNamePromptStore.getPendingNamePrompt(topicId);
				if (
					pendingNamePrompt &&
					replyToMsgId === pendingNamePrompt.promptMsgId
				) {
					const requestedName = normalizeManualDisplayName(msg.text);
					if (!requestedName) {
						await ctx.reply("⚠️ Vui lòng reply bằng tên không được để trống.");
						return;
					}

					const applied = await applyManualDmDisplayName(
						topicId,
						pendingNamePrompt.zaloId,
						requestedName,
					);
					pendingNamePromptStore.clearPendingNamePrompt(topicId);
					await ctx.telegram.sendMessage(
						config.telegram.groupId,
						applied
							? `✅ Đã lưu tên <b>${escapeHtml(requestedName)}</b> cho <code>${escapeHtml(pendingNamePrompt.zaloId)}</code>.`
							: `⚠️ Không đổi được tên topic trên Telegram.`,
						{ message_thread_id: topicId, parse_mode: "HTML" },
					);
					return;
				}

				// Skip bot commands that were already handled above
				if (msg.text.startsWith("/")) return;
				console.log(
					`[TG→Zalo] sendMessage → zaloId=${zaloId} type=${threadType} text="${msg.text.slice(0, 80)}"`,
				);
				// Look up Zalo quote data if this TG message is a reply.
				// Tries msgStore (Zalo→TG) first, then sentMsgStore (TG→Zalo).
				const zaloQuote = getZaloQuote(replyToMsgId);

				const _rawTextMentions = resolveTgMentions(
					msg.text,
					("entities" in msg ? msg.entities : undefined) as
						| ReadonlyArray<TgEntity>
						| undefined,
					threadType === ThreadType.Group,
					threadType === ThreadType.Group ? zaloId : undefined,
				);

				// Auto-prepend @Name when replying to someone else's message in a group
				const _textAutoMention = buildReplyAutoMention(
					replyToMsgId,
					threadType,
				);
				const finalText = _textAutoMention
					? _textAutoMention.prefix + msg.text
					: msg.text;
				const zaloMentions = _textAutoMention
					? [
							_textAutoMention.mention,
							..._rawTextMentions.map((m) => ({
								...m,
								pos: m.pos + _textAutoMention.prefix.length,
							})),
						]
					: _rawTextMentions;

				sentMsgStore.markSending(zaloId);
				try {
					const chunks = splitLongText(finalText);
					let firstResult:
						| Awaited<ReturnType<typeof api.sendMessage>>
						| undefined;
					for (let ci = 0; ci < chunks.length; ci++) {
						const chunkText = chunks[ci]!;
						// Adjust mentions for this chunk's offset
						let chunkOffset = 0;
						for (let i = 0; i < ci; i++) chunkOffset += chunks[i]!.length;
						const chunkMentions = zaloMentions
							.filter(
								(m) =>
									m.pos >= chunkOffset &&
									m.pos < chunkOffset + chunkText.length,
							)
							.map((m) => ({ ...m, pos: m.pos - chunkOffset }));
						const useQuote = ci === 0 ? zaloQuote : undefined;
						const sendResult = await api.sendMessage(
							{
								msg: chunkText,
								...(useQuote ? { quote: useQuote } : {}),
								...(chunkMentions.length ? { mentions: chunkMentions } : {}),
							},
							zaloId,
							threadType,
						);
						if (ci === 0) firstResult = sendResult;
						// Space out chunks to avoid Zalo rate limiting
						if (ci < chunks.length - 1)
							await new Promise((r) => setTimeout(r, 500));
					}
					const zaloMsgId = firstResult?.message?.msgId;
					if (zaloMsgId !== undefined) {
						sentMsgStore.save(msg.message_id, {
							msgIds: [zaloMsgId],
							zaloId,
							threadType,
						});
						const ownUid = String(api.getOwnId?.() ?? "");
						console.log(
							`[TG→Zalo] msgStore.save for tgMsgId=${msg.message_id} msgId=${zaloMsgId} ownUid=${ownUid}`,
						);
						msgStore.save(msg.message_id, [String(zaloMsgId)], {
							msgId: String(zaloMsgId),
							cliMsgId: "",
							uidFrom: ownUid,
							ts: String(Math.floor(Date.now() / 1000)),
							msgType: "webchat",
							content: (msg as any).text ?? "",
							ttl: 0,
							zaloId,
							threadType: entry.type,
						});
					}
				} catch (err) {
					await notifyError("sendMessage", err);
				} finally {
					sentMsgStore.unmarkSending(zaloId);
				}
				return;
			}

			// helper: download TG file → send via uploadAttachment → cleanup
			// Local server with --local flag supports up to 2 GB; official API caps at 20 MB
			const TG_FILE_LIMIT = config.telegram.localServer
				? 2 * 1024 * 1024 * 1024 // 2 GB
				: 20 * 1024 * 1024; // 20 MB
			const TG_FILE_LIMIT_LABEL = config.telegram.localServer
				? "2 GB"
				: "20 MB";
			const notifyTooBig = async (filename: string, sizeBytes?: number) => {
				const sizeMb = sizeBytes
					? ` (${(sizeBytes / 1024 / 1024).toFixed(1)} MB)`
					: "";
				await notifyError(
					`sendAttachment(${filename})`,
					new Error(
						`File${sizeMb} vượt giới hạn ${TG_FILE_LIMIT_LABEL} của Telegram Bot API — không thể tải xuống`,
					),
				);
			};

			async function withTimeout<T>(
				promise: Promise<T>,
				ms: number,
				label: string,
			): Promise<T> {
				let timer: ReturnType<typeof setTimeout> | undefined;
				const timeout = new Promise<never>((_, reject) => {
					timer = setTimeout(
						() => reject(new Error(`${label} timed out after ${ms}ms`)),
						ms,
					);
				});
				try {
					return await Promise.race([promise, timeout]);
				} finally {
					if (timer) clearTimeout(timer);
				}
			}

			const sendAttachment = async (
				fileId: string,
				filename: string,
				fileSize?: number,
				caption?: string,
				captionMentions?: Array<{ pos: number; uid: string; len: number }>,
				options?: { convertToGif?: boolean },
			) => {
				if (fileSize !== undefined && fileSize > TG_FILE_LIMIT) {
					await notifyTooBig(filename, fileSize);
					return;
				}
				// Pass Zalo quote if the TG message is a reply to a forwarded Zalo message
				const replyToMsgId =
					"reply_to_message" in msg
						? (msg as { reply_to_message?: { message_id: number } })
								.reply_to_message?.message_id
						: undefined;
				const zaloQuote = getZaloQuote(replyToMsgId);
				let fileLink: URL;
				try {
					fileLink = await ctx.telegram.getFileLink(fileId);
				} catch (err: unknown) {
					const msg2 = err instanceof Error ? err.message : String(err);
					if (msg2.includes("file is too big")) {
						await notifyTooBig(filename, fileSize);
						return;
					}
					// Local server cannot resolve file_ids created by the official API (e.g. old messages).
					// Fallback: query official Telegram API directly to get a download URL.
					if (
						config.telegram.localServer &&
						(msg2.includes("wrong file_id") ||
							msg2.includes("temporarily unavailable"))
					) {
						console.warn(
							`[TG→Zalo] Local server can't resolve file_id, falling back to official API: ${filename}`,
						);
						try {
							const token = config.telegram.token;
							const res = await (await import("axios")).default.get(
								`https://api.telegram.org/bot${token}/getFile`,
								{ params: { file_id: fileId }, timeout: 10_000 },
							);
							const filePath: string | undefined = res.data?.result?.file_path;
							if (!filePath) throw new Error("No file_path from official API");
							fileLink = new URL(
								`https://api.telegram.org/file/bot${token}/${filePath}`,
							);
						} catch (fallbackErr) {
							console.error(
								"[TG→Zalo] Official API fallback failed:",
								fallbackErr,
							);
							await ctx
								.reply(
									`⚠️ Không thể tải file "${filename}". Hãy gửi lại file.`,
									{ message_thread_id: topicId },
								)
								.catch(() => {});
							return;
						}
					} else {
						throw err;
					}
				}
				const originalLocalPath = await downloadToTemp(fileLink.toString(), filename);
				let localPath = originalLocalPath;
				let gifPath: string | undefined;

				if (options?.convertToGif) {
					try {
						const converted = await convertMp4ToGif(originalLocalPath);
						const { size } = await stat(converted);
						if (size > 0 && size <= 10 * 1024 * 1024) {
							gifPath = converted;
							localPath = converted;
							filename = filename.endsWith(".gif")
								? filename
								: (filename.replace(/\.[^/.]+$/, "") || "animation") + ".gif";
						} else {
							await cleanTemp(converted);
							console.warn(
								"[TG→Zalo] animation convert to gif failed or too big, fallback to video",
							);
						}
					} catch (convErr) {
						console.warn(
							"[TG→Zalo] animation convert to gif failed or too big, fallback to video",
							convErr,
						);
					}
				}

				sentMsgStore.markSending(zaloId);
				try {
					console.log(
						`[TG→Zalo] Sending ${filename} → zaloId=${zaloId} type=${threadType}`,
					);

					// zca-js splits internally when msg is non-empty + quote is set:
					//   1) sends caption+quote as text (reply indicator in Zalo)
					//   2) sends attachment without quote
					// When no caption, skip the quote — adding a placeholder text just to
					// carry the quote would create visible noise in the conversation.
					const effectiveCaption = caption ?? "";

					let attachmentSource: AttachmentSource[] = [localPath];
					if (
						!["jpg", "jpeg", "png", "webp", "gif", "mp4"].includes(
							path.extname(filename).slice(1).toLowerCase(),
						)
					) {
						const fileBuffer = await readFile(localPath);
						attachmentSource = [
							{
								data: fileBuffer,
								filename: filename as `${string}.${string}`,
								metadata: { totalSize: fileBuffer.length },
							},
						];
					}

					const sendResult = (await withTimeout(
						api
							.sendMessage(
								{
									msg: effectiveCaption,
									attachments: attachmentSource,
									...(effectiveCaption.length && zaloQuote
										? { quote: zaloQuote }
										: {}),
									...(captionMentions?.length
										? { mentions: captionMentions }
										: {}),
								},
								zaloId,
								threadType,
							)
							.catch(async (err: unknown) => {
								// Code 114 with quote: quote data incompatible with this message type.
								// Retry without quote so the attachment still goes through.
								if ((err as { code?: number })?.code === 114) {
									console.warn(
										"[TG→Zalo] code 114 on attachment+quote, retrying without quote",
									);
									return api.sendMessage(
										{
											msg: effectiveCaption,
											attachments: attachmentSource,
											...(captionMentions?.length
												? { mentions: captionMentions }
												: {}),
										},
										zaloId,
										threadType,
									);
								}
								throw err;
							}),
						120_000,
						"Zalo attachment upload",
					)) as {
						message?: { msgId?: number } | null;
						attachment?: Array<{ msgId?: number }>;
					};

					const zaloMsgId =
						sendResult?.message?.msgId ?? sendResult?.attachment?.[0]?.msgId;
					if (zaloMsgId !== undefined) {
						sentMsgStore.save(msg.message_id, {
							msgIds: [zaloMsgId],
							zaloId,
							threadType,
						});
						const ownUid = String(api.getOwnId?.() ?? "");
						msgStore.save(msg.message_id, [String(zaloMsgId)], {
							msgId: String(zaloMsgId),
							cliMsgId: "",
							uidFrom: ownUid,
							ts: String(Math.floor(Date.now() / 1000)),
							msgType: "webchat",
							content: caption ?? "",
							ttl: 0,
							zaloId,
							threadType: entry.type,
						});
					}
					console.log(`[TG→Zalo] Send OK: ${filename}`);
				} catch (err) {
					await notifyError(`sendAttachment(${filename})`, err);
				} finally {
					sentMsgStore.unmarkSending(zaloId);
					await cleanTemp(originalLocalPath);
					if (gifPath) {
						await cleanTemp(gifPath);
					}
				}
			};

			// Compute auto-mention once for this entire message (reply → prepend @Name)
			const _captionReplyMsgId =
				"reply_to_message" in msg
					? (msg as { reply_to_message?: { message_id: number } })
							.reply_to_message?.message_id
					: undefined;
			const _autoMentionForMedia = buildReplyAutoMention(
				_captionReplyMsgId,
				threadType,
			);

			// Helper: extract caption + resolved mentions from any media message
			const getCaptionMentions = () => {
				const cap =
					"caption" in msg ? (msg as { caption?: string }).caption : undefined;
				const capEntities =
					"caption_entities" in msg
						? (msg as { caption_entities?: ReadonlyArray<TgEntity> })
								.caption_entities
						: undefined;
				const rawMentions = cap
					? resolveTgMentions(
							cap,
							capEntities,
							threadType === ThreadType.Group,
							threadType === ThreadType.Group ? zaloId : undefined,
						)
					: [];
				if (_autoMentionForMedia) {
					const prefixLen = _autoMentionForMedia.prefix.length;
					const capMentions = [
						_autoMentionForMedia.mention,
						...rawMentions.map((m) => ({ ...m, pos: m.pos + prefixLen })),
					];
					return {
						cap: cap
							? _autoMentionForMedia.prefix + cap
							: _autoMentionForMedia.prefix.trimEnd(),
						capMentions,
					};
				}
				return {
					cap,
					capMentions: rawMentions.length ? rawMentions : undefined,
				};
			};

			// Helper: flush a media group — download all files and send as single Zalo message
			const flushMediaGroup = async (
				items: import("../store.js").MediaGroupItem[],
				meta: {
					topicId: number;
					zaloId: string;
					threadType: 0 | 1;
					replyToMsgId?: number;
				},
			) => {
				const replyMsgId = meta.replyToMsgId;
				const zaloQuote = getZaloQuote(replyMsgId);
				const caption = items[0]?.caption ?? "";
				const capMentions = items[0]?.captionMentions;
				const localPaths: string[] = [];
				const downloadedTgIds: number[] = [];
				try {
					for (const item of items) {
						if ((item.fileSize ?? 0) > TG_FILE_LIMIT) continue;
						let fileLink: URL;
						try {
							fileLink = await tgBot.telegram.getFileLink(item.fileId);
						} catch {
							continue;
						}
						localPaths.push(
							await downloadToTemp(fileLink.toString(), item.fname),
						);
						if (item.tgMsgId !== undefined) downloadedTgIds.push(item.tgMsgId);
					}
					if (localPaths.length === 0) return;
					sentMsgStore.markSending(meta.zaloId);
					try {
						const sendResult = await api.sendMessage(
							{
								msg: caption,
								attachments: localPaths,
								...(zaloQuote ? { quote: zaloQuote } : {}),
								...(capMentions?.length ? { mentions: capMentions } : {}),
							},
							meta.zaloId,
							meta.threadType === 1 ? ThreadType.Group : ThreadType.User,
						);
						const zaloMsgIds: (string | number)[] = [];
						if (sendResult?.message?.msgId != null)
							zaloMsgIds.push(sendResult.message.msgId);
						if (sendResult?.attachment) {
							for (const a of sendResult.attachment) {
								if (a.msgId != null) zaloMsgIds.push(a.msgId);
							}
						}
						if (zaloMsgIds.length > 0) {
							const ownUid = String(api.getOwnId?.() ?? "");
							const attStartIdx = sendResult?.message?.msgId != null ? 1 : 0;
							for (let i = 0; i < downloadedTgIds.length; i++) {
								const tgId = downloadedTgIds[i];
								const msgIdForItem =
									zaloMsgIds[
										Math.min(attStartIdx + i, zaloMsgIds.length - 1)
									] ??
									zaloMsgIds[0] ??
									"";
								sentMsgStore.save(tgId, {
									msgIds: zaloMsgIds,
									zaloId: meta.zaloId,
									threadType: meta.threadType,
								});
								msgStore.save(tgId, [String(msgIdForItem)], {
									msgId: String(msgIdForItem),
									cliMsgId: "",
									uidFrom: ownUid,
									ts: String(Math.floor(Date.now() / 1000)),
									msgType: "webchat",
									content: caption || "Media group",
									ttl: 0,
									zaloId: meta.zaloId,
									threadType: meta.threadType,
								});
							}
							console.log(
								`[TG→Zalo] Media group sent: ${localPaths.length} files, msgIds=[${zaloMsgIds}]`,
							);
						}
					} finally {
						sentMsgStore.unmarkSending(meta.zaloId);
					}
				} catch (err) {
					console.error("[TG→Zalo] Media group send failed:", err);
					await notifyError("sendMediaGroup", err);
				} finally {
					for (const lp of localPaths) await cleanTemp(lp);
				}
			};

			// Capture api reference for closures (already defined above but re-alias for flush closure)
			const _api = api;

			if ("photo" in msg && msg.photo && msg.photo.length > 0) {
				const photo = msg.photo[msg.photo.length - 1]!;
				const { cap, capMentions } = getCaptionMentions();
				const mediaGroupId =
					"media_group_id" in msg
						? (msg as { media_group_id?: string }).media_group_id
						: undefined;
				if (mediaGroupId) {
					const replyToMsgId = msg.reply_to_message?.message_id;
					mediaGroupStore.add(
						mediaGroupId,
						{
							fileId: photo.file_id,
							fname: "photo.jpg",
							fileSize: photo.file_size,
							caption: cap,
							captionMentions: capMentions,
							tgMsgId: msg.message_id,
						},
						{ topicId, zaloId, threadType: entry.type, replyToMsgId },
						(items, meta) => {
							void flushMediaGroup(items, meta);
						},
					);
					// eslint-disable-next-line @typescript-eslint/no-unused-vars
					void _api; // keep reference
					return;
				}
				await sendAttachment(
					photo.file_id,
					"photo.jpg",
					photo.file_size,
					cap,
					capMentions,
				);
				return;
			}

			if ("animation" in msg && msg.animation) {
				const fname = msg.animation.file_name ?? "animation.mp4";
				const { cap, capMentions } = getCaptionMentions();
				await sendAttachment(
					msg.animation.file_id,
					fname,
					msg.animation.file_size,
					cap,
					capMentions,
					{ convertToGif: true },
				);
				return;
			}

			if ("document" in msg && msg.document) {
				const doc = msg.document;
				const fname = doc.file_name ?? `file_${Date.now()}.bin`;
				const { cap, capMentions } = getCaptionMentions();
				await sendAttachment(
					doc.file_id,
					fname,
					doc.file_size,
					cap,
					capMentions,
				);
				return;
			}

			if ("video" in msg && msg.video) {
				const vid = msg.video;
				const fname = vid.file_name?.endsWith(".mp4")
					? vid.file_name
					: `video_${Date.now()}.mp4`;
				const { cap, capMentions } = getCaptionMentions();
				const mediaGroupId =
					"media_group_id" in msg
						? (msg as { media_group_id?: string }).media_group_id
						: undefined;
				if (mediaGroupId) {
					const replyToMsgId = msg.reply_to_message?.message_id;
					mediaGroupStore.add(
						mediaGroupId,
						{
							fileId: vid.file_id,
							fname,
							fileSize: vid.file_size,
							caption: cap,
							captionMentions: capMentions,
							tgMsgId: msg.message_id,
						},
						{ topicId, zaloId, threadType: entry.type, replyToMsgId },
						(items, meta) => {
							void flushMediaGroup(items, meta);
						},
					);
					return;
				}

				// Download video → upload to Zalo CDN → send as inline playable video
				if ((vid.file_size ?? 0) > TG_FILE_LIMIT) {
					await notifyTooBig(fname, vid.file_size);
					return;
				}
				let fileLink: URL;
				try {
					fileLink = await ctx.telegram.getFileLink(vid.file_id);
				} catch (err: unknown) {
					const isTooBig =
						err instanceof Error && err.message.includes("file is too big");
					if (isTooBig) {
						await notifyTooBig(fname, vid.file_size);
						return;
					}
					throw err;
				}
				const localVideoPath = await downloadToTemp(fileLink.toString(), fname);
				let localThumbPath: string | undefined;
				try {
					// Extract first frame as thumbnail
					try {
						localThumbPath = await extractVideoThumbnail(localVideoPath);
					} catch {
						/* no thumb */
					}

					// Upload video to Zalo CDN
					// eslint-disable-next-line @typescript-eslint/no-explicit-any
					const videoUploads: any[] = await api.uploadAttachment(
						[localVideoPath],
						zaloId,
						threadType,
					);
					const videoUpload = videoUploads?.find(
						(r: { fileType?: string }) => r.fileType === "video",
					) as { fileUrl?: string } | undefined;

					if (!videoUpload?.fileUrl) {
						// Fallback: send as file attachment
						await sendAttachment(
							vid.file_id,
							fname,
							vid.file_size,
							cap,
							capMentions,
						);
						return;
					}

					// Upload thumbnail image to Zalo CDN
					let thumbUrl = videoUpload.fileUrl; // worst-case: same URL (shows broken thumb but video works)
					if (localThumbPath) {
						try {
							// eslint-disable-next-line @typescript-eslint/no-explicit-any
							const thumbUploads: any[] = await api.uploadAttachment(
								[localThumbPath],
								zaloId,
								threadType,
							);
							const tu = thumbUploads?.[0] as
								| { normalUrl?: string }
								| undefined;
							if (tu?.normalUrl) thumbUrl = tu.normalUrl;
						} catch {
							/* keep fallback thumbUrl */
						}
					}

					sentMsgStore.markSending(zaloId);
					try {
						// eslint-disable-next-line @typescript-eslint/no-explicit-any
						const result = await (
							api.sendVideo as (...a: any[]) => Promise<{ msgId?: number }>
						)(
							{
								videoUrl: videoUpload.fileUrl,
								thumbnailUrl: thumbUrl,
								width: vid.width,
								height: vid.height,
								duration: (vid.duration ?? 0) * 1000,
								msg: cap ?? "",
							},
							zaloId,
							threadType,
						);
						if (result?.msgId !== undefined) {
							sentMsgStore.save(msg.message_id, {
								msgIds: [result.msgId],
								zaloId,
								threadType,
							});
							const ownUid = String(api.getOwnId?.() ?? "");
							msgStore.save(msg.message_id, [String(result.msgId)], {
								msgId: String(result.msgId),
								cliMsgId: "",
								uidFrom: ownUid,
								ts: String(Math.floor(Date.now() / 1000)),
								msgType: "webchat",
								content: cap ?? "",
								ttl: 0,
								zaloId,
								threadType: entry.type,
							});
						}
					} finally {
						sentMsgStore.unmarkSending(zaloId);
					}
				} catch (err) {
					console.error(
						"[TG→Zalo] sendVideo failed, fallback to attachment:",
						err,
					);
					// Fallback: send as regular file
					try {
						await sendAttachment(
							vid.file_id,
							fname,
							vid.file_size,
							cap,
							capMentions,
						);
					} catch {
						/* ignore */
					}
				} finally {
					await cleanTemp(localVideoPath);
					if (localThumbPath) await cleanTemp(localThumbPath);
				}
				return;
			}

			if ("voice" in msg && msg.voice) {
				// Telegram voice notes are always small (<1 min OGG Opus), well under 20 MB
				if ((msg.voice.file_size ?? 0) > TG_FILE_LIMIT) {
					await notifyTooBig(`voice_${Date.now()}.ogg`, msg.voice.file_size);
					return;
				}
				// Download OGG from TG, convert to M4A, upload to Zalo, send as voice bubble
				let fileLink: URL;
				try {
					fileLink = await ctx.telegram.getFileLink(msg.voice.file_id);
				} catch (err: unknown) {
					const isTooBig =
						err instanceof Error && err.message.includes("file is too big");
					if (isTooBig) {
						await notifyTooBig(`voice_${Date.now()}.ogg`, msg.voice.file_size);
						return;
					}
					throw err;
				}
				const oggPath = await downloadToTemp(
					fileLink.toString(),
					`voice_${Date.now()}.ogg`,
				);
				let m4aPath: string | undefined;
				try {
					m4aPath = await convertToM4a(oggPath);
					// Upload to Zalo CDN to get a voiceUrl
					const uploaded = (await api.uploadAttachment(
						m4aPath,
						zaloId,
						threadType,
					)) as Array<{ fileUrl?: string }>;
					const voiceUrl = uploaded[0]?.fileUrl;
					if (!voiceUrl) throw new Error("No fileUrl from uploadAttachment");
					console.log(`[TG→Zalo] Sending voice → ${voiceUrl}`);
					// Zalo mobile relies heavily on duration metadata for native voice UX.
					// Keep the value in milliseconds to match zca-js video/voice internals.
					const voiceDurationMs = Math.max(0, (msg.voice.duration ?? 0) * 1000);
					const voiceResult = (await api.sendVoice(
						voiceDurationMs > 0
							? { voiceUrl, duration: voiceDurationMs }
							: { voiceUrl },
						zaloId,
						threadType,
					)) as Record<string, unknown>;
					const voiceMsgId =
						voiceResult?.msgId ??
						(voiceResult?.message as Record<string, unknown> | undefined)
							?.msgId;
					if (voiceMsgId != null && !Number.isNaN(Number(voiceMsgId))) {
						sentMsgStore.save(msg.message_id, {
							msgIds: [Number(voiceMsgId)],
							zaloId,
							threadType,
						});
						const ownUid = String(api.getOwnId?.() ?? "");
						msgStore.save(msg.message_id, [String(voiceMsgId)], {
							msgId: String(voiceMsgId),
							cliMsgId: "",
							uidFrom: ownUid,
							ts: String(Math.floor(Date.now() / 1000)),
							msgType: "webchat",
							content: "[Voice]",
							ttl: 0,
							zaloId,
							threadType: entry.type,
						});
					}
					console.log(`[TG→Zalo] Voice sent OK`);
				} catch (err) {
					console.error(
						"[TG→Zalo] Voice convert/send failed, falling back to file:",
						err,
					);
					await sendAttachment(msg.voice.file_id, `voice_${Date.now()}.ogg`);
				} finally {
					await cleanTemp(oggPath);
					if (m4aPath) await cleanTemp(m4aPath);
				}
				return;
			}

			if ("sticker" in msg && msg.sticker) {
				const sticker = msg.sticker;
				if (sticker.is_video) {
					// Video sticker (.webm) → convert to GIF so Zalo shows an animation
					let webmPath: string | null = null;
					let gifPath: string | null = null;
					try {
						const fileLink = await ctx.telegram.getFileLink(sticker.file_id);
						webmPath = await downloadToTemp(
							fileLink.toString(),
							`sticker_${Date.now()}.webm`,
						);
						gifPath = await convertWebmToGif(webmPath);
						sentMsgStore.markSending(zaloId);
						try {
							const sendResult = await api.sendMessage(
								{ msg: "", attachments: [gifPath] },
								zaloId,
								threadType,
							);
							const zaloMsgId = extractZaloSentMsgId(sendResult);
							if (zaloMsgId !== undefined) {
								sentMsgStore.save(msg.message_id, {
									msgIds: [zaloMsgId],
									zaloId,
									threadType,
								});
								const ownUid = String(api.getOwnId?.() ?? "");
								msgStore.save(msg.message_id, [String(zaloMsgId)], {
									msgId: String(zaloMsgId),
									cliMsgId: "",
									uidFrom: ownUid,
									ts: String(Math.floor(Date.now() / 1000)),
									msgType: "webchat",
									content: "[Sticker]",
									ttl: 0,
									zaloId,
									threadType: entry.type,
								});
							}
						} finally {
							sentMsgStore.unmarkSending(zaloId);
						}
					} catch (err) {
						console.error(
							"[TG→Zalo] sticker webm→gif failed, falling back to thumbnail:",
							err,
						);
						// Fallback: send jpg thumbnail
						const thumbId = sticker.thumbnail?.file_id;
						if (thumbId)
							await sendAttachment(thumbId, `sticker_${Date.now()}.jpg`);
					} finally {
						if (webmPath) await cleanTemp(webmPath);
						if (gifPath) await cleanTemp(gifPath);
					}
				} else if (sticker.is_animated) {
					// Animated sticker (.tgs / Lottie+gzip) → convert to GIF via Python lottie
					let tgsPath: string | null = null;
					let gifPath: string | null = null;
					try {
						const fileLink = await ctx.telegram.getFileLink(sticker.file_id);
						tgsPath = await downloadToTemp(
							fileLink.toString(),
							`sticker_${Date.now()}.tgs`,
						);
						gifPath = await convertTgsToGif(tgsPath);
						sentMsgStore.markSending(zaloId);
						try {
							const sendResult = await api.sendMessage(
								{ msg: "", attachments: [gifPath] },
								zaloId,
								threadType,
							);
							const zaloMsgId = extractZaloSentMsgId(sendResult);
							if (zaloMsgId !== undefined) {
								sentMsgStore.save(msg.message_id, {
									msgIds: [zaloMsgId],
									zaloId,
									threadType,
								});
							}
						} finally {
							sentMsgStore.unmarkSending(zaloId);
						}
					} catch (err) {
						console.error(
							"[TG→Zalo] sticker tgs→gif failed, falling back to thumbnail:",
							err,
						);
						const thumbId = sticker.thumbnail?.file_id;
						if (thumbId)
							await sendAttachment(thumbId, `sticker_${Date.now()}.jpg`);
					} finally {
						if (tgsPath) await cleanTemp(tgsPath);
						if (gifPath) await cleanTemp(gifPath);
					}
				} else {
					// Static sticker (.webp) → send as-is
					await sendAttachment(sticker.file_id, `sticker_${Date.now()}.webp`);
				}
				return;
			}

			if ("poll" in msg && msg.poll) {
				const tgPoll = msg.poll;
				console.log(
					`[TG→Zalo] Received TG poll: id=${tgPoll.id} question="${tgPoll.question}" is_anonymous=${tgPoll.is_anonymous}`,
				);

				if (threadType !== 1) {
					await ctx.reply("❌ Chỉ tạo bình chọn được trong nhóm Zalo.", {
						message_thread_id: topicId,
					});
					return;
				}

				try {
					// 1. Create poll on Zalo
					const created = await api.createPoll(
						{
							question: tgPoll.question,
							options: tgPoll.options.map((o: { text: string }) => o.text),
							isAnonymous: false, // force non-anonymous so poll_answer fires
							allowMultiChoices: tgPoll.allows_multiple_answers ?? false,
						},
						zaloId,
					);
					console.log(
						`[TG→Zalo] Zalo poll created: pollId=${created?.poll_id}`,
					);

					// 2. Bot re-creates the same poll on TG (non-anonymous so bot gets poll_answer)
					const botPollMsg = await tgBot.telegram.sendPoll(
						config.telegram.groupId,
						tgPoll.question,
						tgPoll.options.map((o: { text: string }) => o.text),
						{
							message_thread_id: topicId,
							is_anonymous: false,
							allows_multiple_answers: tgPoll.allows_multiple_answers ?? false,
						} as Parameters<typeof tgBot.telegram.sendPoll>[3],
					);
					const tgPollUUID =
						(botPollMsg as { poll?: { id?: string } }).poll?.id ?? "";
					console.log(
						`[TG→Zalo] Bot TG poll sent: msgId=${botPollMsg.message_id} uuid=${tgPollUUID}`,
					);

					// 3. Build option list from Zalo response
					const zaloPollOptions =
						created?.options ??
						tgPoll.options.map((o: { text: string }, i: number) => ({
							option_id: i,
							content: o.text,
							votes: 0,
						}));

					// 4. Send score message below bot's poll
					const scoreLines = zaloPollOptions.map(
						(o: { content: string }) =>
							`${o.content}\n  ${"░".repeat(10)} 0 phiếu (0%)`,
					);
					const scoreText = `📊 <b>Kết quả bình chọn</b>\n<i>(tạo từ Telegram)</i>\n\nTổng: 0 phiếu\n\n${scoreLines.join("\n\n")}`;
					const lockPollId = created?.poll_id ?? 0;
					const tgScoreMsg = await tgBot.telegram.sendMessage(
						config.telegram.groupId,
						scoreText,
						{
							message_thread_id: topicId,
							parse_mode: "HTML",
							reply_parameters: {
								message_id: botPollMsg.message_id,
								allow_sending_without_reply: true,
							},
							reply_markup: {
								inline_keyboard: [
									[
										{
											text: "🔒 Khoá bình chọn",
											callback_data: `lock_poll:${lockPollId}`,
										},
									],
								],
							},
						},
					);

					// 5. Save to pollStore — keyed by both pollId and tgPollUUID
					if (created?.poll_id) {
						pollStore.save({
							pollId: created.poll_id,
							zaloGroupId: zaloId,
							tgPollMsgId: botPollMsg.message_id,
							tgOrigPollMsgId: msg.message_id, // user's original poll
							tgPollUUID: tgPollUUID,
							tgScoreMsgId: tgScoreMsg.message_id,
							tgThreadId: topicId,
							options: zaloPollOptions.map(
								(o: { option_id?: number; content: string }, i: number) => ({
									option_id: o.option_id ?? i,
									content: o.content,
								}),
							),
						});
					}
				} catch (err) {
					console.error("[TG→Zalo] createPoll failed:", err);
					await tgBot.telegram.sendMessage(
						config.telegram.groupId,
						"❌ Không thể tạo bình chọn trên Zalo.",
						{ message_thread_id: topicId },
					);
				}
				return;
			}

			if ("location" in msg && msg.location) {
				const { latitude, longitude } = msg.location;
				const venue =
					"venue" in msg && msg.venue
						? (msg.venue as { title?: string; address?: string })
						: undefined;
				const mapsUrl = `https://www.google.com/maps?q=${latitude},${longitude}`;
				const topicLocationName = entry.name.replace(/^👤\s*/, "").trim();
				const locationTitle = venue?.title?.trim() || topicLocationName;
				const locationAddress = venue?.address?.trim();
				const locationLabel = locationTitle
					? `📍 ${locationTitle}${locationAddress ? ` — ${locationAddress}` : ""}\n${mapsUrl}`
					: `📍 ${mapsUrl}`;
				sentMsgStore.markSending(zaloId);
				try {
					const result = (await api.sendMessage(
						{ msg: locationLabel },
						zaloId,
						threadType,
					)) as { message?: { msgId?: number } };
					const zaloMsgId = result?.message?.msgId;
					if (zaloMsgId !== undefined) {
						sentMsgStore.save(msg.message_id, {
							msgIds: [zaloMsgId],
							zaloId,
							threadType,
						});
						const ownUid = String(api.getOwnId?.() ?? "");
						msgStore.save(msg.message_id, [String(zaloMsgId)], {
							msgId: String(zaloMsgId),
							cliMsgId: "",
							uidFrom: ownUid,
							ts: String(Math.floor(Date.now() / 1000)),
							msgType: "webchat",
							content: locationLabel,
							ttl: 0,
							zaloId,
							threadType: entry.type,
						});
					}
					console.log(`[TG→Zalo] Location sent: ${latitude},${longitude}`);
				} catch (err) {
					console.error("[TG→Zalo] Location send error:", err);
				} finally {
					sentMsgStore.unmarkSending(zaloId);
				}
				return;
			}

			if ("contact" in msg && msg.contact) {
				const contact = msg.contact as {
					phone_number: string;
					first_name: string;
					last_name?: string;
					user_id?: number;
				};
				const fullName = [contact.first_name, contact.last_name]
					.filter(Boolean)
					.join(" ");
				// Try to send via sendCard if we can resolve the Zalo UID from the phone number
				// Fall back to sending contact info as a plain text message
				const cardSent = false;
				if (contact.user_id) {
					// TG user_id is not Zalo UID, skip sendCard attempt
				}
				if (!cardSent) {
					sentMsgStore.markSending(zaloId);
					try {
						const result = (await api.sendMessage(
							{ msg: `👤 ${fullName} — ${contact.phone_number}` },
							zaloId,
							threadType,
						)) as { message?: { msgId?: number } };
						const zaloMsgId = result?.message?.msgId;
						if (zaloMsgId !== undefined) {
							sentMsgStore.save(msg.message_id, {
								msgIds: [zaloMsgId],
								zaloId,
								threadType,
							});
							const ownUid = String(api.getOwnId?.() ?? "");
							msgStore.save(msg.message_id, [String(zaloMsgId)], {
								msgId: String(zaloMsgId),
								cliMsgId: "",
								uidFrom: ownUid,
								ts: String(Math.floor(Date.now() / 1000)),
								msgType: "webchat",
								content: `👤 ${fullName} — ${contact.phone_number}`,
								ttl: 0,
								zaloId,
								threadType: entry.type,
							});
						}
					} catch (err) {
						await notifyError("sendContact", err);
					} finally {
						sentMsgStore.unmarkSending(zaloId);
					}
				}
				return;
			}
		} catch (err) {
			console.error("[TG→Zalo] Error:", err);
		}
	});

	async function doLockPoll(
		entry: import("../store.js").PollEntry,
		api: ZaloAPI,
	): Promise<void> {
		await api.lockPoll(entry.pollId);
		console.log(`[TG→Zalo] Locked Zalo poll ${entry.pollId}`);
		// Stop bot's clone TG poll
		try {
			await tgBot.telegram.stopPoll(config.telegram.groupId, entry.tgPollMsgId);
		} catch {
			/* already stopped or no permission */
		}
		// Stop original user poll too (if we have its message_id)
		if (entry.tgOrigPollMsgId) {
			try {
				await tgBot.telegram.stopPoll(
					config.telegram.groupId,
					entry.tgOrigPollMsgId,
				);
			} catch {
				/* no admin rights or already stopped */
			}
		}
		// Update score message: show [Đã đóng], remove lock button
		try {
			const detail = await api.getPollDetail(entry.pollId);
			if (detail?.options) {
				const total = detail.options.reduce(
					(s: number, o: { votes: number }) => s + (o.votes ?? 0),
					0,
				);
				const lines = (
					detail.options as Array<{ content: string; votes: number }>
				).map((o) => {
					const pct = total > 0 ? Math.round((o.votes / total) * 100) : 0;
					const bar =
						"█".repeat(Math.round(pct / 10)) +
						"░".repeat(10 - Math.round(pct / 10));
					return `${o.content}\n  ${bar} ${o.votes} phiếu (${pct}%)`;
				});
				const scoreText = `📊 <b>Kết quả bình chọn <i>[Đã đóng]</i></b>\n\nTổng: ${total} phiếu\n\n${lines.join("\n\n")}`;
				try {
					await tgBot.telegram.editMessageText(
						config.telegram.groupId,
						entry.tgScoreMsgId,
						undefined,
						scoreText,
						{ parse_mode: "HTML", reply_markup: { inline_keyboard: [] } },
					);
				} catch {
					/* too old to edit */
				}
			}
		} catch {
			/* non-fatal */
		}
	}

	tgBot.on("poll", async (ctx) => {
		try {
			const poll = ctx.poll;
			if (!poll.is_closed) return;
			const entry = pollStore.getByTgPollUUID(poll.id);
			if (!entry || !currentApi) return;
			await doLockPoll(entry, currentApi);
		} catch (err) {
			console.error("[TG→Zalo] lockPoll error:", err);
		}
	});

	tgBot.on("poll_answer", async (ctx) => {
		try {
			const answer = ctx.pollAnswer;
			// answer.option_ids: array of 0-based indices chosen in TG poll
			// answer.poll_id: TG internal poll ID (NOT the Zalo pollId)
			// We track by message_id via pollStore, but Telegraf poll_answer only has poll_id.
			// pollStore also indexes by tgPollMsgId. TG doesn't give us the message_id in poll_answer,
			// so we keep a secondary index by TG poll UUID in our store via a separate lookup.
			// Telegraf ctx.pollAnswer.poll_id is the TG poll identifier — we stored tgPollMsgId.
			// Workaround: iterate pollStore (small set) by checking tgPollUUID stored during creation.

			// Since we can only look up by tgPollMsgId but TG gives us poll_id (a string UUID),
			// we store the mapping tgPollUUID → pollId when the poll is sent.
			const tgPollUUID = answer.poll_id;
			console.log(
				`[TG→Zalo] poll_answer: poll_id=${tgPollUUID} option_ids=[${answer.option_ids}]`,
			);
			const entry = pollStore.getByTgPollUUID(tgPollUUID);
			if (!entry) {
				console.log("[TG→Zalo] poll_answer: unknown poll UUID", tgPollUUID);
				return;
			}

			if (!currentApi) return;
			const api = currentApi;

			// Map TG 0-based option indices → Zalo option_ids
			const optionIds = answer.option_ids
				.map((idx) => entry.options[idx]?.option_id)
				.filter((id): id is number => id !== undefined);

			// empty option_ids = user retracted vote — refresh score only, no Zalo call
			const refreshScore = async () => {
				try {
					const detail = await api.getPollDetail(entry.pollId);
					if (!detail?.options) return;
					const total = detail.options.reduce(
						(s: number, o: { votes: number }) => s + (o.votes ?? 0),
						0,
					);
					const lines = (
						detail.options as Array<{ content: string; votes: number }>
					).map((o) => {
						const pct = total > 0 ? Math.round((o.votes / total) * 100) : 0;
						const bar =
							"█".repeat(Math.round(pct / 10)) +
							"░".repeat(10 - Math.round(pct / 10));
						return `${o.content}\n  ${bar} ${o.votes} phiếu (${pct}%)`;
					});
					const status = detail.closed ? " <i>[Đã đóng]</i>" : "";
					const scoreText = `📊 <b>Kết quả bình chọn${status}</b>\n\nTổng: ${total} phiếu\n\n${lines.join("\n\n")}`;
					const replyMarkup = detail.closed
						? {
								inline_keyboard: [] as {
									text: string;
									callback_data: string;
								}[][],
							}
						: {
								inline_keyboard: [
									[
										{
											text: "🔒 Khoá bình chọn",
											callback_data: `lock_poll:${entry.pollId}`,
										},
									],
								],
							};
					try {
						await tgBot.telegram.editMessageText(
							config.telegram.groupId,
							entry.tgScoreMsgId,
							undefined,
							scoreText,
							{ parse_mode: "HTML", reply_markup: replyMarkup },
						);
					} catch {
						const newMsg = await tgBot.telegram.sendMessage(
							config.telegram.groupId,
							scoreText,
							{
								message_thread_id: entry.tgThreadId,
								parse_mode: "HTML",
								reply_parameters: {
									message_id: entry.tgPollMsgId,
									allow_sending_without_reply: true,
								},
								reply_markup: replyMarkup,
							},
						);
						pollStore.updateScoreMsg(entry.pollId, newMsg.message_id);
					}
				} catch (e) {
					console.warn("[TG→Zalo] poll score refresh failed:", e);
				}
			};

			if (optionIds.length === 0) {
				// Vote retracted — unvote on Zalo then refresh score
				try {
					await api.votePoll(entry.pollId, []);
					console.log(`[TG→Zalo] Unvoted poll ${entry.pollId}`);
				} catch (e) {
					console.warn("[TG→Zalo] unvote failed:", e);
				}
				await refreshScore();
				return;
			}

			// votePoll accepts single id or array
			await api.votePoll(
				entry.pollId,
				optionIds.length === 1 ? optionIds[0] : optionIds,
			);
			console.log(
				`[TG→Zalo] Voted poll ${entry.pollId} options [${optionIds}]`,
			);

			// Immediately refresh score message
			await refreshScore();
		} catch (err) {
			console.error("[TG→Zalo] poll_answer error:", err);
		}
	});

	return setCurrentApi;
}

// Called by setupTelegramHandler, but defined after so we can reference tgBot directly.
