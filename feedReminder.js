// Tự nhắn nhắc khi tới cữ bú tiếp theo, giờ dự kiến tính theo đúng công thức của app chăm sóc bé.
// Nhóm nhận nhắc: biến môi trường FEED_REMINDER_CHAT_ID (có thể nhiều ID, cách nhau dấu phẩy),
// hoặc gõ /nhacbu bat trong nhóm (lưu ở reminder.json, mất khi Render khởi động lại nếu chưa đặt biến môi trường).
const fs = require('fs');
const path = require('path');
const babyApp = require('./babyAppStore');

const STATE_FILE = path.join(__dirname, 'reminder.json');
const CHECK_EVERY_MS = 60 * 1000;
const SEND_WINDOW_MS = 30 * 60 * 1000; // chỉ gửi nếu còn trong 30 phút sau mốc (tránh gửi bù tin cũ sau khi khởi động lại)

let botApi = null;
let timer = null;
const sent = new Set(); // `${feedId}:due` | `${feedId}:over`

function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { return { chats: [], off: [] }; }
}
function saveState(state) {
  try { fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf8'); } catch (e) { console.warn('⚠️ [Nhắc bú] Lỗi ghi reminder.json:', e.message); }
}

function targetChats() {
  const state = loadState();
  const fromEnv = (process.env.FEED_REMINDER_CHAT_ID || '').split(',').map(s => s.trim()).filter(Boolean);
  return [...new Set([...fromEnv, ...(state.chats || [])])].filter(id => !(state.off || []).includes(String(id)));
}

function setChatEnabled(chatId, enabled) {
  const state = loadState();
  const id = String(chatId);
  state.chats = (state.chats || []).filter(c => c !== id);
  state.off = (state.off || []).filter(c => c !== id);
  if (enabled) state.chats.push(id); else state.off.push(id);
  saveState(state);
}

function isChatEnabled(chatId) {
  return targetChats().includes(String(chatId));
}

function buildMessage(kind, next) {
  const lastAt = babyApp.vnTime(next.last.timestamp);
  if (kind === 'due') {
    return `🍼 Tới giờ cữ bú rồi ạ!\n` +
      `Cữ trước lúc ${lastAt} (${next.lastText.replace(/^\d{2}:\d{2}\s*/, '')}), giãn cách ${next.minH}–${next.maxH} giờ với ${next.milkLabel}.\n` +
      `⏰ Khung giờ lý tưởng: ${babyApp.vnTime(next.minTime)} – ${babyApp.vnTime(next.maxTime)}\n` +
      `🥛 Lượng gợi ý: ${next.recMin}–${next.recMax}ml/cữ.\n` +
      `Ba Mẹ cho bé bú xong nhớ ghi vào app để em tính cữ sau nhé!`;
  }
  return `⚠️ Đã quá ${next.maxH} giờ kể từ cữ trước (${lastAt}) mà app chưa ghi cữ mới.\n` +
    `Ba Mẹ xem dấu hiệu bé đói để cho bú nhé. Nếu bé đã bú rồi thì ghi vào app giúp em ạ.`;
}

async function check() {
  const chats = targetChats();
  if (!chats.length || !botApi) return;
  let data;
  try { data = await babyApp.fetchAppData(); } catch (e) { return; }
  const next = babyApp.computeNextFeed(data);
  if (!next) return;
  const now = Date.now();
  const steps = [['due', next.minTime.getTime()], ['over', next.maxTime.getTime()]];
  for (const [kind, at] of steps) {
    const key = `${next.last.id}:${kind}`;
    if (sent.has(key) || now < at || now - at > SEND_WINDOW_MS) continue;
    // Đúng lúc tới mốc: tải lại dữ liệu mới nhất, phòng trường hợp Ba Mẹ vừa ghi cữ mới
    const fresh = babyApp.computeNextFeed(await babyApp.fetchAppData(true).catch(() => data));
    if (!fresh || fresh.last.id !== next.last.id) return;
    sent.add(key);
    for (const chatId of chats) {
      try {
        await botApi.sendMessage(chatId, buildMessage(kind, next));
        console.log(`🍼 [Nhắc bú] Đã gửi nhắc "${kind}" tới ${chatId} (cữ trước ${babyApp.vnTime(next.last.timestamp)}).`);
      } catch (e) {
        console.warn(`⚠️ [Nhắc bú] Gửi tới ${chatId} lỗi: ${e.message}`);
      }
    }
  }
}

function startFeedReminder(api) {
  botApi = api;
  if (!babyApp.isEnabled()) {
    console.log('ℹ️ [Nhắc bú] Chưa nối app chăm sóc bé (BABY_APP_SHEET_URL), tắt nhắc cữ bú.');
    return;
  }
  if (timer) clearInterval(timer);
  timer = setInterval(() => check().catch(e => console.warn('⚠️ [Nhắc bú] Lỗi:', e.message)), CHECK_EVERY_MS);
  const chats = targetChats();
  console.log(`🍼 [Nhắc bú] Đã bật, kiểm tra mỗi phút. Nhóm nhận nhắc: ${chats.length ? chats.join(', ') : 'chưa có (gõ /nhacbu bat trong nhóm)'}.`);
}

module.exports = { startFeedReminder, setChatEnabled, isChatEnabled, targetChats, check };
