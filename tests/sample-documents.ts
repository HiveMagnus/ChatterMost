import { crc32, deflateRawSync } from 'node:zlib';

export const docxMime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
export const samplePdf = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\nxref\n0 1\n0000000000 65535 f \ntrailer\n<< /Root 1 0 R >>\nstartxref\n45\n%%EOF\n');

/** Tiny in-memory OOXML fixture. No user document or local software needed. */
export function sampleDocx(extra: Record<string, string> = {}): Buffer {
  const parts = {
    '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    '_rels/.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    'word/document.xml': '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Example</w:t></w:r></w:p></w:body></w:document>',
    ...extra
  };
  const offsets: Buffer[] = [];
  const files: Buffer[] = [];
  let start = 0;
  for (const [path, contents] of Object.entries(parts)) {
    const file = Buffer.from(path);
    const bytes = Buffer.from(contents);
    const data = deflateRawSync(bytes);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc32(bytes), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(bytes.length, 22);
    local.writeUInt16LE(file.length, 26);
    files.push(local, file, data);
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50);
    local.copy(header, 6, 4);
    header.writeUInt32LE(start, 42);
    offsets.push(header, file);
    start += local.length + file.length + data.length;
  }
  const table = Buffer.concat(offsets);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(Object.keys(parts).length, 8);
  end.writeUInt16LE(Object.keys(parts).length, 10);
  end.writeUInt32LE(table.length, 12);
  end.writeUInt32LE(start, 16);
  return Buffer.concat([...files, table, end]);
}
