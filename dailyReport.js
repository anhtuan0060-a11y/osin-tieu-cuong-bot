// Báo cáo sáng 6h hàng ngày: đánh giá số liệu HÔM QUA (cữ bú, khoảng cách, lượng sữa, tã, cân nặng)
// theo tháng tuổi và cân nặng, rồi đưa khuyến nghị cho hôm nay.
// Gửi tới cùng nhóm đang bật nhắc cữ (/nhacbu bat hoặc FEED_REMINDER_CHAT_ID).
// Gửi bù trong khung 6h–10h nếu bot khởi động lại sau 6h; mỗi ngày chỉ gửi một lần.
const fs = require('fs');
const path = require('path');
const babyApp = require('./babyAppStore');
const feedReminder = require('./feedReminder');

const STATE_FILE = path.join(__dirname, 'daily_report.json');
const CHECK_EVERY_MS = 60 * 1000;
const SEND_FROM_HOUR = 6;
const SEND_UNTIL_HOUR = 10;
const ML_PER_KG_DAY = 150; // pediatric_sop.md của nhóm: cân nặng (kg) x 150ml/ngày, dưới 6 tháng

let botApi = null;
let timer = null;

function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { return {}; }
}
function saveState(state) {
  try { fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf8'); } catch (e) { console.warn('⚠️ [Báo cáo sáng] Lỗi ghi daily_report.json:', e.message); }
}

// Mốc tham chiếu theo tháng tuổi (làm tròn, theo khuyến nghị chung WHO/AAP)
function referenceFor(months) {
  if (months < 2) return { feeds: [8, 12], gapH: 4, gainG: [25, 35], wetMin: 6 };
  if (months < 4) return { feeds: [6, 8], gapH: 5, gainG: [15, 25], wetMin: 6 };
  if (months < 6) return { feeds: [5, 7], gapH: 5, gainG: [10, 20], wetMin: 6 };
  return { feeds: [4, 6], gapH: 6, gainG: [5, 15], wetMin: 4 };
}

const f1 = (n) => (Math.round(n * 10) / 10).toString();

// Hàm thuần: nhận dữ liệu app + mốc thời gian, trả về nội dung báo cáo (không gọi mạng)
function buildReport(data, now = Date.now()) {
  const yKey = babyApp.vnDayKey(now - 24 * 3600000);
  const birthKey = babyApp.parseLooseDate(data.profile?.birthDate) || '2026-07-13';
  const age = babyApp.ageText(birthKey, yKey);
  const months = age.months;
  const ref = referenceFor(months);
  const dayLabel = yKey.split('-').reverse().join('/');
  const name = data.profile?.nickname || 'Bé Mỡ';

  // Cữ bú: toàn bộ lịch sử để tính khoảng cách, chỉ lấy ngày hôm qua để đánh giá
  const feeds = (data.feedings || []).filter(f => f.timestamp).sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
  const dayFeeds = feeds.filter(f => babyApp.vnDayKey(f.timestamp) === yKey);
  const bottleMl = dayFeeds.filter(f => f.type === 'bottle').reduce((s, f) => s + (Number(f.bottleDetails?.amountMl) || 0), 0);
  const directBreast = dayFeeds.filter(f => f.type === 'breast').length;
  const gaps = [];
  feeds.forEach((f, i) => {
    if (i > 0 && babyApp.vnDayKey(f.timestamp) === yKey) gaps.push((new Date(f.timestamp) - new Date(feeds[i - 1].timestamp)) / 3600000);
  });
  const maxGap = gaps.length ? Math.max(...gaps) : null;
  const avgGap = gaps.length ? gaps.reduce((a, b) => a + b, 0) / gaps.length : null;

  // Tã
  const diapers = (data.diapers || []).filter(d => d.timestamp && babyApp.vnDayKey(d.timestamp) === yKey);
  const wet = diapers.filter(d => d.type === 'wet' || d.type === 'both').length;
  const dirty = diapers.filter(d => d.type === 'dirty' || d.type === 'both').length;

  // Cân nặng: lần cân gần nhất không sau hôm qua
  const weights = (data.growths || [])
    .map(g => ({ day: babyApp.parseLooseDate(g.date), kg: Number(g.weightKg) || 0 }))
    .filter(w => w.day && w.kg && w.day <= yKey)
    .sort((a, b) => a.day.localeCompare(b.day));
  const lastW = weights[weights.length - 1];
  const prevW = weights[weights.length - 2];

  const assess = [];
  const advice = [];

  // 1. Số cữ
  if (!dayFeeds.length) {
    assess.push('⚠️ Hôm qua chưa có cữ bú nào trong app');
    advice.push('Ghi đủ các cữ bú vào app để em đánh giá chính xác hơn');
  } else if (dayFeeds.length < ref.feeds[0]) {
    assess.push(`⚠️ Số cữ ${dayFeeds.length}, thấp hơn mốc ${ref.feeds[0]}–${ref.feeds[1]} cữ/ngày`);
    advice.push(`Hôm nay cho bú theo nhu cầu, mục tiêu khoảng ${ref.feeds[0]}–${ref.feeds[1]} cữ; nếu bé ngủ lâu thì đánh thức bé bú`);
  } else {
    assess.push(`✅ Số cữ ${dayFeeds.length}, trong mốc ${ref.feeds[0]}–${ref.feeds[1]} cữ/ngày`);
  }

  // 2. Khoảng cách giữa các cữ
  if (maxGap !== null) {
    if (maxGap > ref.gapH) {
      assess.push(`⚠️ Khoảng cách dài nhất ${f1(maxGap)} giờ (mốc tối đa ${ref.gapH} giờ), trung bình ${f1(avgGap)} giờ`);
      advice.push(`Không để bé đói quá ${ref.gapH} giờ giữa hai cữ; ban ngày chú ý cho bú đúng giờ hơn`);
    } else {
      assess.push(`✅ Khoảng cách trung bình ${f1(avgGap)} giờ, dài nhất ${f1(maxGap)} giờ`);
    }
  }

  // 3. Lượng sữa theo cân nặng (chỉ đánh giá khi là bình, dưới 6 tháng, và không có bú mẹ trực tiếp)
  const kg = lastW?.kg;
  if (months < 6 && kg) {
    if (directBreast > 0) {
      assess.push(`ℹ️ Có ${directBreast} lần bú mẹ trực tiếp nên không đo đủ lượng sữa; theo dõi qua cân nặng`);
    } else if (bottleMl > 0) {
      const perKg = bottleMl / kg;
      const target = ML_PER_KG_DAY;
      if (perKg < target * 0.8) {
        assess.push(`⚠️ Tổng bình ${bottleMl}ml ≈ ${Math.round(perKg)}ml/kg, thấp hơn mức ${target}ml/kg/ngày`);
        advice.push(`Lượng sữa khuyến nghị khoảng ${Math.round(kg * target)}ml/ngày (${kg}kg x ${target}ml), chia 5–6 cữ; nếu bé không chịu bú thì hỏi bác sĩ`);
      } else if (perKg > target * 1.2) {
        assess.push(`⚠️ Tổng bình ${bottleMl}ml ≈ ${Math.round(perKg)}ml/kg, cao hơn mức ${target}ml/kg/ngày`);
        advice.push('Không ép bé bú hết bình; để bé tự dừng khi no');
      } else {
        assess.push(`✅ Tổng bình ${bottleMl}ml ≈ ${Math.round(perKg)}ml/kg, gần mức ${target}ml/kg/ngày`);
      }
    } else {
      assess.push('⚠️ Chưa ghi lượng sữa bình hôm qua');
      advice.push('Ghi lượng sữa mỗi cữ vào app để đánh giá chính xác');
    }
  }

  // 4. Tã ướt (dấu hiệu đủ nước)
  if (diapers.length === 0) {
    assess.push('ℹ️ Chưa ghi tã hôm qua');
  } else if (wet < ref.wetMin) {
    assess.push(`⚠️ Tã ướt ${wet} lần, thấp hơn mức ${ref.wetMin} lần/ngày (có thể do chưa ghi đủ)`);
    advice.push('Theo dõi số lần đi tiểu. Nếu bé đi tiểu ít, miệng khô, lừ đừ hoặc không tiểu trong 6–8 giờ thì đưa bé đi khám ngay');
  } else {
    assess.push(`✅ Tã ướt ${wet} lần, đủ nước`);
  }

  // 5. Tăng cân
  if (!lastW) {
    assess.push('⚠️ Chưa có số cân nặng nào trong app');
    advice.push('Cân bé theo lịch khám và ghi vào app để theo dõi tăng cân');
  } else if (!prevW) {
    assess.push(`ℹ️ Cân gần nhất ${lastW.kg}kg (${dayLabelOf(lastW.day)}); mới có 1 lần cân nên chưa đánh giá tốc độ tăng`);
  } else {
    const days = (Date.parse(lastW.day) - Date.parse(prevW.day)) / 86400000;
    if (days >= 3) {
      const gain = ((lastW.kg - prevW.kg) * 1000) / days;
      const [lo, hi] = ref.gainG;
      if (gain < lo) {
        assess.push(`⚠️ Tăng khoảng ${Math.round(gain)}g/ngày (mốc ${lo}–${hi}g/ngày), tăng chậm`);
        advice.push('Đưa bé đi khám để bác sĩ đánh giá tăng cân; không tự ý giảm cữ hay pha loãng sữa');
      } else if (gain > hi * 2) {
        assess.push(`⚠️ Tăng khoảng ${Math.round(gain)}g/ngày, nhanh hơn mốc ${lo}–${hi}g/ngày`);
        advice.push('Không ép bé bú thêm; hỏi bác sĩ ở lần khám tới');
      } else {
        assess.push(`✅ Tăng khoảng ${Math.round(gain)}g/ngày (mốc ${lo}–${hi}g/ngày)`);
      }
    } else {
      assess.push('ℹ️ Hai lần cân cách nhau dưới 3 ngày nên chưa đánh giá tốc độ tăng');
    }
  }

  if (!advice.length) advice.push('Tiếp tục cho bú theo nhu cầu và giữ thói quen ghi chép vào app');

  const lines = [
    `📋 BÁO CÁO SÁNG – ${name}, ngày ${dayLabel}`,
    `Bé ${age.text}${lastW ? `, cân gần nhất ${lastW.kg}kg (${dayLabelOf(lastW.day)})` : ''}.`,
    '',
    '📊 Số liệu hôm qua',
    `- Cữ bú: ${dayFeeds.length} cữ · bình: ${bottleMl}ml${directBreast ? ` · bú mẹ trực tiếp: ${directBreast} lần` : ''}`,
    `- Tã: ${wet} ướt, ${dirty} ị`,
    '',
    '🩺 Đánh giá theo tuổi và cân nặng',
    ...assess.map(a => `- ${a}`),
    '',
    '💡 Khuyến nghị hôm nay',
    ...advice.map(a => `- ${a}`),
    '',
    '📚 Căn cứ: lượng sữa 150ml/kg/ngày và 5–6 cữ theo pediatric_sop của nhóm; số cữ, khoảng cách và tốc độ tăng cân theo khuyến nghị WHO/AAP (làm tròn). Đây là gợi ý theo dõi, không thay thế khám bác sĩ.',
    '🚨 Đưa bé đi khám ngay nếu: bỏ bú, lừ đừ hoặc khó đánh thức, khó thở, co giật, sốt cao, nôn nhiều, hoặc không đi tiểu trong 6–8 giờ.'
  ];
  return lines.join('\n');
}

function dayLabelOf(key) {
  return key.split('-').reverse().join('/');
}

async function check() {
  if (!botApi) return;
  const now = Date.now();
  const hour = parseInt(babyApp.vnTime(now).slice(0, 2), 10);
  if (hour < SEND_FROM_HOUR || hour >= SEND_UNTIL_HOUR) return;
  const today = babyApp.vnDayKey(now);
  const state = loadState();
  if (state.lastSentDay === today) return;
  const chats = feedReminder.targetChats();
  if (!chats.length) return;

  let data;
  try { data = await babyApp.fetchAppData(true); } catch { return; } // lỗi thì thử lại phút sau
  const text = buildReport(data, now);

  state.lastSentDay = today;
  saveState(state);
  for (const chatId of chats) {
    try {
      await botApi.sendMessage(chatId, text);
      console.log(`📋 [Báo cáo sáng] Đã gửi báo cáo ngày ${today} tới ${chatId}.`);
    } catch (e) {
      console.warn(`⚠️ [Báo cáo sáng] Gửi tới ${chatId} lỗi: ${e.message}`);
    }
  }
}

function startDailyReport(api) {
  botApi = api;
  if (!babyApp.isEnabled()) {
    console.log('ℹ️ [Báo cáo sáng] Chưa nối app chăm sóc bé, tắt báo cáo 6h.');
    return;
  }
  if (timer) clearInterval(timer);
  timer = setInterval(() => check().catch(e => console.warn('⚠️ [Báo cáo sáng] Lỗi:', e.message)), CHECK_EVERY_MS);
  console.log(`📋 [Báo cáo sáng] Đã bật: gửi lúc ${SEND_FROM_HOUR}h (VN) mỗi ngày.`);
}

// Dùng cho lệnh /baocao: tải lại dữ liệu mới nhất rồi dựng báo cáo ngay
async function buildReportNow() {
  const data = await babyApp.fetchAppData(true);
  return buildReport(data);
}

module.exports = { startDailyReport, buildReport, buildReportNow, check };
