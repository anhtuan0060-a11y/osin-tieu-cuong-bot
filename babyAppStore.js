// Đọc dữ liệu thật của bé Mỡ từ app chăm sóc bé (Google Sheets qua Apps Script Web App).
// CHỈ ĐỌC. Khi làm phần ghi: chỉ gửi feedings/sleeps/diapers/growths/expenses,
// TUYỆT ĐỐI không gửi profile/vaccines (Apps Script xoá sạch rồi ghi lại 2 sheet này).
const SHEET_URL = (process.env.BABY_APP_SHEET_URL || '').trim();
const CACHE_MS = 3 * 60 * 1000;
const VN_OFFSET_MS = 7 * 60 * 60 * 1000;

let cache = null; // { at, data }
let inflight = null;
let loadState = { stale: false, error: null }; // lần tải gần nhất có lỗi hay không

function isEnabled() {
  return /^https:\/\/script\.google\.com\//.test(SHEET_URL);
}

async function fetchAppData(force = false) {
  if (!isEnabled()) throw new Error('Chưa cấu hình BABY_APP_SHEET_URL.');
  if (!force && cache && Date.now() - cache.at < CACHE_MS) return cache.data;
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const res = await fetch(SHEET_URL, { redirect: 'follow', signal: AbortSignal.timeout(25000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = JSON.parse(await res.text());
      if (json.status !== 'success' || !json.data) throw new Error(json.message || 'Phản hồi không hợp lệ');
      cache = { at: Date.now(), data: json.data };
      loadState = { stale: false, error: null };
      console.log(`👶 [App bé] Đã tải dữ liệu: ${(json.data.feedings || []).length} cữ bú, ${(json.data.sleeps || []).length} giấc ngủ, ${(json.data.diapers || []).length} lần thay tã.`);
      return json.data;
    } catch (err) {
      if (cache) {
        loadState = { stale: true, error: err.message };
        console.warn(`⚠️ [App bé] Lỗi tải (${err.message}), dùng dữ liệu tải lúc ${new Date(cache.at).toISOString()}.`);
        return cache.data;
      }
      throw err;
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

// ---- Xử lý ngày giờ theo giờ Việt Nam ----
const vn = (d) => new Date(new Date(d).getTime() + VN_OFFSET_MS);
const pad = (n) => String(n).padStart(2, '0');
const vnDayKey = (d) => { const x = vn(d); return `${x.getUTCFullYear()}-${pad(x.getUTCMonth() + 1)}-${pad(x.getUTCDate())}`; };
const vnTime = (d) => { const x = vn(d); return `${pad(x.getUTCHours())}:${pad(x.getUTCMinutes())}`; };
const dayLabel = (key) => { const [y, m, d] = key.split('-'); return `${d}/${m}/${y}`; };

const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
// Sheet trả ngày dạng "Mon Jul 13" (mất năm) hoặc ISO / YYYY-MM-DD. Mất năm thì lấy năm gần nhất không vượt quá hôm nay.
function parseLooseDate(value) {
  if (!value) return null;
  const s = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const m = s.match(/([A-Za-z]{3})\s+(\d{1,2})(?:\s+(\d{4}))?/);
  if (m && MONTHS[m[1].toLowerCase()] !== undefined) {
    const month = MONTHS[m[1].toLowerCase()];
    const day = Number(m[2]);
    const today = vn(Date.now());
    let year = m[3] ? Number(m[3]) : today.getUTCFullYear();
    if (!m[3] && Date.UTC(year, month, day) > Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate())) year -= 1;
    return `${year}-${pad(month + 1)}-${pad(day)}`;
  }
  const d = new Date(s);
  return isNaN(d) ? null : vnDayKey(d);
}

function ageText(birthKey, atKey) {
  if (!birthKey) return '';
  const [by, bm, bd] = birthKey.split('-').map(Number);
  const [ty, tm, td] = atKey.split('-').map(Number);
  let months = (ty - by) * 12 + (tm - bm);
  let days = td - bd;
  if (days < 0) { months -= 1; days += new Date(Date.UTC(ty, tm - 1, 0)).getUTCDate(); }
  const totalDays = Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(by, bm - 1, bd)) / 86400000);
  return { months, days, totalDays, text: `${months} tháng ${days} ngày (${totalDays} ngày tuổi)` };
}

const fmtMin = (m) => (m >= 60 ? `${Math.floor(m / 60)}g${pad(m % 60)}` : `${m} phút`);
const agoText = (iso) => {
  const mins = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  return mins < 60 ? `${mins} phút trước` : `${Math.floor(mins / 60)} giờ ${mins % 60} phút trước`;
};

function lastDayKeys(n) {
  const keys = [];
  for (let i = 0; i < n; i++) keys.push(vnDayKey(Date.now() - i * 86400000));
  return keys;
}

function feedLine(f) {
  if (f.type === 'bottle') {
    const kind = f.bottleDetails?.milkType === 'breast_milk' ? 'sữa mẹ' : 'sữa công thức';
    return `${vnTime(f.timestamp)} bình ${f.bottleDetails?.amountMl || '?'}ml ${kind}`;
  }
  if (f.type === 'breast') {
    const l = Math.round((f.breastDetails?.leftSeconds || 0) / 60);
    const r = Math.round((f.breastDetails?.rightSeconds || 0) / 60);
    return `${vnTime(f.timestamp)} bú mẹ (trái ${l}p, phải ${r}p)`;
  }
  if (f.type === 'solid') return `${vnTime(f.timestamp)} ăn dặm ${f.solidDetails?.foodName || ''} ${f.solidDetails?.amount || ''}`.trim();
  return `${vnTime(f.timestamp)} ${f.note || f.type}`;
}

// Giờ cữ bú tới dự kiến: CÙNG công thức với app (FeedingTab.tsx) – giãn cách tiêu hóa theo tuổi và loại sữa cữ trước
function computeNextFeed(data) {
  const last = (data.feedings || []).filter(f => f.timestamp).sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp))[0];
  if (!last) return null;
  const birthKey = parseLooseDate(data.profile?.birthDate) || '2026-07-13';
  const age = ageText(birthKey, vnDayKey(Date.now()));
  const isFormula = last.type === 'bottle' && last.bottleDetails?.milkType === 'formula';
  let minH = isFormula ? 3.5 : 3.0;
  let maxH = isFormula ? 4.0 : 3.5;
  if (age.months < 2) { minH = 2.0; maxH = 2.5; }
  else if (age.months < 4) { minH = isFormula ? 3.0 : 2.5; maxH = isFormula ? 3.5 : 3.0; }
  let recMin = 150, recMax = 170;
  if (age.months < 2) { recMin = 90; recMax = 120; }
  else if (age.months < 4) { recMin = 120; recMax = 150; }
  else if (age.months >= 6) { recMin = 180; recMax = 200; }
  const lastMs = new Date(last.timestamp).getTime();
  return {
    last, isFormula, minH, maxH, recMin, recMax,
    minTime: new Date(lastMs + minH * 3600000),
    maxTime: new Date(lastMs + maxH * 3600000),
    milkLabel: isFormula ? 'sữa công thức' : 'sữa mẹ',
    lastText: feedLine(last)
  };
}

