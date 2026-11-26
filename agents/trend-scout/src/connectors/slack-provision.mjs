import {createHash} from 'node:crypto';
import {credential, jsonResponse} from './provider.mjs';
import {provisionSlackPortrait} from './slack-oauth.mjs';
import {slackSetupManifest} from './slack-socket.mjs';
import {requireValue} from '../protocol.mjs';

const appPattern = /^A[A-Z0-9]+$/u;

export function browserSlackManifest(role, origin, appId) {
  const url = new URL(origin);
  requireValue(url.protocol === 'https:' && url.origin === origin, 'invalid-slack-origin');
  const manifest = slackSetupManifest(role);
  manifest.oauth_config.redirect_urls = [origin + '/slack/callback'];
  manifest.settings = {org_deploy_enabled:false, socket_mode_enabled:false, token_rotation_enabled:false};
  if (appId !== undefined) {
    requireValue(appPattern.test(appId), 'invalid-slack-app');
    manifest.settings.event_subscriptions = {
      request_url:origin + '/slack/events/' + appId,
      bot_events:['app_mention','app_uninstalled'],
    };
  }
  return manifest;
}

export function browserSlackProfile(role, png, origin) {
  const manifest = browserSlackManifest(role, origin);
  requireValue(Buffer.isBuffer(png) && png.length >= 24 && png.length <= 2_000_000
    && png.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'))
    && png.readUInt32BE(16) === 640 && png.readUInt32BE(20) === 640, 'invalid-slack-portrait');
  return {profileId:role.id, manifest, portraitSha256:createHash('sha256').update(png).digest('hex')};
}

const configurationErrors = new Set(['invalid_auth','token_expired','missing_scope',
  'invalid_manifest','app_not_found','not_authed','access_denied']);

export function slackProvisioner({configurationToken, fetcher=fetch}) {
  const headers = {authorization:'Bearer ' + credential(configurationToken)};
  async function call(method, fields) {
    const response = await fetcher('https://slack.com/api/' + method, {
      method:'POST', headers, body:new URLSearchParams(fields),
      redirect:'error', signal:AbortSignal.timeout(10_000),
    });
    requireValue(response.status !== 429, 'slack-provision-rate-limited');
    requireValue(response.ok, 'slack-provision-http-'+response.status);
    const result = await jsonResponse(response, 64_000);
    requireValue(result.ok === true,
      configurationErrors.has(result.error) ? 'slack-provision-' + result.error : 'slack-provision-unconfirmed');
    return result;
  }

  return {
    async validate(manifest) {
      await call('apps.manifest.validate', {manifest:JSON.stringify(manifest)});
    },
    async create(manifest) {
      const fields = {manifest:JSON.stringify(manifest)};
      const result = await call('apps.manifest.create', fields);
      requireValue(appPattern.test(result.app_id ?? '') && /^\d+\.\d+$/.test(result.credentials?.client_id ?? ''),
        'slack-provision-unconfirmed');
      return {id:result.app_id, clientId:result.credentials.client_id,
        clientSecret:credential(result.credentials.client_secret),
        signingSecret:credential(result.credentials.signing_secret)};
    },
    async configure({appId, role, origin, png}) {
      const manifest = browserSlackManifest(role, origin, appId);
      const exported = await call('apps.manifest.export', {app_id:appId});
      requireValue(exported.manifest?.display_information?.name === role.name
        && exported.manifest?.features?.bot_user?.display_name === role.name, 'slack-provision-app-name-mismatch');
      const updated = await call('apps.manifest.update', {app_id:appId, manifest:JSON.stringify(manifest)});
      requireValue(updated.app_id === appId && updated.permissions_updated !== true, 'slack-provision-permissions-changed');
      await provisionSlackPortrait({appId, expectedName:role.name, configurationToken, png, fetcher});
    },
  };
}
