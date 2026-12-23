const fs = require('fs');
const path = require('path');
const { Bot, InputFile } = require('grammy');
const fetch = require('node-fetch');
const config = require('./config');
const memoryStore = require('./memoryStore');
const historyStore = require('./historyStore');
const { extractQuotedMessage } = require('./quoteReader');
const babyApp = require('./babyAppStore');
const feedReminder = require('./feedReminder');
const dailyReport = require('./dailyReport');
const { toTelegramHtml, toPlainText } = require('./telegramFormat');
const { ai, askGeminiAgent, getOrCreateChatSession, resetChatSession, resetAllChatSessions } = require('./geminiAgent');

// Đường dẫn file lưu danh bạ các nhóm Telegram mà bot đang tham gia
const GROUPS_FILE = path.join(__dirname, 'groups.json');

// Đọc danh sách các nhóm đã biết từ đĩa
function loadKnownGroups() {
  try {
    if (!fs.existsSync(GROUPS_FILE)) {
      return {};
    }
    const raw = fs.readFileSync(GROUPS_FILE, 'utf8');
    const data = JSON.parse(raw);
    return typeof data === 'object' && data !== null ? data : {};
  } catch (err) {
    console.warn('⚠️ Lỗi đọc groups.json:', err.message);
    return {};
  }
}

// Lưu danh sách các nhóm vào đĩa
function saveKnownGroups(groups) {
  try {
    fs.writeFileSync(GROUPS_FILE, JSON.stringify(groups, null, 2), 'utf8');
    return true;
  } catch (err) {
    console.warn('⚠️ Lỗi ghi groups.json:', err.message);
    return false;
  }
}

// Ghi nhận / cập nhật nhóm vào danh bạ
function trackGroup(chat, memberCount = null) {
  if (!chat || (chat.type !== 'group' && chat.type !== 'supergroup')) return;
  const groups = loadKnownGroups();
  const existing = groups[chat.id] || {};
  groups[chat.id] = {
    id: chat.id,
    title: chat.title || existing.title || 'Nhóm không tên',
    type: chat.type,
    memberCount: memberCount !== null ? memberCount : (existing.memberCount || null),
    lastActive: new Date().toISOString()
  };
  saveKnownGroups(groups);
}

// Xóa nhóm khi bot bị kick hoặc rời nhóm
function removeKnownGroup(chatId) {
  const groups = loadKnownGroups();
  if (groups[chatId]) {
    delete groups[chatId];
    saveKnownGroups(groups);
    console.log(`🗑️ [Group Registry] Đã xóa nhóm ID ${chatId} khỏi danh bạ.`);
  }
}

// Lấy danh sách nhóm dạng mảng
function getKnownGroupsList() {
  const groups = loadKnownGroups();
  return Object.values(groups);
}

// Khởi tạo Grammy Bot (Tự động chuyển đổi Cloud / Local)
const botConfig = config.isCloud
  ? {}
  : { client: { baseFetchConfig: { agent: config.customAgent } } };
const bot = new Bot(config.TELEGRAM_BOT_TOKEN, botConfig);

// Trả về khóa phiên duy nhất (Group: 'group_<id>', Chat riêng: 'user_<id>')
function getSessionKey(ctx) {
  const isGroup = ctx.chat.type === 'group' || ctx.chat.type === 'supergroup';
  return isGroup ? `group_${ctx.chat.id}` : `user_${ctx.from.id}`;
}

// Nhận diện vai trò và danh xưng người gửi tin nhắn dựa trên thông tin Telegram thực tế (Single Source of Truth)
function getSenderIdentity(ctx) {
  const username = (ctx.from?.username || '').toLowerCase();
  const firstName = ctx.from?.first_name || '';
  const lastName = ctx.from?.last_name || '';
  const fullName = `${firstName} ${lastName}`.trim();

  // 1. Nhận diện chuẩn xác theo Username Telegram chính thức
  if (username === 'nguyentai_1202') {
    return {
      role: 'Ba Mỡ',
      title: 'Ba Mỡ (Sếp Nguyễn Hữu Tài)',
      shortName: 'Ba Mỡ',
      isBoss: true
    };
  }

  if (username === 'me_bemo') {
    return {
      role: 'Mẹ Mỡ',
      title: 'Mẹ Mỡ (Huỳnh Thị Yến Oanh)',
      shortName: 'Mẹ Mỡ',
      isBoss: true
    };
  }

  // 2. Nhận diện dự phòng theo tên hiển thị
  const lowerName = fullName.toLowerCase();
  if (lowerName.includes('hữu tài') || lowerName.includes('huu tai') || (lowerName.includes('tài') && !lowerName.includes('ly'))) {
    return {
      role: 'Ba Mỡ',
      title: `Ba Mỡ (${fullName})`,
      shortName: 'Ba Mỡ',
      isBoss: true
    };
  }
  if (lowerName.includes('yến oanh') || lowerName.includes('yen oanh') || lowerName.includes('oanh')) {
    return {
      role: 'Mẹ Mỡ',
      title: `Mẹ Mỡ (${fullName})`,
      shortName: 'Mẹ Mỡ',
      isBoss: true
    };
  }

  return {
    role: 'Thành viên',
    title: fullName || ctx.from?.first_name || 'Khách',
    shortName: firstName || 'Bạn',
    isBoss: false
  };
}

