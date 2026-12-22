import { crc32 } from 'node:zlib';
import { SaxesParser } from 'saxes';
import { fromBufferPromise, type Entry, type ZipFile } from 'yauzl';
import { badRequest } from '../shared/mattermost.js';

const documentTypes = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
};
const MiB = 1024 * 1024;

/** Documents are only downloaded as attachments. These structural checks identify the
 * format and bound work. They do not make a third-party document safe to execute. */
export async function validateDocument(extension: string, mimeType: string, bytes: Uint8Array): Promise<string | undefined> {
  const ext = extension.toLowerCase();
  if (ext !== 'pdf' && ext !== 'docx') {
    if (Object.values(documentTypes).includes(mimeType)) throw badRequest('Document extension does not match its type');
    return undefined;
  }
  const expected = documentTypes[ext];
  if (mimeType !== expected && mimeType !== 'application/octet-stream') throw badRequest('Document type does not match its extension');
  if (bytes.length > 10 * MiB) throw badRequest('Documents may be at most 10 MiB');
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  try {
    if (ext === 'pdf' ? validPdf(data) : await validWordDocument(data)) return expected;
  } catch {
    // Archive and XML diagnostics can quote the contents of an attachment.
  }
  throw badRequest('Invalid or unsupported document');
}

function validPdf(data: Buffer): boolean {
  if (!/^%PDF-(?:1\.[0-7]|2\.0)[\r\n]/u.test(data.subarray(0, 12).toString('latin1'))) return false;
  const trailer = /startxref\s+(\d{1,10})\s+%%EOF\s*$/u.exec(data.subarray(-1024).toString('latin1'));
  if (!trailer) return false;
  const offset = Number(trailer[1]);
  // Modern PDFs may use a cross-reference stream instead of a table.
  const xref = data.subarray(offset, offset + 1024).toString('latin1');
  return /^xref\s/u.test(xref) || (/^\d+\s+\d+\s+obj\s*<</u.test(xref) && /\/Type\s*\/XRef\b/u.test(xref));
}

async function checkXml(zip: ZipFile, entry: Entry, kind: 'types' | 'body'): Promise<boolean> {
  if (entry.uncompressedSize > (kind === 'types' ? 256 * 1024 : 8 * MiB)) return false;
  let root = true;
  let expected = false;
  let namespace = '';
  const parser = new SaxesParser({ xmlns: true });
  parser.on('doctype', () => { throw new Error('Document type declarations are unsupported'); });
  parser.on('opentag', ({ local: element, uri, attributes }) => {
    if (root) {
      namespace = uri;
      root = false;
      if (kind === 'body') {
        if (element !== 'document' ||
          !['http://schemas.openxmlformats.org/wordprocessingml/2006/main', 'http://purl.oclc.org/ooxml/wordprocessingml/main'].includes(uri)) throw new Error('Expected a Word document');
      } else if (element !== 'Types' || uri !== 'http://schemas.openxmlformats.org/package/2006/content-types') {
        throw new Error('Missing content types');
      }
    }
    if (kind === 'body') {
      if (element === 'body' && uri === namespace) expected = true;
    } else {
      const mime = attributes.ContentType?.value;
      if (mime && /macroEnabled|vbaProject|oleObject|activeX/iu.test(mime)) throw new Error('Active Office content');
      if (element === 'Override' && uri === namespace && attributes.PartName?.value === '/word/document.xml' &&
        mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml') expected = true;
    }
  });
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let checksum = 0;
  let size = 0;
  const stream = await zip.openReadStreamPromise(entry);
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > entry.uncompressedSize) return false;
    checksum = crc32(chunk, checksum);
    parser.write(decoder.decode(chunk, { stream: true }));
  }
  parser.write(decoder.decode()).close();
  return expected && size === entry.uncompressedSize && checksum === entry.crc32;
}

async function validWordDocument(data: Buffer): Promise<boolean> {
  if (data.length < 4 || data.readUInt32LE() !== 0x04034b50) return false;
  const archive = await fromBufferPromise(data, { strictFileNames: true, validateEntrySizes: true, autoClose: false });
  try {
    if (archive.entryCount > 512) return false;
    let size = 0;
    const seen = new Set<string>();
    let types = false;
    let body = false;
    for await (const entry of archive.eachEntry()) {
      const name = entry.fileName.toLowerCase();
      size += entry.uncompressedSize;
      if (size > 32 * MiB || !entry.canDecodeFileData() || entry.isEncrypted() ||
        seen.has(name) || name.includes('\0') || /(?:^|\/)(?:activex|embeddings)\/|\.(?:bin|exe|dll|js|vbs)$/u.test(name) ||
        ((entry.externalFileAttributes >>> 16) & 0xf000) === 0xa000) return false;
      seen.add(name);
      const local = await archive.readLocalFileHeaderPromise(entry);
      if (!entry.fileNameRaw.equals(local.fileName) || local.compressionMethod !== entry.compressionMethod ||
          local.generalPurposeBitFlag !== entry.generalPurposeBitFlag) return false;
      if (entry.fileName === '[Content_Types].xml') types = await checkXml(archive, entry, 'types');
      if (entry.fileName === 'word/document.xml') body = await checkXml(archive, entry, 'body');
    }
    return types && body && seen.has('_rels/.rels');
  } finally { archive.close(); }
}
