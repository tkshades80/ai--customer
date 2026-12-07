import { withPdf, pdfPageImage } from './parameter-extraction.mjs';
import { convertDocument } from './docling.mjs';
import { checkOfficeArchive } from './product-workbooks.mjs';
import { createHash } from 'node:crypto';
import { whatsappError } from './whatsapp-api.mjs';

const extensions = new Map(
  Object.entries({
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'image/avif': 'avif',
    'video/mp4': 'mp4',
    'video/webm': 'webm',
    'video/quicktime': 'mov',
    'video/3gpp': '3gp',
    'audio/ogg': 'ogg',
    'audio/mpeg': 'mp3',
    'audio/mp4': 'm4a',
    'audio/webm': 'webm',
    'audio/wav': 'wav',
    'audio/aac': 'aac',
    'application/pdf': 'pdf',
    'text/plain': 'txt',
    'text/csv': 'csv',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  }),
);
const limit = (type) => (type === 'video' ? 80 : 50) * 1024 ** 2;

export function queueMedia(inbox, id, event) {
  const { media, type } = event;
  if (!media || !['image', 'audio', 'video', 'document', 'sticker'].includes(type)) return false;
  const mime = String(media.mime || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  const ext = extensions.get(mime);
  const name =
    String(media.name || '')
      .replace(/[\\/\x00-\x1f\x7f]/g, '_')
      .trim()
      .slice(0, 200)
      .toWellFormed() || 'WhatsApp-' + id + '.' + (ext || 'bin');
  const large = media.size > limit(type);
  const source = large
    ? ''
    : inbox.credentials.seal(JSON.stringify({ ...media.source, hash: media.hash }), 'media:' + id);
  return inbox.db
    .prepare('INSERT OR IGNORE INTO wa_media(message,mime,name,source,state) VALUES(?,?,?,?,?)')
    .run(id, ext ? mime : 'application/octet-stream', name, source, large ? 'large' : 'pending')
    .changes;
}

export async function downloadNextMedia(inbox) {
  const { db, credentials } = inbox;
  const job = db
    .prepare(
      "SELECT a.message,a.source,m.phone,m.thread,m.type FROM wa_media a JOIN wa_messages m ON m.id=a.message WHERE a.state='pending' ORDER BY a.message LIMIT 1",
    )
    .get();
  if (!job) return;
  const number = inbox.store.number(job.phone);
  let state = 'failed',
    content = null;
  try {
    const source = JSON.parse(credentials.open(job.source, 'media:' + job.message));
    if (number.disconnected) throw Error();
    const stream =
      number.transport === 'baileys'
        ? await inbox.links.media(source, job.type)
        : await inbox.meta.media(
            job.phone,
            credentials.open(number.secret, 'meta:' + job.phone),
            source.id,
          );
    const chunks = [];
    let size = 0;
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > limit(job.type)) {
        state = 'large';
        break;
      }
      chunks.push(chunk);
    }
    if (size && state !== 'large') {
      const data = Buffer.concat(chunks);
      if (source.hash && createHash('sha256').update(data).digest('base64') !== source.hash)
        throw Error();
      state = 'ready';
      content = data;
    }
  } catch {
    // Keep the encrypted locator for an explicit retry. Never log provider URLs or keys.
  }
  inbox.store.atomic(() => {
    const saved = db
      .prepare(
        "UPDATE wa_media SET content=?,state=?,source=CASE WHEN ?='failed' THEN source ELSE '' END WHERE message=? AND state='pending' AND source=?",
      )
      .run(content, state, state, job.message, job.source);
    if (saved.changes)
      db.prepare('UPDATE wa_threads SET version=version+1 WHERE id=?').run(job.thread);
  });
}

export async function documentPreview(mime, bytes, page) {
  if (mime === 'application/pdf')
    return withPdf(bytes, async (doc) => {
      const pages = doc.getPageCount();
      if (page > pages) throw whatsappError(400, '页码超出范围');
      const current = doc.getPage(page - 1);
      try {
        return { pages, image: (await pdfPageImage(current)).toString('base64') };
      } finally {
        current.close();
      }
    });
  if (mime.startsWith('text/')) return { text: previewText(bytes.toString('utf8')) };
  const ext = extensions.get(mime);
  if (!['docx', 'pptx', 'xlsx'].includes(ext)) throw whatsappError(400, '不支持此文档格式');
  checkOfficeArchive(bytes);
  const { sheets, blocks } = await convertDocument(bytes, ext);
  const table = (rows) => rows.map((row) => row.join('\t')).join('\n');
  const text = (
    sheets
      ? sheets.map((sheet) => sheet.sheet + '\n' + table(sheet.data))
      : blocks.map((block) => block.text || (block.rows && table(block.rows)))
  )
    .filter(Boolean)
    .join('\n\n');
  if (!text.trim()) throw whatsappError(422, '文档没有可预览的文字，请下载原件');
  return { text: previewText(text) };
}
function previewText(text) {
  return text.length > 200000 ? text.slice(0, 200000) + '\n…内容过长，请下载原件查看全文。' : text;
}

export function mediaRecord(store, user, thread, message) {
  const row = store.authorizedThread(thread, user);
  const file = store.db
    .prepare(
      'SELECT a.mime,a.name,a.state,length(a.content) size FROM wa_media a JOIN wa_messages m ON m.id=a.message WHERE m.thread=? AND m.edited<>2 AND a.message=?',
    )
    .get(thread, message);
  if (!file) throw whatsappError(404, '找不到附件');
  return { ...file, phone: row.phone };
}
