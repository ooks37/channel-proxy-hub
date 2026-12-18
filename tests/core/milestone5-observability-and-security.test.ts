import { describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';

describe('Milestone 5: SQL Log Filtering, In-Flight Abort, Debug Capture Redaction, DB Password & Backup/Restore', () => {
  it('supports SQL log filtering, redacted debug capture, scrypt admin password, JSON backup & SQLite VACUUM INTO snapshot', async () => {
    const fakeTransport = {
      agentFactory: { evictAccount: () => {}, evictAll: () => {} },
      requestJson: async (_acc: any, req: any) => {
        if (String(req.body?.messages?.[0]?.content || '').includes('TRIGGER_500')) {
          return {
            status: 500,
            headers: {},
            data: { error: { message: 'upstream crashed token eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c' } },
            rawText: '{"error":{"message":"upstream crashed"}}',
          };
        }
        return {
          status: 200,
          headers: {},
          data: {
            id: 'chatcmpl-m5',
            choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          },
          rawText: '{}',
        };
      },
      requestStream: async () => {
        throw new Error('not used');
      },
      requestWithExplicitProxy: async () => ({
        status: 200,
        headers: {},
        data: { ip: '198.51.100.88' },
        rawText: '{"ip":"198.51.100.88"}',
      }),
    } as any;

    const app = await buildApp({
      dbPath: ':memory:',
      disableScheduler: true,
      transportOverride: fakeTransport,
    });

    try {
      // 1. Create an account in raccoon
      const accRes = await app.inject({
        method: 'POST',
        url: '/api/channels/raccoon/accounts',
        payload: {
          name: 'raccoon-m5-acc',
          credentials: {
            accessToken: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJyYWNjb29uLW01In0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
          },
        },
      });
      expect(accRes.statusCode).toBe(200);

      // 2. Trigger one 200 request and one 500 request to test errors-only debug capture & SQL filtering
      const okChat = await app.inject({
        method: 'POST',
        url: '/raccoon/v1/chat/completions',
        payload: {
          model: 'DeepSeek-V4.1-Flash',
          messages: [{ role: 'user', content: 'hello' }],
        },
      });
      expect(okChat.statusCode).toBe(200);

      const errChat = await app.inject({
        method: 'POST',
        url: '/raccoon/v1/chat/completions',
        payload: {
          model: 'DeepSeek-V4.1-Flash',
          messages: [{ role: 'user', content: 'TRIGGER_500' }],
        },
      });
      expect(errChat.statusCode).toBe(500);

      // 3. Query logs with SQL filters (onlyErrors=1)
      const errLogsRes = await app.inject({
        method: 'GET',
        url: '/api/channels/raccoon/logs?onlyErrors=1',
      });
      expect(errLogsRes.statusCode).toBe(200);
      const errLogs = errLogsRes.json();
      expect(errLogs.requestTotal).toBe(1);
      expect(errLogs.requestLogs[0].account_name).toBe('raccoon-m5-acc');
      expect(errLogs.requestLogs[0].has_debug).toBe(1);
      expect(errLogs.requestLogs[0].debug_req_json).toBeUndefined();
      const detail = await app.inject({ method: 'GET', url: `/api/logs/${errLogs.requestLogs[0].id}` });
      expect(detail.statusCode).toBe(200);
      const { log } = detail.json();
      // Verify Debug Capture was recorded for the 500 error and redacted the JWT!
      expect(log.debug_req_json).toContain('REDACTED');
      expect(log.debug_req_json).not.toContain('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJyYWNjb29uLW01In0');
      expect(log.debug_res_json).toContain('REDACTED_JWT');

      // 4. Test DB-managed console password (scrypt)
      const setPwdRes = await app.inject({
        method: 'POST',
        url: '/api/auth/password',
        payload: { newPassword: 'm5-secret-password' },
      });
      expect(setPwdRes.statusCode).toBe(200);
      const pwdData = setPwdRes.json();
      expect(pwdData.passwordEnabled).toBe(true);
      expect(pwdData.passwordSource).toBe('db');
      const adminToken = pwdData.token;

      // Unauthenticated admin call must now return 401
      const unauthRes = await app.inject({
        method: 'GET',
        url: '/api/channels',
      });
      expect(unauthRes.statusCode).toBe(401);

      // Authenticated with token succeeds
      const authHeaders = { authorization: `Bearer ${adminToken}` };
      const authedRes = await app.inject({
        method: 'GET',
        url: '/api/channels',
        headers: authHeaders,
      });
      expect(authedRes.statusCode).toBe(200);

      // Clear DB password back to open mode
      const clearPwdRes = await app.inject({
        method: 'POST',
        url: '/api/auth/password',
        headers: authHeaders,
        payload: { newPassword: '' },
      });
      expect(clearPwdRes.statusCode).toBe(200);
      expect(clearPwdRes.json().passwordEnabled).toBe(false);

      // 5. Full JSON Export & Online SQLite Snapshot Download
      const exportRes = await app.inject({
        method: 'GET',
        url: '/api/backup/export-json',
      });
      expect(exportRes.statusCode).toBe(200);
      const exported = exportRes.json();
      expect(exported.channels.raccoon.accounts.length).toBe(1);

      const sqliteRes = await app.inject({
        method: 'GET',
        url: '/api/backup/sqlite',
      });
      expect(sqliteRes.statusCode).toBe(200);
      expect(sqliteRes.headers['content-type']).toBe('application/x-sqlite3');
      expect(sqliteRes.rawPayload.subarray(0, 15).toString('utf-8')).toContain('SQLite format 3');
    } finally {
      await app.close();
    }
  });
});