// Chia nhỏ tin nhắn nếu vượt quá 4096 ký tự của Telegram
async function sendLongMessage(ctx, text) {
  const MAX_LENGTH = 4000;
  let chunks = [];
  if (!text || text.length <= MAX_LENGTH) {
    chunks = [text || ''];
  } else {
    let remaining = text;
    while (remaining.length > 0) {
      let chunk = remaining.slice(0, MAX_LENGTH);
      const lastNewline = chunk.lastIndexOf('\n');
      if (lastNewline > 2000 && remaining.length > MAX_LENGTH) {
        chunk = remaining.slice(0, lastNewline);
        remaining = remaining.slice(lastNewline + 1);
      } else {
        remaining = remaining.slice(MAX_LENGTH);
      }
      chunks.push(chunk);
    }
  }

  for (const chunk of chunks) {
    try {
      await ctx.reply(toTelegramHtml(chunk), { parse_mode: 'HTML' });
    } catch (err) {
      console.warn('⚠️ Lỗi định dạng HTML, gửi lại bằng text thuần:', err.message);
      await ctx.reply(toPlainText(chunk));
    }
  }
}

// Gửi các ảnh sản phẩm mà công cụ sendProductImages đã tìm được trong lượt này
async function sendProductPhotos(ctx, images = []) {
  let sent = 0;
  for (const img of images) {
    try {
      const ext = img.mimeType.split('/')[1];
      await ctx.replyWithPhoto(new InputFile(img.buffer, `san-pham.${ext}`), {
        caption: toTelegramHtml(`${img.label.slice(0, 300)}\n[Xem trang nguồn](${img.pageUrl})`),
        parse_mode: 'HTML'
      });
      sent++;
    } catch (err) {
      console.warn('⚠️ Không gửi được ảnh sản phẩm:', err.message);
    }
  }
  if (images.length > 0 && sent === 0) {
    await ctx.reply('Dạ em tìm được hình nhưng gửi lên Telegram bị lỗi, mình nhắn lại giúp em nhé! 🙏').catch(() => {});
  }
}

// Quản lý trạng thái chờ xác nhận xung đột bộ nhớ
const pendingConflicts = new Map();

// Hàm xử lý dạy kiến thức mới có kiểm tra xung đột logic thông minh
async function handleTeachKnowledge(ctx, sessionKey, userName, knowledge) {
  const senderIdentity = getSenderIdentity(ctx);
  const bossCall = senderIdentity.shortName || 'Ba Mỡ';

  let typingInterval = setInterval(() => {
    ctx.replyWithChatAction('typing').catch(() => {});
  }, 4000);
  await ctx.replyWithChatAction('typing').catch(() => {});

  try {
    const check = await memoryStore.checkMemoryConflict(ai, knowledge);
    clearInterval(typingInterval);

    if (check.hasConflict && check.conflictId) {
      pendingConflicts.set(sessionKey, {
        newKnowledge: knowledge,
        conflictId: check.conflictId,
        oldContent: check.oldContent,
        topic: check.suggestedTopic || 'Kiến thức Sếp dạy',
        timestamp: Date.now(),
        bossCall
      });

      const msg = `⚠️ **${bossCall} ơi, Tiểu Cường phát hiện kiến thức mới này đang XUNG ĐỘT với điều em đã nhớ trước đây:**\n\n` +
                  `📌 **Điều cũ (#${check.conflictId}):** "${check.oldContent}"\n\n` +
                  `🆕 **Điều mới ${bossCall} vừa dặn:** "${knowledge}"\n` +
                  `❓ **Lý do xung đột:** ${check.reason || 'Có sự mâu thuẫn trực tiếp giữa kiến thức mới và cũ'}\n\n` +
                  `${bossCall} có muốn em **THAY THẾ** điều cũ bằng điều mới này không ạ?\n\n` +
                  `👉 Nhắn **"Thay thế"** (hoặc /thaythe) để cập nhật mới.\n` +
                  `👉 Nhắn **"Giữ cả hai"** (hoặc /giucahai) nếu muốn lưu thêm song song.\n` +
                  `👉 Nhắn **"Hủy"** (hoặc /huy) nếu ${bossCall} dặn nhầm nhé!`;

      return await ctx.reply(msg, { parse_mode: 'Markdown' });
    }

    const topic = check.suggestedTopic || 'Kiến thức Sếp dạy';
    const added = memoryStore.addMemory(knowledge, topic);
    resetAllChatSessions();
    console.log(`🧠 Đã lưu kiến thức mới #${added.id} [${added.topic}]: "${added.content}"`);

    historyStore.appendChatTurn(sessionKey, 'user', `[Dạy kiến thức]: ${knowledge}`);
    historyStore.appendChatTurn(sessionKey, 'model', `🧠 Dạ, Tiểu Cường đã ghi nhớ vĩnh viễn vào sổ tay mục #${added.id} [${added.topic}]: "${added.content}"`);

    return await ctx.reply(
      `🧠 **Dạ, Tiểu Cường đã ghi nhớ vĩnh viễn điều này vào sổ tay rồi ạ!**\n\n` +
      `📌 **Mục #${added.id} [${added.topic}]:** "${added.content}"\n\n` +
      `Em đã đối chiếu kiểm tra không thấy xung đột với các điều cũ. Em đã khắc sâu vào tiềm thức rồi nha ${bossCall}! 🥰`,
      { parse_mode: 'Markdown' }
    );
  } catch (err) {
    clearInterval(typingInterval);
    console.error('❌ Lỗi khi học kiến thức mới:', err);
    const added = memoryStore.addMemory(knowledge, 'Kiến thức Sếp dạy');
    resetAllChatSessions();
    historyStore.appendChatTurn(sessionKey, 'user', `[Dạy kiến thức]: ${knowledge}`);
    historyStore.appendChatTurn(sessionKey, 'model', `🧠 Dạ, Tiểu Cường đã ghi nhận vào sổ tay mục #${added.id}: "${added.content}"`);
    return await ctx.reply(
      `🧠 **Dạ, Tiểu Cường đã ghi nhận vào sổ tay rồi ạ!**\n\n📌 **Mục #${added.id}:** "${added.content}"`,
      { parse_mode: 'Markdown' }
    );
  }
}