function feedingSection(data, keys) {
  const feeds = (data.feedings || []).filter(f => f.timestamp).sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
  const out = ['## CỮ BÚ'];
  if (feeds[0]) out.push(`Cữ gần nhất: ${dayLabel(vnDayKey(feeds[0].timestamp))} ${feedLine(feeds[0])} (${agoText(feeds[0].timestamp)})`);
  const next = computeNextFeed(data);
  if (next) out.push(`Cữ tới dự kiến (theo app): ${vnTime(next.minTime)}–${vnTime(next.maxTime)} (giãn cách ${next.minH}–${next.maxH} giờ sau cữ ${next.milkLabel}); lượng khuyến nghị ${next.recMin}–${next.recMax}ml/cữ.`);
  for (const key of keys) {
    const day = feeds.filter(f => vnDayKey(f.timestamp) === key).reverse();
    const formula = day.filter(f => f.type === 'bottle' && f.bottleDetails?.milkType !== 'breast_milk').reduce((s, f) => s + (Number(f.bottleDetails?.amountMl) || 0), 0);
    const bm = day.filter(f => f.type === 'bottle' && f.bottleDetails?.milkType === 'breast_milk').reduce((s, f) => s + (Number(f.bottleDetails?.amountMl) || 0), 0);
    const breast = day.filter(f => f.type === 'breast').length;
    out.push(`- ${dayLabel(key)}${key === keys[0] ? ' (hôm nay, tính tới giờ)' : ''}: ${day.length} cữ, tổng bình ${formula + bm}ml (công thức ${formula}ml, sữa mẹ vắt ${bm}ml)${breast ? `, bú mẹ trực tiếp ${breast} lần` : ''}`);
    if (day.length) out.push(`  ${day.map(feedLine).join(' | ')}`);
  }
  return out.join('\n');
}

