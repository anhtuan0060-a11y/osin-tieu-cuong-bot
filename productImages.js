// Tìm ảnh thật của sản phẩm trên mạng, tải về máy để gửi qua Telegram
const fetch = require('node-fetch');
const { searchWeb } = require('./webSearch');

const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'Accept-Language': 'vi-VN,vi;q=0.9,en;q=0.7'
};
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const MIN_BYTES = 5 * 1024;
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_CANDIDATES = 6;

// Ảnh đại diện (og:image) mà trang sản phẩm tự khai báo
async function findPageImage(pageUrl) {
  const res = await fetch(pageUrl, { headers: HEADERS, timeout: 8000, size: 4 * 1024 * 1024 });
  if (!res.ok || !/html/i.test(res.headers.get('content-type') || '')) return null;
  const html = await res.text();
  const tag = (html.match(/<meta[^>]+>/gi) || []).find(t => /(?:property|name)=["'](?:og:image(?::secure_url)?|twitter:image)["']/i.test(t));
  const src = tag && (tag.match(/content="([^"]+)"/i) || tag.match(/content='([^']+)'/i))?.[1];
  return src ? new URL(src.replace(/&amp;/g, '&'), res.url || pageUrl).href : null;
}

async function downloadImage(url) {
  const res = await fetch(url, { headers: HEADERS, timeout: 8000, size: MAX_BYTES });
  const mimeType = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!res.ok || !IMAGE_TYPES.includes(mimeType)) return null;
  const buffer = await res.buffer();
  return buffer.length >= MIN_BYTES ? { buffer, mimeType } : null;
}

// Trả về các ảnh ứng viên, CHƯA kiểm tra có đúng sản phẩm hay không
async function findProductImages(query) {
  const results = await searchWeb(query);
  const found = await Promise.all(results.slice(0, 8).map(async (r) => {
    try {
      const imageUrl = await findPageImage(r.url);
      const image = imageUrl && await downloadImage(imageUrl);
      return image ? { ...image, imageUrl, title: r.title, pageUrl: r.url } : null;
    } catch {
      return null;
    }
  }));
  const seen = new Set();
  const candidates = found.filter(c => c && !seen.has(c.imageUrl) && seen.add(c.imageUrl)).slice(0, MAX_CANDIDATES);
  console.log(`🖼️ [Tìm ảnh] "${query}": ${results.length} trang, ${candidates.length} ảnh tải được.`);
  return candidates;
}

// Nhận diện câu xin xem hình (không tính câu nhờ phân tích ảnh đã gửi, hay chữ "hình như")
function isImageRequest(text = '') {
  const low = String(text).toLowerCase();
  if (/(phân tích|(hình|ảnh)( ảnh)? (này|trên|vừa|đó|bé|con))/.test(low)) return false;
  return /((xin|cho|gửi|gởi|xem|có|kèm|tìm|kiếm|đưa)[^.?!\n]{0,25}(hình(?! như| thành| dung)|ảnh(?! hưởng))|(hình|ảnh)( ảnh)? (sản phẩm|minh họa|minh hoạ|mẫu|thật|thực tế)|(hình|ảnh) đâu)/.test(low);
}

module.exports = { findProductImages, isImageRequest };