// 1. Lệnh /start
bot.command('start', async (ctx) => {
  const sessionKey = getSessionKey(ctx);
  const senderIdentity = getSenderIdentity(ctx);
  getOrCreateChatSession(sessionKey, senderIdentity.title);

  const welcomeMessage = `👋 **Dạ, Osin Tiểu Cường xin kính chào ${senderIdentity.title}!** 🙇‍♂️

Em là trợ lý ảo AI cao cấp chạy bằng công nghệ **Google Gemini Agent**, đã được nâng cấp kiến trúc **TÁC NHÂN TỰ CHỦ (NATIVE FUNCTION CALLING)** & **BỘ NHỚ THÔNG MINH BỀN VỮNG**!

🧠 **Em có thể học và nhớ lâu dài:**
• Mọi điều Sếp dặn sẽ được ghi vào **Sổ tay vĩnh viễn**, không bao giờ bị quên dù tắt máy hay khởi động lại.
• Tự động kiểm tra xung đột: nếu kiến thức mới va chạm với điều cũ, em sẽ hỏi lại Ba Mỡ ngay để tránh nhớ sai!
• Dạy em nhanh: Nhắn *"Ghi nhớ: [nội dung]"* hoặc dùng lệnh \`/learn [nội dung]\`.

⚙️ **Các lệnh chính:**
/sotay hoặc /memory - Xem lại toàn bộ điều em đã ghi nhớ
/learn [nội dung] - Dạy kiến thức mới (tự động chống xung đột)
/backup hoặc /export - Tải file sao lưu sổ tay về máy
/forget [mã số] - Xóa một điều đã ghi nhớ
/reset - Bắt đầu cuộc trò chuyện mới
/help - Xem hướng dẫn

Sếp cứ ra lệnh, Tiểu Cường sẽ phục vụ chu đáo ngay ạ! ✨`;

  await ctx.reply(welcomeMessage, { parse_mode: 'Markdown' });
});

// 2. Lệnh /sotay hoặc /memory
bot.command(['sotay', 'memory'], async (ctx) => {
  const text = memoryStore.formatMemoriesForUser();
  await sendLongMessage(ctx, text);
});

// 3. Lệnh /learn hoặc /ghinho
bot.command(['learn', 'ghinho'], async (ctx) => {
  const content = ctx.match;
  if (!content || content.trim().length === 0) {
    return await ctx.reply('⚠️ Sếp ơi, Sếp hãy nhắn theo cú pháp: `/learn [nội dung cần dạy]` nhé!\nVí dụ: `/learn Sếp Mỡ thích nghe nhạc Ru con khi ngủ`', { parse_mode: 'Markdown' });
  }

  const sessionKey = getSessionKey(ctx);
  const userName = ctx.from.first_name || 'Sếp';
  await handleTeachKnowledge(ctx, sessionKey, userName, content.trim());
});

// 4. Lệnh /thaythe
bot.command('thaythe', async (ctx) => {
  const sessionKey = getSessionKey(ctx);
  if (!pendingConflicts.has(sessionKey)) return await ctx.reply('Dạ hiện tại không có xung đột nào đang chờ xử lý ạ!');
  const pending = pendingConflicts.get(sessionKey);
  const updated = memoryStore.updateMemory(pending.conflictId, pending.newKnowledge, pending.topic);
  pendingConflicts.delete(sessionKey);
  resetAllChatSessions();
  historyStore.appendChatTurn(sessionKey, 'user', 'Thay thế điều cũ bằng điều mới');
  historyStore.appendChatTurn(sessionKey, 'model', `Đã thay thế thành công mục #${pending.conflictId}: "${updated.content}"`);
  await ctx.reply(`✅ **Dạ, Tiểu Cường đã THAY THẾ thành công mục #${pending.conflictId}!**\n\n📌 **Nội dung mới:** "${updated.content}"\n\nSổ tay đã được làm mới chuẩn chỉnh rồi nha Ba Mỡ! 🥰`, { parse_mode: 'Markdown' });
});

// 5. Lệnh /giucahai
bot.command('giucahai', async (ctx) => {
  const sessionKey = getSessionKey(ctx);
  if (!pendingConflicts.has(sessionKey)) return await ctx.reply('Dạ hiện tại không có xung đột nào đang chờ xử lý ạ!');
  const pending = pendingConflicts.get(sessionKey);
  const added = memoryStore.addMemory(pending.newKnowledge, pending.topic);
  pendingConflicts.delete(sessionKey);
  resetAllChatSessions();
  historyStore.appendChatTurn(sessionKey, 'user', 'Giữ cả hai điều');
  historyStore.appendChatTurn(sessionKey, 'model', `Đã lưu thêm mục mới #${added.id}: "${added.content}"`);
  await ctx.reply(`✅ **Dạ, Tiểu Cường đã lưu thêm thành mục mới #${added.id} [${added.topic}] song song với mục cũ ạ!**`, { parse_mode: 'Markdown' });
});

