import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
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
      assert.equal(res.status, 403);
      assert.equal(res.json.ok, false);
      assert.equal(res.json.code, 'bridge_token_not_configured');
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
      assert.equal(noHeader.status, 401);

      // Wrong Bearer token -> 401
      const wrongTok = await bridgeJsonCall({
        port: svc.port,
        method: 'POST',
        path: '/botmux/im-user-bridge/send',
        token: 'wrong-token-value',
        body: { chatId: 'oc_1', scope: 'chat', text: 'hi' },
      });
      assert.equal(wrongTok.status, 401);

      // Missing X-Botmux-Plugin-Id -> 401
      const missingPluginId = await bridgeJsonCall({
        port: svc.port,
        method: 'GET',
        path: '/botmux/im-user-bridge/status',
        token: BRIDGE_TOKEN,
        pluginId: null,
      });
      assert.equal(missingPluginId.status, 401);
      assert.equal(missingPluginId.json.code, 'invalid_plugin_id');

      // Mismatched X-Botmux-Plugin-Id -> 401
      const wrongPluginId = await bridgeJsonCall({
        port: svc.port,
        method: 'GET',
        path: '/botmux/im-user-bridge/status',
        token: BRIDGE_TOKEN,
        pluginId: 'wrong-plugin',
      });
      assert.equal(wrongPluginId.status, 401);
      assert.equal(wrongPluginId.json.code, 'invalid_plugin_id');

      // Origin header -> 403
      const withOrigin = await bridgeJsonCall({
        port: svc.port,
        method: 'GET',
        path: '/botmux/im-user-bridge/status',
        token: BRIDGE_TOKEN,
        extraHeaders: { Origin: 'https://evil.example' },
      });
      assert.equal(withOrigin.status, 403);

      // Bridge token MUST NOT unlock /api/status control routes
      const ctrlAttempt = await bridgeJsonCall({
        port: svc.port,
        method: 'GET',
        path: '/api/status',
        token: BRIDGE_TOKEN,
      });
      assert.equal(ctrlAttempt.status, 401);

      // Valid Bearer token -> 200 not_configured
      const ok = await bridgeJsonCall({
        port: svc.port,
        method: 'GET',
        path: '/botmux/im-user-bridge/status',
        token: BRIDGE_TOKEN,
      });
      assert.equal(ok.status, 200);
      assert.equal(ok.json.ok, true);
      assert.equal(ok.json.ready, false);
      assert.equal(ok.json.reason, 'not_configured');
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
      assert.equal(s1.status, 200);
      assert.equal(s1.json.platform, 'lark');
      assert.equal(s1.json.ready, false);
      assert.equal(s1.json.authenticated, false);
      assert.equal(s1.json.reason, 'not_configured');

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
      assert.equal(s2.status, 200);
      assert.equal(s2.json.ready, false);
      assert.equal(s2.json.authenticated, false);
      assert.equal(s2.json.reason, 'unreachable');
      assert.ok(!s2.rawText.includes(AGENT_TOKEN), 'Agent token must NEVER appear in status response');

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
      assert.equal(s3.status, 200);
      assert.equal(s3.json.ready, false);
      assert.equal(s3.json.authenticated, false);
      assert.equal(s3.json.reason, 'auth_expired');
      assert.ok(!s3.rawText.includes(AGENT_TOKEN));

      // 4. ready & authenticated
      mock.authMode = 'ok';
      mock.resetRequests();
      const s4 = await bridgeJsonCall({
        port: svc.port,
        method: 'GET',
        path: '/botmux/im-user-bridge/status?fresh=1',
        token: BRIDGE_TOKEN,
      });
      assert.equal(s4.status, 200);
      assert.equal(s4.json.ok, true);
      assert.equal(s4.json.platform, 'lark');
      assert.equal(s4.json.ready, true);
      assert.equal(s4.json.authenticated, true);
      assert.equal(s4.json.reason, null);
      assert.deepEqual(s4.json.user, {
        id: '70011223344',
        name: 'Integration User',
        userId: '70011223344',
        avatarUrl: 'https://example.invalid/integration-user.png',
      });
      assert.deepEqual(s4.json.capabilities, ['status', 'send', 'react', 'inbound']);
      assert.equal(typeof s4.json.detail, 'string');
      assert.ok((s4.json.detail as string).length > 0);
      assert.ok(!s4.rawText.includes(AGENT_TOKEN));

      // Verify X-Open-Lark-Account header was forwarded on both /capabilities and /me
      const capReq = mock.requests.find(r => r.pathname === '/agent/v1/capabilities');
      const meReq = mock.requests.find(r => r.pathname === '/agent/v1/me');
      assert.equal(capReq?.headers['x-open-lark-account'], '2');
      assert.equal(meReq?.headers['x-open-lark-account'], '2');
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
      assert.equal(chatSend1.status, 200);
      assert.equal(chatSend1.json.ok, true);
      assert.equal(chatSend1.json.platform, 'lark');
      assert.ok(typeof chatSend1.json.messageId === 'string' && chatSend1.json.messageId.length > 0);
      assert.equal(typeof chatSend1.json.sentAt, 'number');
      assert.ok((chatSend1.json.sentAt as number) > 0);
      assert.equal(mock.sentMessages.length, 1);
      assert.equal(mock.sentMessages[0]!.kind, 'chat');
      assert.equal(mock.sentMessages[0]!.targetId, '7620761272321100754');
      assert.equal(mock.sentMessages[0]!.body.text, '@ReviewBot Please check the build status');
      assert.equal(mock.sentMessages[0]!.body.editorType, 'rich');
      assert.deepEqual(mock.sentMessages[0]!.body.mentions, [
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
      assert.equal(chatSendReplay.status, 200);
      assert.equal(chatSendReplay.json.messageId, chatSend1.json.messageId);
      assert.equal(chatSendReplay.json.deduplicated, true);
      assert.equal(mock.sentMessages.length, 1, 'Replay must NOT produce a duplicate Open Lark POST');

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
      assert.equal(concA.status, 200);
      assert.equal(concB.status, 200);
      assert.equal(concA.json.messageId, concB.json.messageId);
      assert.equal(mock.sentMessages.length, 2, 'Concurrent duplicates must coalesce into one POST');

      // Verify oc_ -> feedId cache prevented redundant /open-chat/ calls!
      const openChatCalls = mock.requests.filter(r =>
        r.pathname.startsWith('/agent/v1/conversations/open-chat/oc_group_review_01'),
      );
      assert.equal(openChatCalls.length, 1, 'oc_ -> feedId should be cached after first lookup');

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
      assert.equal(threadReply1.status, 200);
      assert.equal(threadReply1.json.ok, true);

      const lastSent = mock.sentMessages[mock.sentMessages.length - 1]!;
      assert.equal(lastSent.kind, 'thread');
      assert.equal(lastSent.targetId, '7620761272321100101');
      assert.equal(lastSent.body.replyMode, 'thread');
      assert.equal(lastSent.body.editorType, 'rich');
      assert.equal(lastSent.body.text, '@ReviewBot Looks good to me!');
      assert.deepEqual(lastSent.body.mentions, [
        { userId: '7009998887776665551', name: 'ReviewBot' },
      ]);

      // Verify ZERO mark-read requests were ever made (only allowlisted read-only GET + reply POST) and members cache was reused
      for (const req of mock.requests) {
        assert.ok(
          (req.method === 'GET' && req.pathname.startsWith('/agent/v1/messages/open-message/')) ||
            (req.method === 'GET' && req.pathname === '/agent/v1/conversations/7620761272321100754/messages') ||
            (req.method === 'POST' && req.pathname === '/agent/v1/messages/7620761272321100101/replies'),
          `Unexpected Open Lark request during thread reply (must never call mark-read/ack): ${req.method} ${req.pathname}`,
        );
      }
      assert.equal(
        mock.requests.filter(r => r.pathname.endsWith('/members')).length,
        0,
        'Cached conversation members must be reused on subsequent sends',
      );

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
      assert.equal(threadReply2.status, 200);
      assert.equal(
        mock.requests.filter(r => r.method === 'GET' && r.pathname.endsWith('/messages')).length,
        0,
        'Second reply to cached om_thread_root_01 must hit cache with zero message listing calls',
      );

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
      assert.equal(missingThread.status, 404);
      assert.equal(missingThread.json.ok, false);
      assert.equal(missingThread.json.code, 'thread_root_not_found');
      assert.equal(
        mock.sentMessages.length,
        sentBeforeFail,
        'Failed thread resolution must NEVER fall back to posting to top-level chat',
      );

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
      assert.equal(p2pSend.status, 200);
      const p2pSent = mock.sentMessages[mock.sentMessages.length - 1]!;
      assert.equal(p2pSent.targetId, '7620761272321100999');
      assert.equal(p2pSent.body.text, 'Direct message without at-prefix');
      assert.deepEqual(p2pSent.body.mentions, []);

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
      assert.equal(reactOk.status, 200);
      assert.equal(reactOk.json.ok, true);
      assert.equal(reactOk.json.messageId, '7620761272321100101');
      assert.deepEqual(mock.reactions[0], {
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
      assert.equal(reactMiss.status, 404);
      assert.equal(reactMiss.json.ok, false);
      assert.equal(reactMiss.json.code, 'message_not_found');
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
      assert.equal(res.status, 200);
      assert.equal(mock.sentMessages[0]?.kind, 'thread');
      assert.equal(mock.sentMessages[0]?.targetId, '7620761272321100888');
      assert.equal(
        mock.requests.filter(r => r.pathname.endsWith('/messages')).length,
        0,
        'Direct open-message lookup should avoid scanning conversation messages',
      );
    } finally {
      await svc.close();
      await mock.close();
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });
});
