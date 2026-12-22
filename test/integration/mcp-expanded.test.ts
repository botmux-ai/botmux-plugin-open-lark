import { afterAll, beforeAll, beforeEach, describe, it, expect } from 'bun:test';
import { promises as fsp } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  executeMcpTool,
  handleJsonRpcMessage,
  MCP_TOOLS,
  type McpToolCallResult,
} from '../../src/mcp/server.ts';
import { createDefaultConfig } from '../../src/config/schema.ts';
import { savePluginSettings } from '../../src/config/store.ts';
import { MockOpenLarkServer } from '../helpers/mock-open-lark.ts';

const AGENT_TOKEN = 'ol_mcp_expanded_agent_secret_token_must_not_leak_99887766';
const FEED_ID = '7620761272321100950';
const ROOT_ID = '7620761272321100951';
const DOCUMENT_URL = 'https://example.invalid/documents/doc_1';

function textOf(result: McpToolCallResult): string {
  return result.content.map(item => item.text).join('\n');
}

describe('expanded Open Lark stdio MCP tools', () => {
  let tmp: string;
  let mock: MockOpenLarkServer;

  beforeAll(async () => {
    tmp = await fsp.mkdtemp(join(tmpdir(), 'botmux-ol-mcp-expanded-it-'));
    mock = new MockOpenLarkServer({ validToken: AGENT_TOKEN });
    mock.addConversation({
      openChatId: 'oc_mcp_expanded',
      feedId: FEED_ID,
      messages: [{ messageId: ROOT_ID, text: 'MCP target message', createTimeMs: 1764501000000 }],
      members: [],
    });
    const mockUrl = await mock.start();
    const config = createDefaultConfig();
    config.openLark.baseUrl = mockUrl;
    await savePluginSettings(tmp, config, AGENT_TOKEN);
  });

  afterAll(async () => {
    await mock.close();
    await fsp.rm(tmp, { recursive: true, force: true });
  });

  beforeEach(() => {
    mock.resetRequests();
    mock.responseOverrides.clear();
    mock.sentMessages.length = 0;
    mock.sentImages.length = 0;
    mock.sentFiles.length = 0;
    mock.reactions.length = 0;
  });

  it('keeps the original six tools compatible, adds unique structured schemas, and syncs serverInfo.version', async () => {
    expect(MCP_TOOLS.length).toBe(35);
    expect(MCP_TOOLS.slice(0, 6).map(tool => tool.name)).toEqual([
      'open_lark_status',
      'open_lark_resolve_chat',
      'open_lark_list_messages',
      'open_lark_list_members',
      'open_lark_send_message',
      'open_lark_add_reaction',
    ]);
    expect(new Set(MCP_TOOLS.map(tool => tool.name)).size).toBe(MCP_TOOLS.length);
    for (const tool of MCP_TOOLS) {
      expect(tool.inputSchema.type).toBe('object');
      expect(tool.inputSchema.additionalProperties).toBe(false);
      expect(tool.description.length > 20).toBeTruthy();
    }
    const send = MCP_TOOLS.find(tool => tool.name === 'open_lark_send_message')!;
    expect(send.inputSchema.required).toEqual(['chatId', 'scope', 'text']);
    const sendProperties = send.inputSchema.properties as Record<string, unknown>;
    for (const property of ['replyToMessageId', 'replyToAnchor', 'attachments', 'mentionBot', 'clientRequestId']) {
      expect(Object.hasOwn(sendProperties, property)).toBeTruthy();
    }
    for (const name of [
      'open_lark_remove_reaction',
      'open_lark_add_document_comment',
      'open_lark_create_calendar_event',
      'open_lark_create_mail_draft',
      'open_lark_create_todo',
      'open_lark_complete_todo',
    ]) {
      const tool = MCP_TOOLS.find(candidate => candidate.name === name)!;
      expect((tool.inputSchema.required as string[]).includes('confirm')).toBeTruthy();
      const properties = tool.inputSchema.properties as Record<string, { const?: boolean }>;
      expect(properties.confirm?.const).toBe(true);
    }

    const threadSchema = MCP_TOOLS.find(tool => tool.name === 'open_lark_get_thread')!;
    const threadProperties = threadSchema.inputSchema.properties as Record<string, unknown>;
    expect(Object.hasOwn(threadProperties, 'beforePosition')).toBeTruthy();
    expect(Object.hasOwn(threadProperties, 'cursor')).toBe(false);
    const completeSchema = MCP_TOOLS.find(tool => tool.name === 'open_lark_complete_todo')!;
    expect(Object.hasOwn(completeSchema.inputSchema.properties as Record<string, unknown>, 'assigneeId')).toBeTruthy();

    const packageJson = JSON.parse(
      await fsp.readFile(resolve(import.meta.dirname, '..', '..', 'package.json'), 'utf8'),
    ) as { version: string };
    const initialized = await handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05' },
    });
    const result = initialized?.result as { serverInfo: { version: string } };
    expect(result.serverInfo.version).toBe(packageJson.version);
  });

  it('calls every added tool through its verified route with bounded redacted JSON output', async () => {
    const cases: Array<{
      name: string;
      args: Record<string, unknown>;
      method: string;
      path: string;
    }> = [
      { name: 'open_lark_list_conversations', args: {}, method: 'GET', path: '/agent/v1/conversations' },
      { name: 'open_lark_get_message', args: { messageId: ROOT_ID }, method: 'GET', path: `/agent/v1/messages/${ROOT_ID}` },
      { name: 'open_lark_get_thread', args: { messageId: ROOT_ID, beforePosition: '41', limit: 25 }, method: 'GET', path: `/agent/v1/messages/${ROOT_ID}/thread` },
      { name: 'open_lark_get_message_context', args: { messageId: ROOT_ID, before: 2, after: 2 }, method: 'GET', path: `/agent/v1/messages/${ROOT_ID}/context` },
      { name: 'open_lark_remove_reaction', args: { messageId: ROOT_ID, emoji: 'OK', confirm: true }, method: 'DELETE', path: `/agent/v1/messages/${ROOT_ID}/reactions/OK` },
      { name: 'open_lark_search', args: { query: 'release plan' }, method: 'GET', path: '/agent/v1/search' },
      { name: 'open_lark_search_messages', args: { query: '', chatId: FEED_ID, startTime: 1764500000, endTime: 1764502000 }, method: 'POST', path: '/agent/v1/search/page' },
      { name: 'open_lark_search_people', args: { query: 'test person' }, method: 'GET', path: '/agent/v1/search/people' },
      { name: 'open_lark_search_documents', args: { query: 'design document' }, method: 'GET', path: '/agent/v1/search/documents' },
      { name: 'open_lark_read_document', args: { url: DOCUMENT_URL }, method: 'GET', path: '/agent/v1/documents/read' },
      { name: 'open_lark_list_recent_documents', args: {}, method: 'GET', path: '/agent/v1/documents/recent' },
      { name: 'open_lark_list_document_comments', args: { url: DOCUMENT_URL }, method: 'GET', path: '/agent/v1/documents/comments' },
      { name: 'open_lark_add_document_comment', args: { url: DOCUMENT_URL, content: 'Review comment', confirm: true }, method: 'POST', path: '/agent/v1/documents/comments' },
      { name: 'open_lark_list_calendars', args: {}, method: 'GET', path: '/agent/v1/calendar/calendars' },
      { name: 'open_lark_get_calendar_week', args: { start: '2026-01-05', end: '2026-01-12' }, method: 'GET', path: '/agent/v1/calendar/week' },
      { name: 'open_lark_search_calendar', args: { query: 'planning', start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' }, method: 'GET', path: '/agent/v1/calendar/search' },
      { name: 'open_lark_get_calendar_event', args: { eventId: 'event_1' }, method: 'GET', path: '/agent/v1/calendar/event/event_1' },
      { name: 'open_lark_get_free_busy', args: { start: '2026-01-05T00:00:00Z', end: '2026-01-06T00:00:00Z', userIds: ['7001', '7002'] }, method: 'GET', path: '/agent/v1/calendar/free-busy' },
      { name: 'open_lark_create_calendar_event', args: { calendarId: 'calendar_1', title: 'Planning', startAt: '2026-01-05T01:00:00Z', endAt: '2026-01-05T02:00:00Z', description: 'Plan milestones', location: 'Online', attendeeUserIds: ['7001'], attendeeEmails: ['guest@example.invalid'], confirm: true }, method: 'POST', path: '/agent/v1/calendar/events' },
      { name: 'open_lark_list_mail_threads', args: {}, method: 'GET', path: '/agent/v1/mail/threads' },
      { name: 'open_lark_search_mail', args: { query: 'quarterly plan' }, method: 'GET', path: '/agent/v1/mail/search' },
      { name: 'open_lark_get_mail_thread', args: { threadId: 'thread_1' }, method: 'GET', path: '/agent/v1/mail/threads/thread_1' },
      { name: 'open_lark_get_mail_message', args: { messageId: 'mail_1' }, method: 'GET', path: '/agent/v1/mail/messages/mail_1' },
      { name: 'open_lark_create_mail_draft', args: { to: [{ address: 'recipient@example.invalid', name: 'Recipient' }], cc: [{ address: 'copy@example.invalid' }], subject: 'Draft only', text: 'Draft body', confirm: true }, method: 'POST', path: '/agent/v1/mail/drafts' },
      { name: 'open_lark_list_todos', args: { count: 5 }, method: 'GET', path: '/agent/v1/todos' },
      { name: 'open_lark_search_todos', args: { query: 'release' }, method: 'GET', path: '/agent/v1/todos/search' },
      { name: 'open_lark_get_todo', args: { guid: 'todo_1' }, method: 'GET', path: '/agent/v1/todos/todo_1/detail' },
      { name: 'open_lark_create_todo', args: { summary: 'Prepare release checklist', description: 'Check artifacts', dueAt: '2026-01-06T09:00:00+08:00', assigneeIds: ['7001'], confirm: true }, method: 'POST', path: '/agent/v1/todos/compose' },
      { name: 'open_lark_complete_todo', args: { guid: 'todo_1', completed: true, scope: 'self', confirm: true }, method: 'POST', path: '/agent/v1/todos/todo_1/complete' },
    ];

    for (const testCase of cases) {
      mock.setResponse(testCase.method, testCase.path, {
        ok: true,
        agentToken: AGENT_TOKEN,
        source: 'mock',
      });
      const result = await executeMcpTool(testCase.name, testCase.args, { pluginHome: tmp });
      expect(result.isError, `${testCase.name}: ${textOf(result)}`).toBe(undefined);
      expect(!textOf(result).includes(AGENT_TOKEN), `${testCase.name} must redact secrets`).toBeTruthy();
      if (testCase.name !== 'open_lark_remove_reaction') {
        expect(textOf(result).includes('[REDACTED]'), `${testCase.name} must exercise redacted output`).toBeTruthy();
      }
      expect(mock.requests.some(request => request.method === testCase.method && request.pathname === testCase.path), `${testCase.name} did not call ${testCase.method} ${testCase.path}`).toBeTruthy();
      expect(Buffer.byteLength(textOf(result), 'utf8') <= 64 * 1024).toBeTruthy();
    }

    const searchRequest = mock.requests.find(
      request => request.method === 'POST' && request.pathname === '/agent/v1/search/page',
    );
    expect(searchRequest?.body).toEqual({
      tab: 'messages',
      query: '',
      feedId: FEED_ID,
      startTime: 1764500000,
      endTime: 1764502000,
      allHistory: true,
      limit: 50,
    });
    const requestFor = (method: string, path: string) =>
      mock.requests.find(request => request.method === method && request.pathname === path);
    expect(requestFor('POST', '/agent/v1/mail/drafts')?.body).toEqual({
      to: [{ address: 'recipient@example.invalid', name: 'Recipient' }],
      cc: [{ address: 'copy@example.invalid' }],
      subject: 'Draft only',
      html: 'Draft body',
    });
    expect(requestFor('POST', '/agent/v1/documents/comments')?.body).toEqual({
      url: DOCUMENT_URL,
      content: 'Review comment',
    });
    expect(requestFor('POST', '/agent/v1/calendar/events')?.body).toEqual({
      calendarId: 'calendar_1',
      title: 'Planning',
      startAt: '2026-01-05T01:00:00Z',
      endAt: '2026-01-05T02:00:00Z',
      description: 'Plan milestones',
      location: 'Online',
      attendeeUserIds: ['7001'],
      attendeeEmails: ['guest@example.invalid'],
    });
    expect(requestFor('POST', '/agent/v1/todos/compose')?.body).toEqual({
      summary: 'Prepare release checklist',
      description: 'Check artifacts',
      dueAt: '2026-01-06T09:00:00+08:00',
      assigneeIds: ['7001'],
    });
    expect(requestFor('POST', '/agent/v1/todos/todo_1/complete')?.body).toEqual({
      completed: true,
      scope: 'self',
    });
    expect(requestFor('GET', `/agent/v1/messages/${ROOT_ID}/thread`)?.query).toEqual({
      beforePosition: '41',
      limit: '25',
    });
    expect(requestFor('GET', '/agent/v1/calendar/week')?.query).toEqual({
      start: '2026-01-05',
      end: '2026-01-12',
    });
    expect(requestFor('GET', '/agent/v1/calendar/search')?.query).toEqual({
      q: 'planning',
      start: '2026-01-01T00:00:00Z',
      end: '2026-02-01T00:00:00Z',
    });
    expect(requestFor('GET', '/agent/v1/calendar/free-busy')?.query).toEqual({
      start: '2026-01-05T00:00:00Z',
      end: '2026-01-06T00:00:00Z',
      userIds: '7001,7002',
    });
    expect(requestFor('GET', '/agent/v1/todos')?.query).toEqual({ count: '5' });

    const draftPaths = mock.requests.filter(request => request.pathname.startsWith('/agent/v1/mail/'));
    expect(draftPaths.every(request => !/\/send|\/deliver/.test(request.pathname))).toBeTruthy();
  });

  it('requires explicit confirmation for new writes and returns redacted bounded upstream errors', async () => {
    const beforeDrafts = mock.requests.filter(request => request.pathname === '/agent/v1/mail/drafts').length;
    const denied = await executeMcpTool('open_lark_create_mail_draft', {
      to: [{ address: 'recipient@example.invalid' }],
      subject: 'Not approved',
    }, { pluginHome: tmp });
    expect(denied.isError).toBe(true);
    expect(textOf(denied).includes('confirmation_required')).toBeTruthy();
    expect(mock.requests.filter(request => request.pathname === '/agent/v1/mail/drafts').length).toBe(beforeDrafts);

    mock.setResponse('GET', '/agent/v1/documents/read', {
      code: 'upstream_failure',
      message: `Upstream rejected request with token ${AGENT_TOKEN}`,
    }, 500);
    const failed = await executeMcpTool('open_lark_read_document', { url: DOCUMENT_URL }, { pluginHome: tmp });
    expect(failed.isError).toBe(true);
    expect(textOf(failed).includes('upstream_failure')).toBeTruthy();
    expect(!textOf(failed).includes(AGENT_TOKEN)).toBeTruthy();
    expect(Buffer.byteLength(textOf(failed), 'utf8') <= 8 * 1024).toBeTruthy();
  });

  it('rejects legacy field shapes and out-of-range contract inputs before making upstream calls', async () => {
    const cases: Array<{ name: string; args: Record<string, unknown>; path: string }> = [
      {
        name: 'open_lark_create_mail_draft',
        args: { to: ['recipient@example.invalid'], subject: 'Legacy recipients', confirm: true },
        path: '/agent/v1/mail/drafts',
      },
      {
        name: 'open_lark_add_document_comment',
        args: { url: DOCUMENT_URL, text: 'Legacy text field', confirm: true },
        path: '/agent/v1/documents/comments',
      },
      {
        name: 'open_lark_create_calendar_event',
        args: {
          calendarId: 'calendar_1',
          title: 'x'.repeat(501),
          startAt: '2026-01-05T01:00:00Z',
          endAt: '2026-01-05T02:00:00Z',
          confirm: true,
        },
        path: '/agent/v1/calendar/events',
      },
      {
        name: 'open_lark_create_todo',
        args: { title: 'Legacy title field', confirm: true },
        path: '/agent/v1/todos/compose',
      },
      {
        name: 'open_lark_create_todo',
        args: { summary: 'Invalid due date', dueAt: '2026-01-06', confirm: true },
        path: '/agent/v1/todos/compose',
      },
      {
        name: 'open_lark_get_calendar_week',
        args: { date: '2026-01-05' },
        path: '/agent/v1/calendar/week',
      },
      {
        name: 'open_lark_get_free_busy',
        args: {
          start: '2026-01-05T00:00:00Z',
          end: '2026-01-06T00:00:00Z',
          userIds: Array.from({ length: 21 }, (_, index) => String(7000 + index)),
        },
        path: '/agent/v1/calendar/free-busy',
      },
      {
        name: 'open_lark_search_calendar',
        args: { query: 'x'.repeat(201) },
        path: '/agent/v1/calendar/search',
      },
      {
        name: 'open_lark_list_todos',
        args: { count: 0 },
        path: '/agent/v1/todos',
      },
      {
        name: 'open_lark_read_document',
        args: { token: 'legacy_token' },
        path: '/agent/v1/documents/read',
      },
    ];
    for (const testCase of cases) {
      const beforeCount = mock.requests.length;
      const result = await executeMcpTool(testCase.name, testCase.args, { pluginHome: tmp });
      expect(result.isError, `${testCase.name} should reject invalid contract input`).toBe(true);
      expect(mock.requests.length, `${testCase.name} must fail before upstream I/O`).toBe(beforeCount);
      expect(!mock.requests.some(request => request.pathname === testCase.path)).toBeTruthy();
    }
  });

  it('maps plain-text draft bodies to escaped html with line breaks and passes direct html through unchanged', async () => {
    mock.setResponse('POST', '/agent/v1/mail/drafts', { ok: true, draftId: 'draft_1' });
    const textResult = await executeMcpTool('open_lark_create_mail_draft', {
      to: [{ address: 'recipient@example.invalid' }],
      subject: 'Escaped text',
      text: '  <b>first</b> & "second"\r\nThird \'quote\'\n',
      confirm: true,
    }, { pluginHome: tmp });
    expect(textResult.isError, textOf(textResult)).toBe(undefined);
    const textRequest = mock.requests.find(request => request.pathname === '/agent/v1/mail/drafts');
    expect(textRequest).toBeTruthy();
    if (!textRequest) throw new Error('expected mail drafts request');
    const textBody = textRequest.body as Record<string, unknown>;
    expect(textBody.html).toBe('  &lt;b&gt;first&lt;/b&gt; &amp; &quot;second&quot;<br>Third &#39;quote&#39;<br>');
    expect(Object.hasOwn(textBody, 'text')).toBe(false);

    const rawHtml = '  <p>Keep &amp; intact</p>\n';
    const htmlResult = await executeMcpTool('open_lark_create_mail_draft', {
      to: [{ address: 'recipient@example.invalid' }],
      subject: 'Direct html',
      text: 'Ignored when html is explicit',
      html: rawHtml,
      confirm: true,
    }, { pluginHome: tmp });
    expect(htmlResult.isError, textOf(htmlResult)).toBe(undefined);
    const requests = mock.requests.filter(request => request.pathname === '/agent/v1/mail/drafts');
    const htmlBody = requests[1]?.body as Record<string, unknown>;
    expect(htmlBody.html).toBe(rawHtml);
    expect(Object.hasOwn(htmlBody, 'text')).toBe(false);
  });

  it('requires assigneeId for assignee-scope todo completion and forwards it when present', async () => {
    const missing = await executeMcpTool('open_lark_complete_todo', {
      guid: 'todo_1',
      scope: 'assignee',
      confirm: true,
    }, { pluginHome: tmp });
    expect(missing.isError).toBe(true);
    expect(textOf(missing).includes('assigneeId')).toBeTruthy();
    expect(mock.requests.length).toBe(0);

    mock.setResponse('POST', '/agent/v1/todos/todo_1/complete', { ok: true });
    const completed = await executeMcpTool('open_lark_complete_todo', {
      guid: 'todo_1',
      scope: 'assignee',
      assigneeId: '7001',
      confirm: true,
    }, { pluginHome: tmp });
    expect(completed.isError, textOf(completed)).toBe(undefined);
    expect(mock.requests[0]?.body).toEqual({
      completed: true,
      scope: 'assignee',
      assigneeId: '7001',
    });
  });

  it('truncates large successful responses while preserving valid JSON and redaction', async () => {
    mock.setResponse('GET', '/agent/v1/documents/recent', {
      documents: [{ title: 'large', body: 'x'.repeat(100_000), agentToken: AGENT_TOKEN }],
    });
    const result = await executeMcpTool('open_lark_list_recent_documents', {}, { pluginHome: tmp });
    expect(result.isError).toBe(undefined);
    const text = textOf(result);
    expect(Buffer.byteLength(text, 'utf8') <= 64 * 1024).toBeTruthy();
    const parsed = JSON.parse(text) as { truncated: boolean; originalBytes: number; preview: string };
    expect(parsed.truncated).toBe(true);
    expect(parsed.originalBytes > 100_000).toBeTruthy();
    expect(parsed.preview.length > 0).toBeTruthy();
    expect(!text.includes(AGENT_TOKEN)).toBeTruthy();
  });

  it('supports safe local paths and base64 attachments while rejecting unsafe paths', async () => {
    const filePath = join(tmp, 'safe-attachment.txt');
    const bytes = Buffer.from('Safe local attachment\n');
    await fsp.writeFile(filePath, bytes, { mode: 0o600 });
    const fileResult = await executeMcpTool('open_lark_send_message', {
      chatId: FEED_ID,
      scope: 'chat',
      text: '',
      attachments: [{ kind: 'file', path: filePath, mimeType: 'text/plain' }],
    }, { pluginHome: tmp });
    expect(fileResult.isError, textOf(fileResult)).toBe(undefined);
    expect(mock.sentFiles.length).toBe(1);
    expect(mock.sentFiles[0]?.bytes).toEqual(bytes);
    expect(mock.sentFiles[0]?.query.name).toBe('safe-attachment.txt');

    const imageResult = await executeMcpTool('open_lark_send_message', {
      chatId: FEED_ID,
      scope: 'chat',
      text: '',
      attachments: [{
        kind: 'image',
        name: 'pixel.png',
        mimeType: 'image/png',
        dataBase64: Buffer.from('image-bytes').toString('base64'),
      }],
    }, { pluginHome: tmp });
    expect(imageResult.isError, textOf(imageResult)).toBe(undefined);
    expect(mock.sentImages.length).toBe(1);

    const relative = await executeMcpTool('open_lark_send_message', {
      chatId: FEED_ID,
      scope: 'chat',
      text: '',
      attachments: [{ kind: 'file', path: 'relative.txt', mimeType: 'text/plain' }],
    }, { pluginHome: tmp });
    expect(relative.isError).toBe(true);
    expect(mock.sentFiles.length).toBe(1);

    const linkPath = join(tmp, 'unsafe-link.txt');
    await fsp.symlink(filePath, linkPath);
    const symlink = await executeMcpTool('open_lark_send_message', {
      chatId: FEED_ID,
      scope: 'chat',
      text: '',
      attachments: [{ kind: 'file', path: linkPath, mimeType: 'text/plain' }],
    }, { pluginHome: tmp });
    expect(symlink.isError).toBe(true);
    expect(mock.sentFiles.length).toBe(1);
  });
});