// 6. Lệnh /huy
bot.command('huy', async (ctx) => {
  const sessionKey = getSessionKey(ctx);
  if (pendingConflicts.has(sessionKey)) {
    const pending = pendingConflicts.get(sessionKey);
    pendingConflicts.delete(sessionKey);
    await ctx.reply(`👌 Dạ, Tiểu Cường đã hủy yêu cầu cập nhật. Điều cũ (#${pending.conflictId}) vẫn được giữ nguyên vẹn 100% ạ!`);
  } else {
    await ctx.reply('Dạ hiện tại không có thao tác nào cần hủy ạ!');
  }
});

// 7. Lệnh /backup hoặc /export
bot.command(['backup', 'export'], async (ctx) => {
  const filePath = memoryStore.getPrimaryMemoryFile();
  if (!filePath) {
    return await ctx.reply('⚠️ Chưa có dữ liệu memory.json để backup Sếp ơi!');
  }
  await ctx.reply('📦 **Dạ, Tiểu Cường gửi ngay file sao lưu Sổ tay kiến thức (memory.json) cho Ba Mỡ cất giữ an toàn đây ạ:**', { parse_mode: 'Markdown' });
  await ctx.replyWithDocument(new InputFile(filePath, 'memory.json'));
});

// 8. Lệnh /forget
bot.command('forget', async (ctx) => {
  const id = ctx.match;
  if (!id || isNaN(id)) {
    return await ctx.reply('⚠️ Sếp vui lòng chỉ định mã số cần xóa, ví dụ: `/forget 2` (Gõ /sotay để xem danh sách mã số nhé).', { parse_mode: 'Markdown' });
  }

  const ok = memoryStore.deleteMemory(id);
  if (ok) {
    resetAllChatSessions();
    await ctx.reply(`🗑️ Dạ, Tiểu Cường đã xóa mục #${id} khỏi sổ tay ghi nhớ rồi ạ!`);
  } else {
    await ctx.reply(`❌ Không tìm thấy mục mang mã số #${id} trong sổ tay Sếp ơi!`);
  }
});

// 9. Lệnh /reset hoặc /new
bot.command(['reset', 'new'], async (ctx) => {
  const sessionKey = getSessionKey(ctx);
  historyStore.clearSessionHistory(sessionKey);
  resetChatSession(sessionKey);
  await ctx.reply('🧹 Dạ, Tiểu Cường đã dọn dẹp sạch cuộc trò chuyện ngắn hạn cũ! Nhưng các kiến thức trong **Sổ tay vĩnh viễn** thì em vẫn nhớ 100% nha Sếp. Sếp muốn bảo em làm gì tiếp theo đây ạ? 🤩');
});

// 9.0 Lệnh /baocao: gửi ngay báo cáo sức khỏe bé (cùng nội dung báo cáo sáng 6h)
bot.command('baocao', async (ctx) => {
  if (!babyApp.isEnabled()) {
    await ctx.reply('⚠️ Chưa nối app chăm sóc bé nên chưa có số liệu để báo cáo.');
    return;
  }
  try {
    await ctx.reply('⏳ Em đang tổng hợp số liệu, Ba Mẹ đợi em chút nhé...');
    const text = await dailyReport.buildReportNow();
    await ctx.reply(text);
  } catch (e) {
    console.warn('⚠️ [/baocao] Lỗi:', e.message);
    await ctx.reply('⚠️ Em chưa đọc được số liệu từ app, Ba Mẹ thử lại sau nhé.');
  }
});

// 9.1 Lệnh /nhacbu: bật/tắt tự nhắc khi tới cữ bú tiếp theo (giờ dự kiến lấy từ app chăm sóc bé)
bot.command('nhacbu', async (ctx) => {
  const arg = (ctx.match || '').trim().toLowerCase();
  const chatId = ctx.chat.id;
  if (['bat', 'bật', 'on'].includes(arg)) feedReminder.setChatEnabled(chatId, true);
  else if (['tat', 'tắt', 'off'].includes(arg)) feedReminder.setChatEnabled(chatId, false);
  const on = feedReminder.isChatEnabled(chatId);
  let nextText = '';
  try {
    const next = babyApp.isEnabled() ? babyApp.computeNextFeed(await babyApp.fetchAppData()) : null;
    if (next) nextText = `\n⏰ Cữ tới dự kiến: ${babyApp.vnTime(next.minTime)} – ${babyApp.vnTime(next.maxTime)} (cữ trước ${babyApp.vnTime(next.last.timestamp)}).`;
  } catch (e) { nextText = '\n⚠️ Chưa đọc được app chăm sóc bé.'; }
  await ctx.reply(
    `🍼 Nhắc cữ bú ở cuộc trò chuyện này: ${on ? 'ĐANG BẬT ✅' : 'ĐANG TẮT'}${nextText}\n` +
    `Gõ /nhacbu bat để bật, /nhacbu tat để tắt.\n` +
    `Mã cuộc trò chuyện: ${chatId} (đặt vào biến FEED_REMINDER_CHAT_ID trên Render để nhắc không bị mất khi bot khởi động lại).`
  );
});

