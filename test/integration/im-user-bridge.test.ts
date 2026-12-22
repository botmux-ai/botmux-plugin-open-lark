import { describe, it, expect } from 'bun:test';
import { promises as fsp } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startOpenLarkService } from '../../src/service/runner.ts';
import { createDefaultConfig } from '../../src/config/schema.ts';
import { savePluginSettings } from '../../src/config/store.ts';
import { loopbackHttpRequest } from '../../src/openlark/client.ts';
import { MockOpenLarkServer } from '../helpers/mock-open-lark.ts';

async function bridgeJsonCall(opts: {
  port: number;
  method: 'GET' | 'POST';
  path: string;
  token?: string;
  pluginId?: string | null;
  body?: unknown;
  extraHeaders?: Record<string, string>;
}): Promise<{ status: number; json: Record<string, unknown>; rawText: string }> {
  const pluginIdHeader: Record<string, string> =
    opts.pluginId === null
      ? {}
      : { 'X-Botmux-Plugin-Id': opts.pluginId ?? 'open-lark' };
  const res = await loopbackHttpRequest({
    host: '127.0.0.1',
    port: opts.port,
    method: opts.method,
    path: opts.path,
    headers: {
      Host: `127.0.0.1:${opts.port}`,
      ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
      ...pluginIdHeader,
      ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(opts.extraHeaders ?? {}),
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    timeoutMs: 10_000,
  });
  const rawText = res.body.toString('utf8');
  return {
    status: res.status,
    json: JSON.parse(rawText) as Record<string, unknown>,
    rawText,
  };
}

describe('imUserBridge v1 end-to-end HTTP integration against Mock Open Lark Server', () => {
  const BRIDGE_TOKEN = 'host-bridge-shared-secret-token-abcdef0123456789';
  const AGENT_TOKEN = 'ol_user_agent_secret_token_must_not_leak_99887766';

  it('enforces strict timingSafeEqual Bearer auth (missing/wrong/unconfigured token -> 401/403) and isolates bridge token from /api/*', async () => {
    const tmp = await fsp.mkdtemp(join(tmpdir(), 'botmux-ol-auth-it-'));
    // 1. Server with NO BOTMUX_PLUGIN_IM_USER_BRIDGE_TOKEN -> fail-closed 403
    const svcNoToken = await startOpenLarkService({
      pluginHome: tmp,
      port: 0,
      imUserBridgeToken: '',
    });
    try {
      const res = await bridgeJsonCall({
        port: svcNoToken.port,
        method: 'GET',
        path: '/botmux/im-user-bridge/status',
        token: BRIDGE_TOKEN,
      });
      expect(res.status).toBe(403);
      expect(res.json.ok).toBe(false);
      expect(res.json.code).toBe('bridge_token_not_configured');
    } finally {
      await svcNoToken.close();
    }

    // 2. Server WITH bridge token configured
    const svc = await startOpenLarkService({
      pluginHome: tmp,
      port: 0,
      imUserBridgeToken: BRIDGE_TOKEN,
    });
    try {
      // Missing Authorization header -> 401
      const noHeader = await bridgeJsonCall({
        port: svc.port,
        method: 'GET',
        path: '/botmux/im-user-bridge/status',
      });
      expect(noHeader.status).toBe(401);

      // Wrong Bearer token -> 401
      const wrongTok = await bridgeJsonCall({
        port: svc.port,
        method: 'POST',
        path: '/botmux/im-user-bridge/send',
        token: 'wrong-token-value',
        body: { chatId: 'oc_1', scope: 'chat', text: 'hi' },
      });
      expect(wrongTok.status).toBe(401);

      // Missing X-Botmux-Plugin-Id -> 401
      const missingPluginId = await bridgeJsonCall({
        port: svc.port,
        method: 'GET',
        path: '/botmux/im-user-bridge/status',
        token: BRIDGE_TOKEN,
        pluginId: null,
      });
      expect(missingPluginId.status).toBe(401);
      expect(missingPluginId.json.code).toBe('invalid_plugin_id');

      // Mismatched X-Botmux-Plugin-Id -> 401
      const wrongPluginId = await bridgeJsonCall({
        port: svc.port,
        method: 'GET',
        path: '/botmux/im-user-bridge/status',
        token: BRIDGE_TOKEN,
        pluginId: 'wrong-plugin',
      });
      expect(wrongPluginId.status).toBe(401);
      expect(wrongPluginId.json.code).toBe('invalid_plugin_id');

      // Origin header -> 403
      const withOrigin = await bridgeJsonCall({
        port: svc.port,
        method: 'GET',
        path: '/botmux/im-user-bridge/status',
        token: BRIDGE_TOKEN,
        extraHeaders: { Origin: 'https://evil.example' },
      });
      expect(withOrigin.status).toBe(403);

      // Bridge token MUST NOT unlock /api/status control routes
      const ctrlAttempt = await bridgeJsonCall({
        port: svc.port,
        method: 'GET',
        path: '/api/status',
        token: BRIDGE_TOKEN,
      });
      expect(ctrlAttempt.status).toBe(401);

      // Valid Bearer token -> 200 not_configured
      const ok = await bridgeJsonCall({
        port: svc.port,
        method: 'GET',
        path: '/botmux/im-user-bridge/status',
        token: BRIDGE_TOKEN,
      });
      expect(ok.status).toBe(200);
      expect(ok.json.ok).toBe(true);
      expect(ok.json.ready).toBe(false);
      expect(ok.json.reason).toBe('not_configured');
    } finally {
      await svc.close();
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('reports all 4 status states (not_configured, unreachable, auth_expired, ready), sends X-Open-Lark-Account, and never leaks Agent Token', async () => {
    const tmp = await fsp.mkdtemp(join(tmpdir(), 'botmux-ol-status-it-'));
    const mock = new MockOpenLarkServer({
      validToken: AGENT_TOKEN,
      expectedAccountIndex: 2,
      user: { id: '70011223344', name: 'Integration User', avatarUrl: 'https://example.invalid/integration-user.png' },
    });
    const mockUrl = await mock.start();

    const svc = await startOpenLarkService({
      pluginHome: tmp,
      port: 0,
      imUserBridgeToken: BRIDGE_TOKEN,
      statusCacheTtlMs: 0,
    });

    try {
      // 1. not_configured
      const s1 = await bridgeJsonCall({
        port: svc.port,
        method: 'GET',
        path: '/botmux/im-user-bridge/status?fresh=1',
        token: BRIDGE_TOKEN,
      });
      expect(s1.status).toBe(200);
      expect(s1.json.platform).toBe('lark');
      expect(s1.json.ready).toBe(false);
      expect(s1.json.authenticated).toBe(false);
      expect(s1.json.reason).toBe('not_configured');

      // 2. unreachable (point to a closed port)
      const closedCfg = createDefaultConfig();
      closedCfg.openLark.baseUrl = 'http://127.0.0.1:1';
      await savePluginSettings(tmp, closedCfg, AGENT_TOKEN);
      await svc.reload();
      const s2 = await bridgeJsonCall({
        port: svc.port,
        method: 'GET',
        path: '/botmux/im-user-bridge/status?fresh=1',
        token: BRIDGE_TOKEN,
      });
      expect(s2.status).toBe(200);
      expect(s2.json.ready).toBe(false);
      expect(s2.json.authenticated).toBe(false);
      expect(s2.json.reason).toBe('unreachable');
      expect(!s2.rawText.includes(AGENT_TOKEN), 'Agent token must NEVER appear in status response').toBeTruthy();

      // 3. auth_expired (401 from Mock Open Lark)
      mock.authMode = 'expired';
      const liveCfg = createDefaultConfig();
      liveCfg.openLark.baseUrl = mockUrl;
      liveCfg.openLark.accountIndex = 2;
      await savePluginSettings(tmp, liveCfg, AGENT_TOKEN);
      await svc.reload();
      const s3 = await bridgeJsonCall({
        port: svc.port,
        method: 'GET',
        path: '/botmux/im-user-bridge/status?fresh=1',
        token: BRIDGE_TOKEN,
      });
      expect(s3.status).toBe(200);
      expect(s3.json.ready).toBe(false);
      expect(s3.json.authenticated).toBe(false);
      expect(s3.json.reason).toBe('auth_expired');
      expect(!s3.rawText.includes(AGENT_TOKEN)).toBeTruthy();

      // 4. ready & authenticated
      mock.authMode = 'ok';
      mock.resetRequests();
      const s4 = await bridgeJsonCall({
        port: svc.port,
        method: 'GET',
        path: '/botmux/im-user-bridge/status?fresh=1',
        token: BRIDGE_TOKEN,
      });
      expect(s4.status).toBe(200);
      expect(s4.json.ok).toBe(true);
      expect(s4.json.platform).toBe('lark');
      expect(s4.json.ready).toBe(true);
      expect(s4.json.authenticated).toBe(true);
      expect(s4.json.reason).toBe(null);
      expect(s4.json.user).toEqual({
        id: '70011223344',
        name: 'Integration User',
        userId: '70011223344',
        avatarUrl: 'https://example.invalid/integration-user.png',
      });
      expect(s4.json.capabilities).toEqual(['status', 'send', 'react', 'inbound']);
      expect(typeof s4.json.detail).toBe('string');
      expect((s4.json.detail as string).length > 0).toBeTruthy();
      expect(!s4.rawText.includes(AGENT_TOKEN)).toBeTruthy();

      // Verify X-Open-Lark-Account header was forwarded on both /capabilities and /me
      const capReq = mock.requests.find(r => r.pathname === '/agent/v1/capabilities');
      const meReq = mock.requests.find(r => r.pathname === '/agent/v1/me');
      expect(capReq?.headers['x-open-lark-account']).toBe('2');
      expect(meReq?.headers['x-open-lark-account']).toBe('2');
    } finally {
      await svc.close();
      await mock.close();
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('handles chat send, oc_->feedId caching, thread anchor resolution across pages, fail-closed 404, @Bot rich mentions, P2P skip, clientRequestId idempotency, and react', async () => {
    const tmp = await fsp.mkdtemp(join(tmpdir(), 'botmux-ol-send-it-'));
    const anchorBaseTime = 1764501000000;
    const mock = new MockOpenLarkServer({
      validToken: AGENT_TOKEN,
      pageSizeOverride: 2, // Force multi-page backward scan
      sendDelayMs: 30, // Exercise in-flight concurrency coalescing
    });

    mock.addConversation({
      openChatId: 'oc_group_review_01',
      feedId: '7620761272321100754',
      chatType: 'group',
      isP2p: false,
      messages: [
        // Older page (page 2 backwards)
        {
          messageId: '7620761272321100101',
          createTimeMs: anchorBaseTime - 500,
          senderName: 'Alice Tester',
          text: 'Please review the bridge thread root message',
        },
        {
          messageId: '7620761272321100102',
          createTimeMs: anchorBaseTime + 10_000,
          senderName: 'Other User',
          text: 'Unrelated middle message',
        },
        // Newest page (tail=1)
        {
          messageId: '7620761272321100103',
          createTimeMs: anchorBaseTime + 20_000,
          senderName: 'Bob',
          text: 'Latest chat message A',
        },
        {
          messageId: '7620761272321100104',
          createTimeMs: anchorBaseTime + 30_000,
          senderName: 'Charlie',
          text: 'Latest chat message B',
        },
      ],
      members: [
        { userId: '7001002003004005001', name: 'Alice Tester', userType: 'user' },
        { userId: '7009998887776665551', openId: 'ou_bot_review', name: 'ReviewBot', userType: 'agent', isBot: true },
        { userId: '7009998887776665552', name: 'OtherBot', userType: 'bot', isBot: true },
      ],
    });

    mock.addConversation({
      openChatId: 'oc_p2p_dm_01',
      feedId: '7620761272321100999',
      chatType: 'p2p',
      isP2p: true,
      messages: [],
      members: [
        { userId: '7001002003004005001', name: 'Alice Tester', userType: 'user' },
        { userId: '7009998887776665551', name: 'ReviewBot', userType: 'agent', isBot: true },
      ],
    });

    const mockUrl = await mock.start();
    const cfg = createDefaultConfig();
    cfg.openLark.baseUrl = mockUrl;
    await savePluginSettings(tmp, cfg, AGENT_TOKEN);

    const svc = await startOpenLarkService({
      pluginHome: tmp,
      port: 0,
      imUserBridgeToken: BRIDGE_TOKEN,
    });

    try {
      // 1. Top-level chat send WITH @Bot mention
      const chatSend1 = await bridgeJsonCall({
        port: svc.port,
        method: 'POST',
        path: '/botmux/im-user-bridge/send',
        token: BRIDGE_TOKEN,
        body: {
          platform: 'lark',
          sessionId: 'sess-1',
          chatId: 'oc_group_review_01',
          scope: 'chat',
          text: 'Please check the build status',
          mentionBot: { enabled: true, botName: 'ReviewBot' },
          clientRequestId: 'req-chat-001',
        },
      });
      expect(chatSend1.status).toBe(200);
      expect(chatSend1.json.ok).toBe(true);
      expect(chatSend1.json.platform).toBe('lark');
      expect(typeof chatSend1.json.messageId === 'string' && chatSend1.json.messageId.length > 0).toBeTruthy();
      expect(typeof chatSend1.json.sentAt).toBe('number');
      expect((chatSend1.json.sentAt as number) > 0).toBeTruthy();
      expect(mock.sentMessages.length).toBe(1);
      expect(mock.sentMessages[0]!.kind).toBe('chat');
      expect(mock.sentMessages[0]!.targetId).toBe('7620761272321100754');
      expect(mock.sentMessages[0]!.body.text).toBe('@ReviewBot Please check the build status');
      expect(mock.sentMessages[0]!.body.editorType).toBe('rich');
      expect(mock.sentMessages[0]!.body.mentions).toEqual([
        { userId: '7009998887776665551', name: 'ReviewBot' },
      ]);

      // 2. Sequential replay of same clientRequestId -> idempotent, zero extra upstream POST
      const chatSendReplay = await bridgeJsonCall({
        port: svc.port,
        method: 'POST',
        path: '/botmux/im-user-bridge/send',
        token: BRIDGE_TOKEN,
        body: {
          platform: 'lark',
          chatId: 'oc_group_review_01',
          scope: 'chat',
          text: 'Please check the build status',
          mentionBot: { enabled: true, botName: 'ReviewBot' },
          clientRequestId: 'req-chat-001',
        },
      });
      expect(chatSendReplay.status).toBe(200);
      expect(chatSendReplay.json.messageId).toBe(chatSend1.json.messageId);
      expect(chatSendReplay.json.deduplicated).toBe(true);
      expect(mock.sentMessages.length, 'Replay must NOT produce a duplicate Open Lark POST').toBe(1);

      // 3. Concurrent in-flight duplicate clientRequestId -> coalesced to 1 upstream POST
      const [concA, concB] = await Promise.all([
        bridgeJsonCall({
          port: svc.port,
          method: 'POST',
          path: '/botmux/im-user-bridge/send',
          token: BRIDGE_TOKEN,
          body: {
            platform: 'lark',
            chatId: 'oc_group_review_01',
            scope: 'chat',
            text: 'Concurrent test',
            clientRequestId: 'req-concurrent-002',
          },
        }),
        bridgeJsonCall({
          port: svc.port,
          method: 'POST',
          path: '/botmux/im-user-bridge/send',
          token: BRIDGE_TOKEN,
          body: {
            platform: 'lark',
            chatId: 'oc_group_review_01',
            scope: 'chat',
            text: 'Concurrent test',
            clientRequestId: 'req-concurrent-002',
          },
        }),
      ]);
      expect(concA.status).toBe(200);
      expect(concB.status).toBe(200);
      expect(concA.json.messageId).toBe(concB.json.messageId);
      expect(mock.sentMessages.length, 'Concurrent duplicates must coalesce into one POST').toBe(2);

      // Verify oc_ -> feedId cache prevented redundant /open-chat/ calls!
      const openChatCalls = mock.requests.filter(r =>
        r.pathname.startsWith('/agent/v1/conversations/open-chat/oc_group_review_01'),
      );
      expect(openChatCalls.length, 'oc_ -> feedId should be cached after first lookup').toBe(1);

      // 4. Thread reply: resolves om_root_01 via multi-page anchor scan & caches om_ -> rootId
      mock.resetRequests();
      const threadReply1 = await bridgeJsonCall({
        port: svc.port,
        method: 'POST',
        path: '/botmux/im-user-bridge/send',
        token: BRIDGE_TOKEN,
        body: {
          platform: 'lark',
          chatId: 'oc_group_review_01',
          scope: 'thread',
          rootMessageId: 'om_thread_root_01',
          rootMessageAnchor: {
            createTimeMs: anchorBaseTime,
            senderName: 'Alice Tester',
            textSnippet: 'Please review the bridge thread root...',
          },
          text: 'Looks good to me!',
          mentionBot: { enabled: true, botName: 'ReviewBot' },
          clientRequestId: 'req-thread-001',
        },
      });
      expect(threadReply1.status).toBe(200);
      expect(threadReply1.json.ok).toBe(true);

      const lastSent = mock.sentMessages[mock.sentMessages.length - 1]!;
      expect(lastSent.kind).toBe('thread');
      expect(lastSent.targetId).toBe('7620761272321100101');
      expect(lastSent.body.replyMode).toBe('thread');
      expect(lastSent.body.editorType).toBe('rich');
      expect(lastSent.body.text).toBe('@ReviewBot Looks good to me!');
      expect(lastSent.body.mentions).toEqual([
        { userId: '7009998887776665551', name: 'ReviewBot' },
      ]);

      // Verify ZERO mark-read requests were ever made (only allowlisted read-only GET + reply POST) and members cache was reused
      for (const req of mock.requests) {
        expect((req.method === 'GET' && req.pathname.startsWith('/agent/v1/messages/open-message/')) ||
            (req.method === 'GET' && req.pathname === '/agent/v1/conversations/7620761272321100754/messages') ||
            (req.method === 'POST' && req.pathname === '/agent/v1/messages/7620761272321100101/replies'), `Unexpected Open Lark request during thread reply (must never call mark-read/ack): ${req.method} ${req.pathname}`).toBeTruthy();
      }
      expect(mock.requests.filter(r => r.pathname.endsWith('/members')).length, 'Cached conversation members must be reused on subsequent sends').toBe(0);

      // 5. Second reply to same om_thread_root_01 hits persistent om_->messageId cache (ZERO /messages scan!)
      mock.resetRequests();
      const threadReply2 = await bridgeJsonCall({
        port: svc.port,
        method: 'POST',
        path: '/botmux/im-user-bridge/send',
        token: BRIDGE_TOKEN,
        body: {
          platform: 'lark',
          chatId: 'oc_group_review_01',
          scope: 'thread',
          rootMessageId: 'om_thread_root_01',
          text: 'Follow-up in cached thread',
        },
      });
      expect(threadReply2.status).toBe(200);
      expect(mock.requests.filter(r => r.method === 'GET' && r.pathname.endsWith('/messages')).length, 'Second reply to cached om_thread_root_01 must hit cache with zero message listing calls').toBe(0);

      // 6. Unmatched thread root -> 404 thread_root_not_found, NEVER posts to top-level chat!
      const sentBeforeFail = mock.sentMessages.length;
      const missingThread = await bridgeJsonCall({
        port: svc.port,
        method: 'POST',
        path: '/botmux/im-user-bridge/send',
        token: BRIDGE_TOKEN,
        body: {
          platform: 'lark',
          chatId: 'oc_group_review_01',
          scope: 'thread',
          rootMessageId: 'om_does_not_exist',
          rootMessageAnchor: {
            createTimeMs: anchorBaseTime,
            senderName: 'Nobody',
            textSnippet: 'Nonexistent root text that matches nothing',
          },
          text: 'Must NOT land in top-level chat!',
        },
      });
      expect(missingThread.status).toBe(404);
      expect(missingThread.json.ok).toBe(false);
      expect(missingThread.json.code).toBe('thread_root_not_found');
      expect(mock.sentMessages.length, 'Failed thread resolution must NEVER fall back to posting to top-level chat').toBe(sentBeforeFail);

      // 7. P2P direct chat skips @Bot prefix even when mentionBot.enabled === true
      const p2pSend = await bridgeJsonCall({
        port: svc.port,
        method: 'POST',
        path: '/botmux/im-user-bridge/send',
        token: BRIDGE_TOKEN,
        body: {
          platform: 'lark',
          chatId: 'oc_p2p_dm_01',
          scope: 'chat',
          text: 'Direct message without at-prefix',
          mentionBot: { enabled: true, botName: 'ReviewBot' },
        },
      });
      expect(p2pSend.status).toBe(200);
      const p2pSent = mock.sentMessages[mock.sentMessages.length - 1]!;
      expect(p2pSent.targetId).toBe('7620761272321100999');
      expect(p2pSent.body.text).toBe('Direct message without at-prefix');
      expect(p2pSent.body.mentions).toEqual([]);

      // 8. React endpoint using cached om_thread_root_01
      const reactOk = await bridgeJsonCall({
        port: svc.port,
        method: 'POST',
        path: '/botmux/im-user-bridge/react',
        token: BRIDGE_TOKEN,
        body: {
          platform: 'lark',
          chatId: 'oc_group_review_01',
          messageId: 'om_thread_root_01',
          emoji: 'THUMBSUP',
        },
      });
      expect(reactOk.status).toBe(200);
      expect(reactOk.json.ok).toBe(true);
      expect(reactOk.json.messageId).toBe('7620761272321100101');
      expect(mock.reactions[0]).toEqual({
        action: 'add',
        messageId: '7620761272321100101',
        emoji: 'THUMBSUP',
      });

      // 9. React on unresolvable message -> 404 message_not_found
      const reactMiss = await bridgeJsonCall({
        port: svc.port,
        method: 'POST',
        path: '/botmux/im-user-bridge/react',
        token: BRIDGE_TOKEN,
        body: {
          platform: 'lark',
          chatId: 'oc_group_review_01',
          messageId: 'om_missing_react_target',
          emoji: 'OK',
        },
      });
      expect(reactMiss.status).toBe(404);
      expect(reactMiss.json.ok).toBe(false);
      expect(reactMiss.json.code).toBe('message_not_found');
    } finally {
      await svc.close();
      await mock.close();
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('uses optional direct /agent/v1/messages/open-message/:id route when exposed by Open Lark', async () => {
    const tmp = await fsp.mkdtemp(join(tmpdir(), 'botmux-ol-direct-om-it-'));
    const mock = new MockOpenLarkServer({
      validToken: AGENT_TOKEN,
      enableDirectOpenMessageRoute: true,
    });
    mock.addConversation({
      openChatId: 'oc_direct_01',
      feedId: '7620761272321100555',
      messages: [
        {
          messageId: '7620761272321100888',
          openMessageId: 'om_direct_lookup_888',
          createTimeMs: 1764501000000,
          text: 'Root message resolved directly',
        },
      ],
      members: [],
    });

    const mockUrl = await mock.start();
    const cfg = createDefaultConfig();
    cfg.openLark.baseUrl = mockUrl;
    await savePluginSettings(tmp, cfg, AGENT_TOKEN);

    const svc = await startOpenLarkService({
      pluginHome: tmp,
      port: 0,
      imUserBridgeToken: BRIDGE_TOKEN,
    });

    try {
      const res = await bridgeJsonCall({
        port: svc.port,
        method: 'POST',
        path: '/botmux/im-user-bridge/send',
        token: BRIDGE_TOKEN,
        body: {
          platform: 'lark',
          chatId: 'oc_direct_01',
          scope: 'thread',
          rootMessageId: 'om_direct_lookup_888',
          text: 'Direct lookup reply',
        },
      });
      expect(res.status).toBe(200);
      expect(mock.sentMessages[0]?.kind).toBe('thread');
      expect(mock.sentMessages[0]?.targetId).toBe('7620761272321100888');
      expect(mock.requests.filter(r => r.pathname.endsWith('/messages')).length, 'Direct open-message lookup should avoid scanning conversation messages').toBe(0);
    } finally {
      await svc.close();
      await mock.close();
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });
});
