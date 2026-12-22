import { describe, expect, it } from 'vitest';
import { validateDocument } from '../../src/server/document-upload.js';
import { bearer, createTestServer, firstChannelId, login } from './helpers.js';
import { docxMime, sampleDocx, samplePdf } from '../sample-documents.js';

describe('bounded document uploads', () => {
  it('requires a matching extension and recognizable document structure', async () => {
    expect(await validateDocument('PDF', 'application/octet-stream', samplePdf)).toBe('application/pdf');
    expect(await validateDocument('docx', docxMime, sampleDocx())).toBe(docxMime);
    await expect(validateDocument('pdf', 'text/plain', samplePdf)).rejects.toThrow();
    await expect(validateDocument('pdf', 'application/pdf', Buffer.from('%PDF-1.7\n%%EOF'))).rejects.toThrow();
    await expect(validateDocument('exe', docxMime, sampleDocx())).rejects.toThrow();
    await expect(validateDocument('docx', docxMime, Buffer.alloc(10 * 1024 * 1024 + 1))).rejects.toThrow('10 MiB');
    await expect(validateDocument('docx', docxMime, sampleDocx({ 'word/vbaProject.bin': 'fixture' }))).rejects.toThrow();
    await expect(validateDocument('docx', docxMime, sampleDocx({ 'word/document.xml': '<malformed>' }))).rejects.toThrow();
    await expect(validateDocument('docx', docxMime, sampleDocx({ 'word/embeddings/package.dat': 'fixture' }))).rejects.toThrow();
    await expect(validateDocument('docx', docxMime, sampleDocx({ 'word/document.xml': 'x'.repeat(8 * 1024 * 1024 + 1) }))).rejects.toThrow();
  });

  it.each([['report.pdf', 'application/pdf', samplePdf], ['report.docx', docxMime, sampleDocx()]] as const)(
    'serves %s only as an authenticated attachment and rechecks membership on every read', async (name, type, bytes) => {
      const server = await createTestServer();
      const token = await login(server);
      const channel = await firstChannelId(server.app, token);
      const headers = { Authorization: 'Bearer ' + token };
      const form = new FormData();
      form.set('channel_id', channel);
      form.set('files', new File([Uint8Array.from(bytes)], name, { type }));
      const response = await server.app.request('/api/v4/files', { method: 'POST', headers, body: form });
      expect(response.status).toBe(201);
      const { file_infos: [file] } = await response.json() as { file_infos: [{ id: string; user_id: string }] };
      expect(file).toMatchObject({ mime_type: type, has_preview_image: false, name });
      const path = '/api/v4/files/' + file.id;
      const post = await server.app.request('/api/v4/posts', { method: 'POST', headers: bearer(token),
        body: JSON.stringify({ channel_id: channel, message: 'Attachment', file_ids: [file.id] }) });
      expect(post.status).toBe(201);
      for (const suffix of ['', '/thumbnail', '/preview']) {
        const download = await server.app.request(path + suffix, { headers });
        expect(download.status).toBe(200);
        expect(download.headers.get('Content-Disposition')).toContain('attachment');
        expect(download.headers.get('Content-Type')).toBe('application/octet-stream');
        expect(download.headers.get('X-Content-Type-Options')).toBe('nosniff');
        expect(Buffer.from(await download.arrayBuffer())).toEqual(bytes);
      }
      await server.store.write(state => {
        state.channelMembers = state.channelMembers.filter(item => item.channelId !== channel || item.userId !== file.user_id);
      });
      for (const suffix of ['', '/info', '/thumbnail', '/preview']) {
        expect((await server.app.request(path + suffix, { headers })).status).toBe(404);
      }
      expect((await server.app.request(path, { method: 'HEAD', headers })).status).toBe(404);
      await server.abuseControl.close();
      await server.store.close();
    });
});