// 10. Lệnh /help
bot.command('help', async (ctx) => {
  const helpText = `📖 **HƯỚNG DẪN SỬ DỤNG OSIN TIỂU CƯỜNG:**

1. **Dạy học cho Bot (Bộ nhớ thông minh chống xung đột):**
   • Nhắn: *Ghi nhớ: [điều cần nhớ]*
   • Hoặc dùng lệnh: \`/learn [nội dung]\`
   • Nếu kiến thức mới mâu thuẫn với điều cũ, bot sẽ lập tức hỏi lại Ba Mỡ để chọn *Thay thế* hay *Giữ cả hai*.
   • Xem những gì bot đã nhớ: \`/sotay\`
   • Tải file sao lưu về máy: \`/backup\`
   • Xóa điều đã nhớ: \`/forget [mã số]\`
   • Xem danh sách nhóm bot tham gia: \`/groups\` hoặc \`/nhom\`

2. **Soi link mua hàng & Tra giá tự động (Agentic Tools):**
   • Cứ gửi link Shopee, Con Cưng, KidsPlaza hoặc hỏi giá bất kỳ, bot tự động kích hoạt Tool đọc web và cào giá chuẩn đét!
   • Hỏi tỷ giá ngoại tệ USD, EUR, JPY -> bot tự gọi Tool lấy tỷ giá thời gian thực từ ngân hàng.

3. **Gửi hình ảnh (Multimodal):**
   • Gửi 1 tấm ảnh kèm chú thích (caption), em sẽ soi kỹ và trả lời chi tiết.

4. **Trò chuyện & Chăm sóc Sếp Mỡ:**
   • Cứ hỏi đáp tự nhiên, bot tự nhớ ngữ cảnh và áp dụng quy tắc đã học.
   • Hỏi số liệu thật trong app: "hôm nay bé bú bao nhiêu", "mũi tiêm nào sắp tới"...
   • Tự nhắc khi tới cữ bú (giờ dự kiến theo app): \`/nhacbu bat\` / \`/nhacbu tat\`
   • Báo cáo sức khỏe bé ngay (số cữ, lượng sữa, tăng cân theo tuổi): \`/baocao\`

Chúc Ba Mẹ có những trải nghiệm thật tuyệt vời! 🚀`;
  await ctx.reply(helpText, { parse_mode: 'Markdown' });
});

// 10.1 Lệnh /groups hoặc /nhom: Xem danh sách các nhóm bot đang tham gia
bot.command(['groups', 'nhom'], async (ctx) => {
  const groups = getKnownGroupsList();
  if (groups.length === 0) {
    return await ctx.reply('📭 Hiện tại Tiểu Cường chưa ghi nhận nhóm nào trong danh bạ. Ba Mỡ hãy thêm em vào nhóm gia đình và nhắn 1 câu để em đồng bộ nhé!');
  }
  let msg = '👥 **DANH SÁCH NHÓM TELEGRAM TIỂU CƯỜNG ĐANG TÚC TRỰC:**\n\n';
  for (const g of groups) {
    let count = g.memberCount;
    if (typeof bot.api.getChatMemberCount === 'function') {
      try {
        count = await bot.api.getChatMemberCount(g.id);
      } catch (e) {}
    }
    msg += `• **${g.title}** (ID: \`${g.id}\`): ${count ? `${count} thành viên` : 'Đang hoạt động'}\n`;
  }
  await ctx.reply(msg, { parse_mode: 'Markdown' });
});

// Lắng nghe sự kiện thêm/gỡ bot khỏi nhóm (Telegram my_chat_member update)
bot.on('my_chat_member', async (ctx) => {
  try {
    const chat = ctx.myChatMember.chat;
    const newStatus = ctx.myChatMember.new_chat_member.status;
    console.log(`📢 [Event my_chat_member] Nhóm "${chat.title}" (${chat.id}) - Trạng thái: ${newStatus}`);
    if (chat.type === 'group' || chat.type === 'supergroup') {
      if (newStatus === 'member' || newStatus === 'administrator') {
        let count = null;
        try {
          count = await ctx.getChatMemberCount();
        } catch (e) {}
        trackGroup(chat, count);
      } else if (newStatus === 'left' || newStatus === 'kicked') {
        removeKnownGroup(chat.id);
      }
    }
  } catch (err) {
    console.warn('⚠️ Lỗi xử lý my_chat_member:', err.message);
  }
});

