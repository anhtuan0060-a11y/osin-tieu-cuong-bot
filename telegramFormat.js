// Đổi Markdown mà AI hay viết (###, **đậm**, * gạch đầu dòng, [chữ](link)) sang HTML mà Telegram hiểu
const escapeHtml = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function toTelegramHtml(markdown = '') {
  // Cất riêng khối mã và link để các bước sau không làm hỏng ký tự bên trong
  const kept = [];
  const keep = html => `\u0000${kept.push(html) - 1}\u0000`;

  let text = String(markdown)
    .replace(/\u0000/g, '')
    .replace(/```[^\n`]*\n([\s\S]*?)```/g, (_, code) => keep(`<pre>${escapeHtml(code.trimEnd())}</pre>`))
    .replace(/`([^`\n]+)`/g, (_, code) => keep(`<code>${escapeHtml(code)}</code>`))
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g, (_, label, url) =>
      keep(`<a href="${escapeHtml(url).replace(/"/g, '&quot;')}">${escapeHtml(label.replace(/\*\*/g, ''))}</a>`))
    .replace(/https?:\/\/[^\s<>\u0000]+/g, url => keep(escapeHtml(url)));

  text = escapeHtml(text)
    .replace(/^[ \t]*#{1,6}[ \t]+(.+?)[ \t]*#*$/gm, (_, title) => `<b>${title.replace(/\*\*/g, '')}</b>`)
    .replace(/^[ \t]*(?:-{3,}|\*{3,}|_{3,})[ \t]*$/gm, '')
    .replace(/^([ \t]*)[*-][ \t]+/gm, '$1• ')
    .replace(/\*\*([^\n]+?)\*\*/g, '<b>$1</b>')
    .replace(/(^|[^\p{L}\p{N}*])\*([^\s*](?:[^*\n]*[^\s*])?)\*(?![\p{L}\p{N}*])/gmu, '$1<i>$2</i>')
    .replace(/\*\*/g, '')
    .replace(/\n{3,}/g, '\n\n');

  // Thay 2 lượt vì chữ của một mục đã cất có thể chứa mục khác
  const restore = s => s.replace(/\u0000(\d+)\u0000/g, (_, i) => kept[Number(i)]);
  return restore(restore(text)).trim();
}

// Bản dự phòng khi Telegram từ chối HTML: chữ thuần, không còn ký hiệu định dạng
function toPlainText(markdown = '') {
  return String(markdown)
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, '')
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g, '$1: $2')
    .replace(/\*\*|```/g, '')
    .replace(/^([ \t]*)\*[ \t]+/gm, '$1• ');
}

module.exports = { toTelegramHtml, toPlainText };
