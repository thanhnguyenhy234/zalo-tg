import { createConnection } from 'node:net';
import { existsSync } from 'node:fs';
import path from 'node:path';

const kinds: Record<string, string> = {
  'chat.photo': 'Ảnh', 'chat.voice': 'Tin nhắn thoại', 'chat.sticker': 'Nhãn dán',
  'chat.video.msg': 'Video', 'share.file': 'Tệp', 'chat.gif': 'GIF',
  'chat.location.new': 'Vị trí', 'group.poll': 'Bình chọn', 'chat.forward': 'Liên hệ',
  'chat.recommended': 'Liên kết',
};

interface Event {
  id: number;
  peer: string;
  mid: string;
  ts: string;
  self: boolean;
  sender: string;
  kind: string;
  text: string | null;
  title?: string;
}

// Local, optional consumer. Forwarding must never wait for a desktop.
export function desktopEvent(dir: string, event: Event): void {
  try {
    const socketPath = path.join(dir, 'desktop-events.sock');
    if (event.id <= 1 || !existsSync(socketPath)) return;
    const { id, peer, mid, ts, self, sender, kind } = event;
    const body = event.text || event.title || kinds[kind] || 'Tin nhắn mới';
    const preview = self ? '' : (sender ? sender + ': ' + body : body).slice(0, 240);
    const payload = JSON.stringify({ id, peer, mid, ts, self, preview });
    const socket = createConnection(socketPath);
    socket.on('error', () => socket.destroy());
    socket.setTimeout(1000, () => socket.destroy());
    socket.end(payload + '\n');
  } catch {
    // Ignore malformed optional metadata.
  }
}