// 11. Xử lý tin nhắn hình ảnh
bot.on(':photo', async (ctx) => {
  const isGroup = ctx.chat.type === 'group' || ctx.chat.type === 'supergroup';
  const botUsername = ctx.me.username;

  // Tự động ghi nhận nhóm vào danh bạ (kể cả khi chưa tag bot)
  if (isGroup) {
    trackGroup(ctx.chat);
  }

  const caption = ctx.message.caption || '';
  const isMentioned = caption.toLowerCase().includes(`@${botUsername.toLowerCase()}`);
  const isReplyToBot = ctx.message.reply_to_message?.from?.id === ctx.me.id;

  // Trong nhóm: Bắt buộc phải tag @bot hoặc reply tin nhắn của bot. Nếu không, im lặng 100%
  if (isGroup && !isMentioned && !isReplyToBot) {
    return;
  }

  const sessionKey = getSessionKey(ctx);
  const senderIdentity = getSenderIdentity(ctx);
  const cleanCaption = caption.replace(new RegExp(`@${botUsername}`, 'gi'), '').trim();

  let memberCount = null;
  if (isGroup && typeof ctx.getChatMemberCount === 'function') {
    memberCount = await ctx.getChatMemberCount().catch(() => null);
    if (memberCount) trackGroup(ctx.chat, memberCount);
  }

  const knownGroups = getKnownGroupsList();
  let groupsOverview = '';
  if (knownGroups.length > 0) {
    const listStr = knownGroups.map(g => `"${g.title}" (ID: ${g.id}${g.memberCount ? `, ${g.memberCount} thành viên` : ''})`).join(', ');
    groupsOverview = `\n[Danh bạ các nhóm Telegram Tiểu Cường đang túc trực: ${listStr}]`;
  }

  const telegramContext = {
    isGroup,
    chatType: ctx.chat.type,
    chatTitle: ctx.chat.title || 'Chat riêng 1-1',
    chatId: ctx.chat.id,
    memberCount: memberCount,
    sender: senderIdentity,
    knownGroups,
    botApi: bot.api,
    ctx
  };

  let typingInterval = setInterval(() => {
    ctx.replyWithChatAction('typing').catch(() => {});
  }, 4000);
  await ctx.replyWithChatAction('typing').catch(() => {});

  try {
    const file = await ctx.getFile();
    const fileUrl = `https://api.telegram.org/file/bot${config.TELEGRAM_BOT_TOKEN}/${file.file_path}`;

    const response = await fetch(fileUrl, { agent: config.customAgent });
    const buffer = await response.buffer();
    const base64Data = buffer.toString('base64');

    const displayName = isGroup ? `Gia đình Sếp Mỡ (${ctx.chat.title || 'Nhóm'})` : senderIdentity.title;
    const quotePrefix = extractQuotedMessage(ctx);

    const spaceInfo = isGroup
      ? `[Không gian: Nhóm Telegram "${ctx.chat.title}" (${memberCount ? `${memberCount} thành viên` : 'không rõ số thành viên'})]${groupsOverview}`
      : `[Không gian: Trò chuyện riêng 1-1 với ${senderIdentity.title}]${groupsOverview}`;
    const senderTag = `[Người gửi: ${senderIdentity.title}${ctx.from.username ? ` (@${ctx.from.username})` : ''}]`;

    // Xây dựng prompt: TUYỆT ĐỐI KHÔNG tự tiện gán lệnh phân tích chi tiết nếu người dùng không yêu cầu!
    let senderPrompt;
    if (cleanCaption) {
      senderPrompt = `${spaceInfo}\n${senderTag}: Gửi 1 ảnh kèm yêu cầu: ${cleanCaption}`;
    } else {
      senderPrompt = `${spaceInfo}\n${senderTag}: Vừa gửi 1 bức ảnh (KHÔNG CÓ YÊU CẦU PHÂN TÍCH CHI TIẾT)`;
    }

    const finalPhotoPrompt = `${quotePrefix}${senderPrompt}`;

    const replyText = await askGeminiAgent(sessionKey, displayName, finalPhotoPrompt, base64Data, telegramContext);

    clearInterval(typingInterval);

    // Lưu vào lịch sử đĩa cứng
    historyStore.appendChatTurn(sessionKey, 'user', `${senderTag}: ${cleanCaption ? `Gửi 1 ảnh kèm yêu cầu: ${cleanCaption}` : 'Vừa gửi 1 bức ảnh'} [Kèm 1 hình ảnh]`);
    historyStore.appendChatTurn(sessionKey, 'model', replyText);

    await sendLongMessage(ctx, replyText);
    await sendProductPhotos(ctx, telegramContext.outgoingImages);

  } catch (err) {
    clearInterval(typingInterval);
    console.error('❌ Lỗi xử lý hình ảnh:', err.message);
    await ctx.reply(`Dạ ${senderIdentity.shortName || 'Ba Mỡ'} ơi, em gặp chút trục trặc khi tải ảnh từ máy chủ Telegram rồi ạ, gửi lại giúp em nhé! 🙇‍♂️`);
  }
});