function sleepSection(data, keys) {
  const sleeps = (data.sleeps || []).filter(s => s.startTime).sort((a, b) => new Date(b.startTime) - new Date(a.startTime));
  const out = ['## GIẤC NGỦ'];
  if (sleeps[0]) {
    const s = sleeps[0];
    out.push(s.endTime
      ? `Giấc gần nhất: ${dayLabel(vnDayKey(s.startTime))} ${vnTime(s.startTime)}–${vnTime(s.endTime)} (${fmtMin(s.durationMinutes || 0)}), thức dậy ${agoText(s.endTime)}`
      : `Đang ngủ từ ${vnTime(s.startTime)} (${agoText(s.startTime)})`);
  }
  for (const key of keys) {
    const day = sleeps.filter(s => vnDayKey(s.startTime) === key).reverse();
    const total = day.reduce((sum, s) => sum + (Number(s.durationMinutes) || 0), 0);
    out.push(`- ${dayLabel(key)}: ${day.length} giấc, tổng ${fmtMin(total)}`);
    if (day.length) out.push(`  ${day.map(s => `${vnTime(s.startTime)}${s.endTime ? '–' + vnTime(s.endTime) : ''} ${s.type === 'night' ? 'đêm' : 'ngày'} ${fmtMin(s.durationMinutes || 0)}${s.quality === 'fussy' ? ' (quấy)' : ''}`).join(' | ')}`);
  }
  return out.join('\n');
}

function diaperSection(data, keys) {
  const list = (data.diapers || []).filter(d => d.timestamp).sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
  const out = ['## THAY TÃ'];
  const lastDirty = list.find(d => d.type === 'dirty' || d.type === 'both');
  if (lastDirty) out.push(`Lần đi ị gần nhất: ${dayLabel(vnDayKey(lastDirty.timestamp))} ${vnTime(lastDirty.timestamp)} (${agoText(lastDirty.timestamp)}) – ${lastDirty.note || ''}`);
  for (const key of keys) {
    const day = list.filter(d => vnDayKey(d.timestamp) === key);
    const wet = day.filter(d => d.type === 'wet' || d.type === 'both').length;
    const dirty = day.filter(d => d.type === 'dirty' || d.type === 'both').length;
    out.push(`- ${dayLabel(key)}: ${day.length} lần thay (ướt ${wet}, ị ${dirty})`);
  }
  return out.join('\n');
}

function growthSection(data) {
  const list = (data.growths || []).map(g => ({ ...g, day: parseLooseDate(g.date) })).filter(g => g.day).sort((a, b) => a.day.localeCompare(b.day));
  const out = ['## CÂN NẶNG / CHIỀU CAO (cũ → mới)'];
  let prev = null;
  for (const g of list) {
    let delta = '';
    if (prev && g.weightKg && prev.weightKg) {
      const days = Math.round((Date.parse(g.day) - Date.parse(prev.day)) / 86400000);
      const grams = Math.round((g.weightKg - prev.weightKg) * 1000);
      delta = ` [so với lần trước: ${grams >= 0 ? '+' : ''}${grams}g sau ${days} ngày ≈ ${days ? Math.round(grams / days * 7) : '?'}g/tuần]`;
    }
    out.push(`- ${dayLabel(g.day)}: ${g.weightKg ? g.weightKg + 'kg' : '?'}${g.heightCm ? ', ' + g.heightCm + 'cm' : ''}${g.headCircumferenceCm ? ', vòng đầu ' + g.headCircumferenceCm + 'cm' : ''}${g.note ? ' – ' + g.note : ''}${delta}`);
    if (g.weightKg) prev = g;
  }
  const last = list.filter(g => g.weightKg).pop();
  if (last) out.push(`Lần cân gần nhất cách hôm nay ${Math.round((Date.now() + VN_OFFSET_MS - Date.parse(last.day)) / 86400000)} ngày.`);
  if (!list.length) out.push('- Chưa có lần đo nào.');
  return out.join('\n');
}

