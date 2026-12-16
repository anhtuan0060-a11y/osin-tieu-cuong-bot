const fetch = require('node-fetch');

// Trích xuất các đường link http/https trong văn bản
function extractUrls(text) {
  if (!text) return [];
  const urlRegex = /https?:\/\/[^\s<>"'{}|\\^`]+/gi;
  return text.match(urlRegex) || [];
}

// Lấy tỷ giá ngoại tệ trực tiếp theo thời gian thực từ Forex API (miễn phí, chuẩn 100%)
async function getLiveExchangeRate(text) {
  try {
    const q = (text || '').toLowerCase();
    let base = null;
    if (q.includes('usd') || q.includes('đô la') || q.includes('đô mỹ') || q.includes('đô') || q.includes('tiền mỹ')) base = 'USD';
    else if (q.includes('eur') || q.includes('euro')) base = 'EUR';
    else if (q.includes('jpy') || q.includes('yên') || q.includes('yen')) base = 'JPY';
    else if (q.includes('cny') || q.includes('tệ') || q.includes('nhân dân tệ')) base = 'CNY';
    else if (q.includes('krw') || q.includes('won')) base = 'KRW';
    else if (q.includes('gbp') || q.includes('bảng')) base = 'GBP';
    else if (q.includes('aud') || q.includes('đô úc')) base = 'AUD';
    else if (q.includes('sgd') || q.includes('đô sing')) base = 'SGD';
    else if (q.includes('thb') || q.includes('baht')) base = 'THB';
    else if (q.includes('tỷ giá') || q.includes('ngoại tệ') || q.includes('đổi tiền')) base = 'USD';

    if (!base) return null;

    const res = await fetch(`https://open.er-api.com/v6/latest/${base}`, { timeout: 6000 });
    if (!res.ok) return null;
    const data = await res.json();
    const rateVND = data.rates?.VND;
    if (!rateVND) return null;

    const roundedRate = Math.round(rateVND);
    return {
      base,
      rateVND: roundedRate,
      formattedRate: roundedRate.toLocaleString('vi-VN'),
      updateTime: new Date().toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' })
    };
  } catch (err) {
    console.warn('⚠️ Lỗi tra cứu tỷ giá ngoại tệ:', err.message);
    return null;
  }
}

// Định dạng dữ liệu tỷ giá nạp vào prompt cho AI
function formatExchangeRate(rateInfo) {
  if (!rateInfo) return '';
  return `\n=== [DỮ LIỆU TỶ GIÁ NGOẠI TỆ THỜI GIAN THỰC (REAL-TIME FOREX)] ===\n` +
         `💵 1 ${rateInfo.base} = ${rateInfo.formattedRate} VNĐ (Cập nhật trực tiếp: ${rateInfo.updateTime})\n` +
         `📌 LƯU Ý BẮT BUỘC: Bạn BẮT BUỘC phải dùng con số tỷ giá 1 ${rateInfo.base} = ${rateInfo.formattedRate} VNĐ ở trên để tính toán quy đổi cho Sếp. TUYỆT ĐỐI CẤM TỰ BỊA CON SỐ KHÁC.\n` +
         `===================================================================\n`;
}

// ===== ĐỌC NỘI DUNG BÀI VIẾT (không chỉ tiêu đề/giá) =====
function decodeEntities(s) {
  return s
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));
}