// 12. Xử lý tin nhắn văn bản thông thường
bot.on('message:text', async (ctx) => {
  const text = ctx.message.text;
  if (!text || text.startsWith('/')) return;

  const isGroup = ctx.chat.type === 'group' || ctx.chat.type === 'supergroup';
  const botUsername = ctx.me.username;

  // Tự động ghi nhận nhóm vào danh bạ (kể cả khi chưa tag bot)
  if (isGroup) {
    trackGroup(ctx.chat);
  }

  const isMentioned = text.toLowerCase().includes(`@${botUsername.toLowerCase()}`);
  const isReplyToBot = ctx.message.reply_to_message?.from?.id === ctx.me.id;

  if (isGroup && !isMentioned && !isReplyToBot) {
    return;
  }

  const cleanText = text.replace(new RegExp(`@${botUsername}`, 'gi'), '').trim();
  if (!cleanText) return;

  const sessionKey = getSessionKey(ctx);
  const senderIdentity = getSenderIdentity(ctx);

  let memberCount = null;
  if (isGroup && typeof ctx.getChatMemberCount === 'function') {
    memberCount = await ctx.getChatMemberCount().catch(() => null);
    if (memberCount) trackGroup(ctx.chat, memberCount);
  }

  const knownGroups = getKnownGroupsList();
  let groupsOverview = '';
  if (knownGroups.length > 0) {
    const listStr = knownGroups.map(g => `"${g.title}" (ID: ${g.id}${g.memberCount ? `, ${g.memberCount} thành viên` : ''})`).join(', ');
    groupsOverview = `\n[Danh bạ các nhóm Telegram Tiểu Cường đang túc trực: ${listStr}]`;
  }

  const telegramContext = {
    isGroup,
    chatType: ctx.chat.type,
    chatTitle: ctx.chat.title || 'Chat riêng 1-1',
    chatId: ctx.chat.id,
    memberCount: memberCount,
    sender: senderIdentity,
    knownGroups,
    botApi: bot.api,
    ctx
  };

  console.log(`📩 [${new Date().toLocaleTimeString('vi-VN')}] Nhận tin từ ${senderIdentity.title} (${isGroup ? `Nhóm ${ctx.chat.title} [${memberCount} members]` : 'Chat riêng'}): "${cleanText}"`);

  // Xử lý xác nhận xung đột bộ nhớ
  if (pendingConflicts.has(sessionKey)) {
    const pending = pendingConflicts.get(sessionKey);
    const low = cleanText.toLowerCase();
    const bossCall = pending.bossCall || senderIdentity.shortName || 'Ba Mỡ';

    if (low === 'thay thế' || low === 'thay the' || low === 'đồng ý thay thế' || low === 'dong y thay the') {
      const updated = memoryStore.updateMemory(pending.conflictId, pending.newKnowledge, pending.topic);
      pendingConflicts.delete(sessionKey);
      resetAllChatSessions();
      return await ctx.reply(
        `✅ **Dạ, Tiểu Cường đã THAY THẾ thành công mục #${pending.conflictId}!**\n\n` +
        `📌 **Nội dung mới:** "${updated.content}"\n\n` +
        `Sổ tay đã được làm mới chuẩn xác theo lệnh của ${bossCall} rồi ạ! 🙇‍♂️`,
        { parse_mode: 'Markdown' }
      );
    }

    if (low === 'giữ cả hai' || low === 'giu ca hai' || low === 'lưu cả hai') {
      const added = memoryStore.addMemory(pending.newKnowledge, pending.topic);
      pendingConflicts.delete(sessionKey);
      resetAllChatSessions();
      return await ctx.reply(
        `✅ **Dạ, Tiểu Cường đã lưu thêm thành mục mới #${added.id} [${added.topic}]!**\n\n` +
        `📌 **Mục mới:** "${added.content}"\n` +
        `📌 **Mục cũ (#${pending.conflictId}):** Vẫn được giữ nguyên vẹn song song ạ!`,
        { parse_mode: 'Markdown' }
      );
    }

    if (low === 'hủy' || low === 'huy' || low === 'bỏ qua') {
      pendingConflicts.delete(sessionKey);
      return await ctx.reply(`👌 Dạ, Tiểu Cường đã hủy yêu cầu cập nhật. Điều cũ (#${pending.conflictId}) vẫn được giữ nguyên vẹn 100% ạ!`);
    }
  }

  // Tự động nhận diện lệnh dạy kiến thức
  const teachPatterns = [
    /^ghi nhớ\s*:\s*(.+)/i,
    /^nhớ nhé\s*:\s*(.+)/i,
    /^lưu ý\s*:\s*(.+)/i,
    /^học\s*:\s*(.+)/i,
    /^cẩm nang\s*:\s*(.+)/i,
    /^tiểu cường nhớ\s*:\s*(.+)/i
  ];

  for (const pattern of teachPatterns) {
    const match = cleanText.match(pattern);
    if (match && match[1]) {
      const knowledge = match[1].trim();
      return await handleTeachKnowledge(ctx, sessionKey, senderIdentity.title, knowledge);
    }
  }

  // Tự động nhận diện và lưu ngầm mốc cân nặng của Sếp Mỡ
  let autoLearnedNote = '';
  const weightMatch = cleanText.match(/(?:cân|nặng|kí|kg)\s*(?:được|là|tầm)?\s*(\d+(?:[.,]\d+)?)\s*(?:kg|kí|cân)/i);
  if (weightMatch) {
    const weightVal = weightMatch[1].replace(',', '.');
    if (parseFloat(weightVal) >= 3 && parseFloat(weightVal) <= 15) {
      const todayStr = new Date().toLocaleDateString('vi-VN');
      memoryStore.addMemory(`Mốc cân nặng Sếp Mỡ: ${weightVal} kg (Ghi nhận ngày ${todayStr})`, 'Thể trạng & Cân nặng Sếp Mỡ');
      autoLearnedNote = `\n\n💡 *(Tiểu Cường đã tự động ghi nhớ mốc cân nặng **${weightVal} kg** của Sếp Mỡ vào sổ tay theo dõi rồi nha Ba Mẹ!)*`;
    }
  }

  // Bóc tách nội dung trích dẫn (Quote Reader)
  const quotePrefix = extractQuotedMessage(ctx);
  const spaceInfo = isGroup
    ? `[Không gian: Nhóm Telegram "${ctx.chat.title}" (${memberCount ? `${memberCount} thành viên` : 'không rõ số lượng'})]${groupsOverview}`
    : `[Không gian: Trò chuyện riêng 1-1 với ${senderIdentity.title}]${groupsOverview}`;
  const senderTag = `[Người gửi: ${senderIdentity.title}${ctx.from.username ? ` (@${ctx.from.username})` : ''}]`;

  // Tự động nhận diện lệnh yêu cầu trả lời lại / nối tiếp ý câu trước
  const isReAnswerRequest = /(trả lời lại|nói lại|trả lời câu trên|sao không trả lời|chưa trả lời|trả lời câu trước|lại đi)/i.test(cleanText);
  let reAnswerInstruction = '';
  if (isReAnswerRequest) {
    const lastQuestion = historyStore.getLastUserQuestion(sessionKey);
    if (lastQuestion) {
      reAnswerInstruction = `\n[CHỈ THỊ ĐẶC BIỆT TỪ HỆ THỐNG]: Người dùng đang yêu cầu trả lời lại câu hỏi trước đó trong lịch sử hội thoại.\n[NỘI DUNG CÂU HỎI TRƯỚC ĐÓ CẦN TRẢ LỜI NGAY]: "${lastQuestion}"\n[LỜI NHẮN CỦA NGƯỜI DÙNG]: "${cleanText}"\n👉 YÊU CẦU BẮT BUỘC: Hãy đi thẳng vào việc trả lời chi tiết, thấu đáo và chuẩn xác câu hỏi trước đó ngay lập tức, tuyệt đối CẤM hỏi lại Ba Mỡ!\n`;
    }
  }

  const finalPromptForAI = `${quotePrefix}${spaceInfo}${reAnswerInstruction}\n${senderTag}: ${cleanText}`;

  let typingInterval = setInterval(() => {
    ctx.replyWithChatAction('typing').catch(() => {});
  }, 4000);
  await ctx.replyWithChatAction('typing').catch(() => {});

  try {
    console.log(`🤖 [Agent Dispatch] Đang gửi câu hỏi cho Gemini Agent (Phiên: ${sessionKey})...`);
    const displayName = isGroup ? `Gia đình Sếp Mỡ (${ctx.chat.title || 'Nhóm'})` : senderIdentity.title;

    const baseReply = await askGeminiAgent(sessionKey, displayName, finalPromptForAI, null, telegramContext);
    clearInterval(typingInterval);

    const replyText = `${baseReply}${autoLearnedNote}`;

    // Lưu vào lịch sử bản gọn: bỏ thông tin không gian/danh bạ nhóm lặp lại mỗi lượt, rút ngắn đoạn trích dẫn
    // để 20 lượt gần nhất giữ được nhiều nội dung hội thoại thật hơn
    const quoteForHistory = quotePrefix
      ? `${quotePrefix.trim().slice(0, 400)}${quotePrefix.trim().length > 400 ? '…' : ''}\n`
      : '';
    historyStore.appendChatTurn(sessionKey, 'user', `${quoteForHistory}${senderTag}: ${cleanText}`);
    historyStore.appendChatTurn(sessionKey, 'model', replyText);

    console.log(`✅ Agent phản hồi thành công (${replyText.length} ký tự). Đang gửi về Telegram...`);
    await sendLongMessage(ctx, replyText);
    await sendProductPhotos(ctx, telegramContext.outgoingImages);
    console.log(`📤 Đã gửi tin nhắn cho Sếp thành công!`);

  } catch (err) {
    clearInterval(typingInterval);
    console.error('❌ Lỗi xử lý tin nhắn:', err);

    if (err.message && (err.message.includes('429') || err.message.includes('quota'))) {
      await ctx.reply('Dạ Sếp ơi, Google đang tạm nghẽn một chút do nhiều người gọi quá (hạn mức tạm thời). Sếp đợi em khoảng 10-15 giây rồi nhắn lại nhé! 🙇‍♂️').catch(() => {});
    } else {
      resetChatSession(sessionKey);
      await ctx.reply('Dạ Sếp ơi, vừa có chút chập điện trong mạch não AI của em, em đã tự khởi động lại rồi. Sếp nhắn lại câu vừa rồi giúp em nhé! 🙏').catch(() => {});
    }
  }
});

