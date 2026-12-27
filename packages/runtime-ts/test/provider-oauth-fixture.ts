import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ConfigObject } from '../src/config/decoder.ts';
import type { OAuthName } from '../src/gateway/oauth-contract.ts';

const jwt = (provider: string) => 'synthetic.' + Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: provider + '-account' } })).toString('base64url') + '.synthetic';
export const oauthNames = ['openai_codex', 'github_copilot', 'xai_grok'] as const;

/** A known-server endpoint for synthetic OAuth grants. It never runs a real authorization flow. */
export class OAuthFixture {
  origin = '';
  expirySeconds = 1;
  output = 'synthetic account answer';
  refreshes = new Map<OAuthName, number>();
  challenges = new Map<OAuthName, string>();
  models: { provider: OAuthName; auth: string; body: ConfigObject; path: string }[] = [];
  catalogs = new Map<OAuthName, number>();
  devicePolls = 0;
  exchangeCount = 0;
  interruptRefresh?: () => Promise<void>;
  rejectNextModel?: OAuthName;

  async serve(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
    const url = new URL(request.url!, this.origin);
    const [, raw, ...segments] = url.pathname.split('/');
    if (!oauthNames.includes(raw as OAuthName)) return false;
    const provider = raw as OAuthName, path = '/' + segments.join('/');
    let body = '';
    for await (const chunk of request) body += chunk;
    const form = new URLSearchParams(body);
    const json = (value: object, status = 200) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(value)); };
    if (path === '/.well-known/openid-configuration') {
      json({
        issuer: this.origin,
        authorization_endpoint: this.origin + '/xai_grok/oauth2/authorize',
        token_endpoint: this.origin + '/xai_grok/oauth2/token',
        userinfo_endpoint: this.origin + '/xai_grok/oauth2/userinfo',
      });
    } else if (path === '/oauth/token' || path === '/oauth2/token') {
      if (form.get('grant_type') === 'refresh_token') {
        const count = (this.refreshes.get(provider) ?? 0) + 1;
        this.refreshes.set(provider, count);
        assert.match(form.get('refresh_token') ?? '', /^SYN_REFRESH_/u);
        await this.interruptRefresh?.();
        json({ access_token: `SYN_ACCESS_${provider}_${count}`, refresh_token: `SYN_REFRESH_${provider}_${count}`, expires_in: 3600, id_token: jwt(provider) });
      } else {
        assert.equal(form.get('grant_type'), 'authorization_code');
        assert.equal(form.get('code'), 'synthetic-code');
        const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
        if (this.challenges.has(provider)) assert.equal(challenge, this.challenges.get(provider));
        json({ access_token: `SYN_ACCESS_${provider}_0`, refresh_token: `SYN_REFRESH_${provider}_0`, expires_in: this.expirySeconds, id_token: jwt(provider) });
      }
    } else if (path === '/oauth2/userinfo') {
      assert.match(request.headers.authorization ?? '', /^Bearer SYN_ACCESS_xai_grok_/u);
      json({ sub: 'synthetic-xai-account' });
    } else if (path === '/login/device/code') {
      json({ device_code: 'SYN_DEVICE_SECRET', user_code: 'SYN-CODE', verification_uri: this.origin + '/github_copilot/device', interval: 1, expires_in: 10 });
    } else if (path === '/login/oauth/access_token') {
      assert.equal(form.get('device_code'), 'SYN_DEVICE_SECRET');
      assert.equal(form.get('grant_type'), 'urn:ietf:params:oauth:grant-type:device_code');
      this.devicePolls++;
      json(this.devicePolls === 1 ? { error: 'authorization_pending' } : { access_token: 'SYN_GITHUB_ACCESS', expires_in: 3000 });
    } else if (path === '/user') {
      assert.equal(request.headers.authorization, 'token SYN_GITHUB_ACCESS');
      json({ login: 'synthetic-github-account' });
    } else if (path === '/copilot_internal/v2/token') {
      assert.equal(request.headers.authorization, 'token SYN_GITHUB_ACCESS');
      this.exchangeCount++;
      json({ token: 'SYN_COPILOT_LEASE_' + this.exchangeCount, expires_at: Math.floor(Date.now() / 1000) + 3600 });
    } else if (path.endsWith('/models')) {
      this.catalogs.set(provider, (this.catalogs.get(provider) ?? 0) + 1);
      assert.match(request.headers.authorization ?? '', /^Bearer SYN_(?:ACCESS|COPILOT_LEASE)_/u);
      json({ data: [{ id: 'synthetic-oauth-model', display_name: 'Synthetic account model', model_picker_enabled: true, supported_endpoints: ['/chat/completions'] }] });
    } else if (path.endsWith('/responses') || path.endsWith('/chat/completions')) {
      const auth = request.headers.authorization ?? '';
      assert.match(auth, /^Bearer SYN_(?:ACCESS|COPILOT_LEASE)_/u);
      const parsed = JSON.parse(body);
      this.models.push({ provider, auth, body: parsed, path });
      if (this.rejectNextModel === provider) {
        this.rejectNextModel = undefined;
        json({ error: { code: 'invalid_token', message: 'synthetic model credential rejected' } }, 401);
        return true;
      }
      if (provider === 'openai_codex') assert.equal(request.headers['chatgpt-account-id'], provider + '-account');
      if (provider === 'xai_grok') assert.equal(request.headers['x-xai-token-auth'], 'xai-grok-cli');
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (event: object) => response.write(`data: ${JSON.stringify(event)}\n\n`);
      if (path.endsWith('/responses')) {
        send({ type: 'response.output_text.delta', delta: this.output });
        send({ type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } });
      } else {
        send({ choices: [{ delta: { content: this.output }, finish_reason: null }] });
        send({ choices: [{ delta: {}, finish_reason: 'stop' }] });
      }
      response.end();
    } else {
      throw new Error('unexpected synthetic OAuth request: ' + path);
    }
    return true;
  }
}