// Bóc các đoạn văn, tiêu đề, gạch đầu dòng, ô bảng của phần nội dung chính
function extractMainText(html) {
  let h = html.replace(/<(script|style|noscript|svg|header|footer|nav|aside|form|iframe)\b[\s\S]*?<\/\1>/gi, ' ');
  const main = h.match(/<article\b[\s\S]*<\/article>/i) || h.match(/<main\b[\s\S]*<\/main>/i);
  if (main) h = main[0];
  const parts = [];
  const seen = new Set();
  const re = /<(h[1-4]|p|li|td|th)\b[^>]*>([\s\S]*?)<\/\1>/gi;
  let m;
  while ((m = re.exec(h))) {
    const isHeading = /^h/i.test(m[1]);
    const t = decodeEntities(m[2].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
    if (!t || seen.has(t)) continue;
    if (isHeading ? t.length < 4 : t.length < 25) continue;
    seen.add(t);
    parts.push(isHeading ? `■ ${t}` : t);
  }
  return parts;
}

// Chọn các đoạn liên quan nhất tới câu hỏi, giữ nguyên thứ tự trong bài, tối đa maxChars ký tự
function selectRelevant(parts, focus, maxChars = 3000) {
  const full = parts.join('\n');
  if (full.length <= maxChars) return full;
  const words = (focus || '').toLowerCase().split(/[\s,.;:!?()"'\/]+/).filter(w => w.length >= 2);
  if (words.length === 0) return full.slice(0, maxChars);
  const scored = parts.map((p, i) => {
    const low = p.toLowerCase();
    return { i, p, score: words.reduce((s, w) => s + (low.includes(w) ? 1 : 0), 0) };
  });
  const picked = [];
  let total = 0;
  for (const s of [...scored].sort((a, b) => b.score - a.score || a.i - b.i)) {
    if (s.score === 0 || total + s.p.length > maxChars) continue;
    picked.push(s);
    total += s.p.length + 1;
  }
  return picked.sort((a, b) => a.i - b.i).map(s => s.p).join('\n') || full.slice(0, maxChars);
}

// Bóc tách nội dung trực tiếp từ 1 trang web (Con Cưng, KidsPlaza, Shopee, Bibomart, trang y khoa...)
// focus: câu hỏi / từ khóa để chọn đúng đoạn liên quan trong bài dài
async function fetchUrlContent(url, focus = '', maxChars = 3000) {
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'vi-VN,vi;q=0.9,en-US;q=0.8,en;q=0.7'
      },
      timeout: 8000
    });

    if (!res.ok) {
      return { url, error: `HTTP ${res.status}` };
    }
    const contentType = res.headers.get('content-type') || '';
    if (!/html|xml|text\/plain/i.test(contentType)) {
      return { url, error: `Không đọc được định dạng ${contentType || 'không rõ'} (ví dụ PDF)` };
    }

    const html = await res.text();

    // 1. Tên sản phẩm / Tiêu đề trang
    const ogTitle = (html.match(/<meta\s+(?:property|name)=["']og:title["']\s+content=["']([^"']+)["']/i) || [])[1];
    const pageTitle = (html.match(/<title>([^<]+)<\/title>/i) || [])[1];
    const title = (ogTitle || pageTitle || '').replace(/[\r\n\t]+/g, ' ').trim();

    // 2. Mô tả sản phẩm
    const metaDesc = (html.match(/<meta\s+(?:property|name)=["'](?:description|og:description)["']\s+content=["']([^"']+)["']/i) || [])[1];
    const description = (metaDesc || '').replace(/[\r\n\t]+/g, ' ').trim();

    // 3. Quét giá niêm yết thực tế
    let foundPrice = '';

    // Ưu tiên 1: Quét thẻ class chứa giá (Con Cưng, KidsPlaza, Bibomart...)
    const priceMatches = html.match(/<[^>]+class=["'][^"']*(?:product-price|order-price|current-price|price-current|price-box)[^"']*["'][^>]*>([\s\S]*?)<\//gi) || [];
    for (const p of priceMatches) {
      const clean = p.replace(/<[^>]+>/g, '').trim();
      const numMatch = clean.match(/(\d{1,3}(?:\.\d{3})+|\d+)\s*(?:đ|₫|VND)?/i);
      if (numMatch && numMatch[0].length >= 4) {
        if (!numMatch[0].startsWith('1800') && !numMatch[0].startsWith('1900')) {
          foundPrice = numMatch[0].includes('đ') || numMatch[0].includes('₫') ? numMatch[0] : `${numMatch[0]} đ`;
          break;
        }
      }
    }

    // Ưu tiên 2: Quét meta og:price hoặc product:price:amount
    if (!foundPrice) {
      const ogPrice = (html.match(/<meta\s+(?:property|name)=["'](?:product:price:amount|og:price:amount)["']\s+content=["']([^"']+)["']/i) || [])[1];
      if (ogPrice && /^\d+$/.test(ogPrice)) {
        foundPrice = parseInt(ogPrice).toLocaleString('vi-VN') + ' đ';
      }
    }

    // Ưu tiên 3: Quét JSON-LD schema
    if (!foundPrice) {
      const jsonPrice = (html.match(/"price"\s*:\s*"?(\d+)"?/i) || [])[1];
      if (jsonPrice && /^\d+$/.test(jsonPrice) && jsonPrice.length >= 4) {
        foundPrice = parseInt(jsonPrice).toLocaleString('vi-VN') + ' đ';
      }
    }

    return {
      url,
      title: title || 'Trang web sản phẩm',
      price: foundPrice || 'Không quét được con số giá công khai (có thể web yêu cầu chọn khu vực/đăng nhập)',
      description: decodeEntities(description || ''),
      content: selectRelevant(extractMainText(html), focus || title, maxChars)
    };
  } catch (err) {
    return { url, error: err.message };
  }
}

// Định dạng dữ liệu đọc từ link web để nạp vào prompt cho Gemini
function formatUrlContent(info) {
  if (!info || info.error) return '';
  return `\n=== [DỮ LIỆU ĐỌC TRỰC TIẾP TỪ LINK WEB SẾP GỬI] ===\n` +
         `🔗 URL: ${info.url}\n` +
         `🏷️ TÊN SẢN PHẨM: ${info.title}\n` +
         `💰 GIÁ NIÊM YẾT CHÍNH XÁC: ${info.price}\n` +
         `📝 MÔ TẢ TRÊN WEB: ${info.description}\n` +
         `===================================================\n`;
}

// Tra cứu thông tin trên Internet qua DuckDuckGo HTML
// ===== TÌM KIẾM QUA TAVILY (dịch vụ tìm kiếm dành cho AI, ổn định, không bị chặn như DuckDuckGo) =====
// Bật bằng biến môi trường TAVILY_API_KEY. Không có key hoặc Tavily lỗi/hết lượt thì tự quay về DuckDuckGo.
let tavilyDisabledUntil = 0;
// withContent = true: nhờ Tavily bóc sẵn nội dung bài (đọc được cả trang chặn bot như Mayo Clinic, AAP)
async function searchTavily(query, withContent = false) {
  const key = process.env.TAVILY_API_KEY;
  if (!key || Date.now() < tavilyDisabledUntil) return null;
  // Chuyển bộ lọc "site:a OR site:b" trong câu tìm thành tham số include_domains của Tavily
  const domains = [...query.matchAll(/site:([^\s)]+)/gi)].map(m => m[1]);
  const cleanQuery = query.replace(/\(?\s*site:[^\s)]+\s*\)?/gi, ' ').replace(/\bOR\b/g, ' ').replace(/\s+/g, ' ').trim();
  try {
    const res = await fetch('https://api.tavily.com/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${key}` },
      body: JSON.stringify({
        query: cleanQuery.slice(0, 380),
        search_depth: 'basic',
        max_results: 8,
        ...(withContent ? { include_raw_content: 'text' } : {}),
        ...(domains.length ? { include_domains: domains } : {})
      }),
      timeout: 15000
    });
    if (!res.ok) {
      const body = (await res.text()).slice(0, 150);
      // Hết lượt miễn phí / sai key: tạm ngưng Tavily 1 giờ, dùng DuckDuckGo
      if ([401, 403, 429, 432, 433].includes(res.status)) tavilyDisabledUntil = Date.now() + 3600 * 1000;
      console.warn(`⚠️ [Tavily] HTTP ${res.status}: ${body}. Chuyển sang DuckDuckGo.`);
      return null;
    }
    const data = await res.json();
    const results = (data.results || [])
      .filter(r => r.url && (r.content || r.title))
      .map(r => ({
        title: decodeEntities(r.title || 'Nguồn tham khảo').trim(),
        snippet: decodeEntities(String(r.content || '')).replace(/\s+/g, ' ').trim().slice(0, 400),
        url: r.url,
        ...(withContent && r.raw_content ? { rawContent: String(r.raw_content).slice(0, 60000) } : {})
      }));
    console.log(`🔎 [Tavily] "${cleanQuery.slice(0, 60)}"${domains.length ? ` (${domains.length} trang uy tín)` : ''}: ${results.length} kết quả`);
    return results;
  } catch (err) {
    console.warn('⚠️ [Tavily] Lỗi kết nối:', err.message, '. Chuyển sang DuckDuckGo.');
    return null;
  }
}

async function searchWeb(query, withContent = false) {
  const tavilyResults = await searchTavily(query, withContent);
  if (tavilyResults && tavilyResults.length > 0) return tavilyResults;
  return searchDuckDuckGo(query);
}

async function searchDuckDuckGo(query) {
  try {
    const url = 'https://html.duckduckgo.com/html/?q=' + encodeURIComponent(query);
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'vi-VN,vi;q=0.9,en-US;q=0.8,en;q=0.7'
      },
      timeout: 10000
    });

    if (!res.ok) {
      console.warn(`⚠️ Tra cứu DuckDuckGo trả về mã HTTP: ${res.status}`);
      return [];
    }

    const html = await res.text();
    const results = [];
    const blocks = html.split('<div class="result results_links');
    if (blocks.length <= 1 && /anomaly|captcha|challenge/i.test(html)) {
      console.warn('⚠️ DuckDuckGo đang chặn tạm (gọi quá dày), lượt tìm này không có kết quả.');
    }

    for (let i = 1; i < Math.min(blocks.length, 9); i++) {
      const b = blocks[i];
      const urlM = b.match(/href="\/\/duckduckgo\.com\/l\/\?uddg=([^"&]+)/);
      const titleM = b.match(/<a[^>]*class="result__a"[^>]*>([\s\S]*?)<\/a>/) || b.match(/<a class="result__url"[^>]*>([\s\S]*?)<\/a>/);
      const snipM = b.match(/<a class="result__snippet"[^>]*>([\s\S]*?)<\/a>/);

      let realUrl = '';
      if (urlM) {
        try {
          realUrl = decodeURIComponent(urlM[1]);
        } catch {
          realUrl = urlM[1];
        }
      }

      const snippet = snipM ? decodeEntities(snipM[1].replace(/<[^>]+>/g, '')).trim() : '';
      const title = titleM ? decodeEntities(titleM[1].replace(/<[^>]+>/g, '')).trim() : 'Nguồn tham khảo';

      if (realUrl && snippet) {
        results.push({
          title: title,
          snippet: snippet,
          url: realUrl
        });
      }
    }

    return results;
  } catch (err) {
    console.error('❌ Lỗi tra cứu web:', err.message);
    return [];
  }
}

// Format kết quả tìm kiếm để nạp vào prompt cho Gemini
function formatSearchResults(results) {
  if (!results || results.length === 0) return '';
  let text = '\n\n=== [DỮ LIỆU TÌM KIẾM INTERNET THEO THỜI GIAN THỰC] ===\n';
  results.forEach((r, idx) => {
    text += `${idx + 1}. MÔ TẢ/GIÁ CẢ: ${r.snippet}\n🔗 LINK MUA HÀNG/THAM KHẢO: ${r.url}\n\n`;
  });
  text += '========================================================\n';
  return text;
}

// ===== TRA CỨU NGUỒN Y KHOA UY TÍN =====
// Chỉ chấp nhận các tổ chức y tế, bệnh viện nhi và cơ quan nhà nước có uy tín
const TRUSTED_SOURCES = [
  ['who.int', 'Tổ chức Y tế Thế giới (WHO)'],
  ['healthychildren.org', 'Viện Hàn lâm Nhi khoa Hoa Kỳ (AAP)'],
  ['aap.org', 'Viện Hàn lâm Nhi khoa Hoa Kỳ (AAP)'],
  ['cdc.gov', 'Trung tâm Kiểm soát Bệnh tật Hoa Kỳ (CDC)'],
  ['nhs.uk', 'Hệ thống Y tế Quốc gia Anh (NHS)'],
  ['mayoclinic.org', 'Mayo Clinic'],
  ['kidshealth.org', 'KidsHealth (Nemours)'],
  ['medlineplus.gov', 'MedlinePlus (Viện Y tế Quốc gia Hoa Kỳ)'],
  ['nih.gov', 'Viện Y tế Quốc gia Hoa Kỳ (NIH)'],
  ['unicef.org', 'UNICEF'],
  ['rch.org.au', 'Bệnh viện Nhi Hoàng gia Melbourne'],
  ['cps.ca', 'Hội Nhi khoa Canada'],
  ['moh.gov.vn', 'Bộ Y tế Việt Nam'],
  ['kcb.vn', 'Cục Quản lý Khám chữa bệnh - Bộ Y tế'],
  ['vncdc.gov.vn', 'Viện Vệ sinh Dịch tễ Trung ương'],
  ['nhidong.org.vn', 'Bệnh viện Nhi Đồng 1'],
  ['benhviennhi.org.vn', 'Bệnh viện Nhi Đồng 2'],
  ['benhviennhitrunguong.gov.vn', 'Bệnh viện Nhi Trung ương'],
  ['vnvc.vn', 'Hệ thống tiêm chủng VNVC'],
  ['vinmec.com', 'Bệnh viện Vinmec'],
  ['tamanhhospital.vn', 'Bệnh viện Tâm Anh']
];
const VN_SITES = ['vinmec.com', 'vnvc.vn', 'nhidong.org.vn', 'tamanhhospital.vn', 'moh.gov.vn'];
const INTL_SITES = ['healthychildren.org', 'nhs.uk', 'who.int', 'mayoclinic.org', 'cdc.gov'];

function getTrustedSourceName(url) {
  let host = '';
  try { host = new URL(url).hostname.toLowerCase(); } catch { return null; }
  const hit = TRUSTED_SOURCES.find(([d]) => host === d || host.endsWith('.' + d));
  return hit ? hit[1] : null;
}

// Tìm song song nguồn Việt Nam + quốc tế, chỉ giữ nguồn uy tín, tự đọc nội dung 3 bài đầu
async function searchTrustedSources(query, englishQuery = '') {
  const siteFilter = sites => sites.map(s => `site:${s}`).join(' OR ');
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  // Tìm lần lượt (không dồn 3 lượt cùng lúc) để DuckDuckGo không chặn tạm vì gọi quá dày
  let vn = await searchWeb(`${query} ${siteFilter(VN_SITES)}`, true);
  let intl = await searchWeb(`${englishQuery || query} ${siteFilter(INTL_SITES)}`, true);
  let plain = vn.length + intl.length < 4 ? await searchWeb(query) : [];
  if (vn.length + intl.length + plain.length === 0) {
    await sleep(2000);
    vn = await searchWeb(`${query} ${siteFilter(VN_SITES)}`, true);
    intl = await searchWeb(`${englishQuery || query} ${siteFilter(INTL_SITES)}`, true);
  }

  // Xen kẽ nguồn Việt và quốc tế để có cả hai góc nhìn
  const merged = [];
  for (let i = 0; i < 8; i++) [vn[i], intl[i]].forEach(r => r && merged.push(r));
  merged.push(...plain);

  const seen = new Set();
  const trusted = [];
  for (const r of merged) {
    const name = getTrustedSourceName(r.url);
    if (!name || seen.has(r.url)) continue;
    seen.add(r.url);
    trusted.push({ ...r, sourceName: name });
  }

  // Ưu tiên đa dạng nguồn: lượt đầu mỗi tổ chức 1 bài, sau đó mới tới bài thứ 2 của cùng tổ chức
  const usedNames = new Set();
  const firstPass = trusted.filter(r => !usedNames.has(r.sourceName) && usedNames.add(r.sourceName));
  const candidates = [...firstPass, ...trusted.filter(r => !firstPass.includes(r))];

  // Đọc thật nội dung 3 bài (bỏ PDF, trang lỗi). Có nội dung Tavily bóc sẵn thì dùng luôn, không cần tải trang
  const focus = `${query} ${englishQuery}`;
  const readSources = [];
  for (const r of candidates) {
    if (readSources.length >= 3) break;
    if (/\.pdf($|\?)/i.test(r.url)) continue;
    let excerpt = '';
    let title = r.title;
    if (r.rawContent && r.rawContent.length >= 200) {
      const parts = r.rawContent.split(/\n+/).map(s => s.replace(/\s+/g, ' ').trim()).filter(s => s.length >= 25 || /^#/.test(s));
      excerpt = selectRelevant(parts, focus, 2500);
    } else {
      const page = await fetchUrlContent(r.url, focus, 2500);
      if (page.error || !page.content) continue;
      excerpt = page.content;
      title = page.title || r.title;
    }
    if (excerpt.length < 200) continue;
    readSources.push({ sourceName: r.sourceName, title, url: r.url, excerpt });
  }

  const otherResults = trusted
    .filter(r => !readSources.some(s => s.url === r.url))
    .slice(0, 5)
    .map(r => ({ sourceName: r.sourceName, title: r.title, url: r.url, snippet: r.snippet }));

  return { readSources, otherResults };
}

// Nhận diện câu hỏi sức khỏe / y khoa để ép bot tra nguồn chuẩn trước khi trả lời
const MEDICAL_KEYWORDS = [
  'sốt', 'ho ', 'ho,', 'sổ mũi', 'nghẹt mũi', 'tiêu chảy', 'táo bón', 'nôn', 'trớ', 'ọc', 'phát ban', 'mẩn', 'rôm', 'chàm',
  'dị ứng', 'thuốc', 'liều', 'paracetamol', 'hapacol', 'efferalgan', 'ibuprofen', 'kháng sinh', 'vắc xin', 'vắc-xin', 'vaccine',
  'vacxin', 'tiêm', 'chích ngừa', 'ăn dặm', 'dinh dưỡng', 'vitamin', 'd3', 'canxi', 'giấc ngủ', 'ngủ ngày', 'ngủ đêm', 'thức đêm',
  'quấy khóc', 'lẫy', 'mọc răng', 'chiều cao', 'phát triển', 'bệnh', 'viêm', 'sơ cứu', 'hóc', 'nghẹn', 'co giật', 'vàng da',
  'hăm', 'trào ngược', 'đờm', 'khò khè', 'triệu chứng', 'bác sĩ', 'đi khám', 'nhiệt độ', 'mất nước', 'phân ', 'đi ngoài', 'ị '
];
const SHOPPING_KEYWORDS = ['giá', 'mua', 'link', 'shopee', 'lazada', 'tiki', 'bao nhiêu tiền', 'khuyến mãi'];
function isMedicalQuestion(text = '') {
  const low = ` ${String(text).toLowerCase()} `;
  if (SHOPPING_KEYWORDS.some(k => low.includes(k))) return false;
  return MEDICAL_KEYWORDS.some(k => low.includes(k));
}

module.exports = {
  isMedicalQuestion,
  searchTrustedSources,
  getTrustedSourceName,
  extractUrls,
  getLiveExchangeRate,
  formatExchangeRate,
  fetchUrlContent,
  formatUrlContent,
  searchWeb,
  formatSearchResults
};