// Bắt lỗi toàn cục của Bot để không bao giờ dừng đột ngột khi xử lý tin nhắn
bot.catch((err) => {
  console.error('⚠️ Lỗi Grammy Bot:', err.error || err);
});

// Xử lý đóng kết nối êm ái khi Render cập nhật phiên bản mới (Zero-Downtime Graceful Handover)
let isShuttingDown = false;
const gracefulShutdown = async (signal) => {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`🛑 [Graceful Shutdown] Nhận tín hiệu ${signal}. Đang đóng kết nối Telegram để bàn giao cho phiên bản mới...`);
  try {
    await bot.stop();
    console.log('✅ [Graceful Shutdown] Đã ngắt kết nối Telegram an toàn.');
  } catch (err) {
    console.warn('⚠️ Lỗi khi dừng bot:', err.message);
  }
  process.exit(0);
};

process.once('SIGINT', () => gracefulShutdown('SIGINT'));
process.once('SIGTERM', () => gracefulShutdown('SIGTERM'));

async function startBot(maxRetries = 10, retryDelayMs = 4000) {
  console.log('--------------------------------------------------');
  console.log('🤖 OSIN TIỂU CƯỜNG (@Osin_Tieu_Cuong_Bot) ĐANG KHỞI CHẠY...');
  console.log('🧠 KIẾN TRÚC AGENTIC AI (GEMINI NATIVE TOOLS): ĐÃ KÍCH HOẠT');
  console.log(`🌐 PORT HEALTH CHECK: ${config.PORT}`);
  console.log('--------------------------------------------------');

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      console.log(`🚀 [Telegram Bot] Đang kết nối Telegram API (Lần thử ${attempt}/${maxRetries})...`);
      await bot.start({
        drop_pending_updates: false,
        onStart: (botInfo) => {
          console.log(`✅ [Telegram Bot] @${botInfo.username} đã kết nối thành công 24/7!`);
          feedReminder.startFeedReminder(bot.api);
          dailyReport.startDailyReport(bot.api);
        }
      });
      break; // Bot dừng bình thường nếu có lệnh ngắt
    } catch (err) {
      const isConflict = err.error_code === 409 ||
        (err.message && (err.message.includes('409') || err.message.includes('Conflict') || err.message.includes('other getUpdates')));

      if (isConflict && attempt < maxRetries) {
        console.warn(`⚠️ [409 Conflict] Phiên bản cũ đang bàn giao kết nối Telegram. Đang đợi ${retryDelayMs / 1000}s để tiếp quản (Lần ${attempt}/${maxRetries})...`);
        await new Promise((res) => setTimeout(res, retryDelayMs));
      } else if (attempt < maxRetries) {
        console.warn(`⚠️ [Telegram Connect Error] ${err.message}. Đang thử lại sau ${retryDelayMs / 1000}s...`);
        await new Promise((res) => setTimeout(res, retryDelayMs));
      } else {
        console.error('❌ [Telegram Bot] Không thể kết nối Telegram sau nhiều lần thử:', err);
        process.exit(1);
      }
    }
  }
}

module.exports = {
  bot,
  startBot
};