function vaccineSection(data, age) {
  const list = (data.vaccines || []).slice().sort((a, b) => (a.monthAge || 0) - (b.monthAge || 0));
  const done = list.filter(v => v.isCompleted);
  const todo = list.filter(v => !v.isCompleted);
  const out = ['## TIÊM CHỦNG'];
  out.push(`Đã tiêm (${done.length}): ${done.map(v => `${v.name}${v.administeredDate ? ' ngày ' + dayLabel(parseLooseDate(v.administeredDate) || '') : ''}`).join('; ') || 'chưa có'}`);
  out.push('Chưa tiêm (theo mốc tháng tuổi):');
  for (const v of todo) {
    let status = '';
    if (age && typeof v.monthAge === 'number') {
      if (v.monthAge < age.months) status = ' ⚠️ ĐÃ QUÁ MỐC';
      else if (v.monthAge === age.months) status = ' ← tới mốc tháng này';
      else if (v.monthAge === age.months + 1) status = ' ← mốc tháng sau';
    }
    out.push(`- ${v.monthAge} tháng: ${v.name}${v.isMandatory === false ? ' (dịch vụ)' : ''}${status}`);
  }
  return out.join('\n');
}

function healthSection(data) {
  const list = (data.healths || []).filter(h => h.timestamp).sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp)).slice(0, 15);
  const out = ['## SỨC KHỎE (nhiệt độ, thuốc, vitamin, tắm) – 15 mục gần nhất'];
  for (const h of list) {
    const detail = h.type === 'temperature' ? `nhiệt độ ${h.temperatureCelsius}°C` : h.type === 'medicine' ? `thuốc ${h.medicineName || ''} ${h.medicineDose || ''}` : h.type === 'vitamin' ? `vitamin ${h.medicineName || ''}` : 'tắm';
    out.push(`- ${dayLabel(vnDayKey(h.timestamp))} ${vnTime(h.timestamp)}: ${detail}${h.note ? ' – ' + h.note : ''}`);
  }
  if (!list.length) out.push('- Chưa có ghi chép nào.');
  return out.join('\n');
}

// topic: all | feeding | sleep | diaper | growth | vaccine | health ; days: số ngày gần nhất (1–14)
async function getBabyReport({ topic = 'all', days = 3 } = {}) {
  const data = await fetchAppData();
  const n = Math.min(Math.max(parseInt(days, 10) || 3, 1), 14);
  const keys = lastDayKeys(n);
  const todayKey = keys[0];
  const birthKey = parseLooseDate(data.profile?.birthDate) || '2026-07-13';
  const age = ageText(birthKey, todayKey);
  const t = String(topic || 'all').toLowerCase();
  const want = (k) => t === 'all' || t === k;
  const loadedAt = cache ? cache.at : Date.now();
  const loadLine = `Số liệu app tải lúc ${dayLabel(vnDayKey(loadedAt))} ${vnTime(loadedAt)}` +
    (loadState.stale ? ` ⚠️ LẦN TẢI MỚI NHẤT LỖI (${loadState.error}) nên đây là số liệu CŨ – phải nói rõ cho Ba Mẹ.` : '.');

  const parts = [`Dữ liệu app chăm sóc bé (giờ Việt Nam). Bây giờ: ${dayLabel(todayKey)} ${vnTime(Date.now())}. ${data.profile?.nickname || 'Bé Mỡ'} sinh ${dayLabel(birthKey)}, hiện ${age.text}.`];
  if (want('feeding')) parts.push(feedingSection(data, keys));
  if (want('sleep')) parts.push(sleepSection(data, keys));
  if (want('diaper')) parts.push(diaperSection(data, keys));
  if (want('growth')) parts.push(growthSection(data));
  if (want('vaccine')) parts.push(vaccineSection(data, age));
  if (want('health')) parts.push(healthSection(data));
  parts.unshift(loadLine);
  return parts.join('\n\n');
}

// Câu hỏi về số liệu đã ghi của bé (để ép bot tra app thay vì đoán)
const DATA_SUBJECT = /(bú|sữa|ngủ|tã|bỉm|ị|tè|cân|nặng|cao|vòng đầu|tiêm|mũi|vắc|nhiệt độ|uống thuốc|vitamin)/i;
// Chỉ cần nhắc tới chủ đề của bé là ép đọc app (tool chỉ đọc, không có rủi ro ghi).
// Trước đây cần thêm từ hỏi thời gian, nên câu kiểu "app update cử bú mà bot không có thông tin" bị lọt.
function isBabyDataQuestion(text = '') {
  return isEnabled() && DATA_SUBJECT.test(text);
}

module.exports = { isEnabled, fetchAppData, getBabyReport, isBabyDataQuestion, parseLooseDate, computeNextFeed, vnTime, vnDayKey, ageText };
