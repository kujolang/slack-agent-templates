import {randomBytes, createHash} from 'node:crypto';
import {requireValue} from '../protocol.mjs';
import {credential, jsonResponse} from './provider.mjs';
import {slackBotIdentity} from './slack-socket.mjs';

const scopes = ['app_mentions:read','chat:write'];
const stateHash = value => createHash('sha256').update(value).digest('hex');
const statePattern = /^[A-Za-z0-9_-]{43}$/;
const cookieName = key => '__Host-kujo-slack-state-' + key.slice(0,24);

// The host supplies a qualified app per profile and owns secure token storage.
export function slackOAuth({store, lookupApp, claimInstallation, saveInstallation, callbackUrl, fetcher=fetch, now=Date.now}) {
  const callback = new URL(callbackUrl);
  requireValue(callback.protocol==='https:' && !callback.username && !callback.password
    && !callback.hash && !callback.search, 'invalid-slack-callback');
  const makeCookie = (key, state, age) => `${cookieName(key)}=${state}; Path=/; Max-Age=${age}; Secure; HttpOnly; SameSite=Lax`;
  const headers = {'cache-control':'no-store','referrer-policy':'no-referrer'};

  return {
    begin(profileId, bindingId, teamId) {
      const app = lookupApp(profileId,bindingId);
      requireValue(app?.portraitVerified===true && /^A[A-Z0-9]+$/.test(app.id)
        && /^\d+\.\d+$/.test(app.clientId), 'slack-profile-not-ready');
      requireValue(teamId===undefined || /^T[A-Z0-9]+$/.test(teamId), 'invalid-slack-team');
      const state = randomBytes(32).toString('base64url');
      const key = stateHash(state);
      store.transaction(()=>{
        store.run("DELETE FROM entity WHERE kind='slack-oauth' AND CAST(json_extract(value,'$.expires') AS INTEGER)<=?",now());
        const {count} = store.get("SELECT count(*) AS count FROM entity WHERE kind='slack-oauth'");
        requireValue(count<1000,'slack-installation-queue-full');
        store.run("INSERT INTO entity (kind,scope,id,value) VALUES ('slack-oauth','',?,?)",
          key,JSON.stringify({profileId,appId:app.id,bindingId,expires:now()+600_000}));
      });
      const url = new URL('https://slack.com/oauth/v2/authorize');
      url.search = new URLSearchParams({client_id:app.clientId,scope:scopes.join(','),redirect_uri:callback.href,state});
      if (teamId) url.searchParams.set('team', teamId);
      return {status:303,headers:{...headers,location:url.href,'set-cookie':makeCookie(key,state,600)}};
    },

    async complete(query, cookieHeader='') {
      const state = query.get('state');
      requireValue(statePattern.test(state??'') && query.getAll('state').length===1,'invalid-slack-oauth-state');
      const key = stateHash(state);
      const prefix = cookieName(key)+'=';
      const cookies = cookieHeader.split(';').map(value=>value.trim())
        .filter(value=>value.startsWith(prefix));
      requireValue(cookies.length===1 && stateHash(cookies[0].slice(prefix.length))===key, 'invalid-slack-oauth-state');
      const pending = store.transaction(()=>{
        const record = store.get("SELECT value FROM entity WHERE kind='slack-oauth' AND scope='' AND id=?",key);
        store.run("DELETE FROM entity WHERE kind='slack-oauth' AND scope='' AND id=?",key);
        return record && JSON.parse(record.value);
      });
      requireValue(pending && pending.expires>now(), 'expired-slack-oauth-state');
      const code = query.get('code');
      requireValue(!query.has('error') && query.getAll('code').length===1
        && /^[A-Za-z0-9._-]{1,512}$/.test(code??''), 'slack-installation-cancelled');
      const app = lookupApp(pending.profileId,pending.bindingId);
      requireValue(app?.id===pending.appId && app.portraitVerified===true,'slack-profile-not-ready');

      const claim=claimInstallation?.(pending.bindingId);
      try {
        const response = await fetcher('https://slack.com/api/oauth.v2.access',{
          method:'POST',redirect:'error',signal:AbortSignal.timeout(10_000),
          body:new URLSearchParams({code,client_id:app.clientId,client_secret:credential(app.clientSecret),redirect_uri:callback.href}),
        });
        const value = response.ok ? await jsonResponse(response,16_384) : {};
        const granted = typeof value.scope==='string' ? value.scope.split(',').sort() : [];
        requireValue(value.ok===true && value.app_id===app.id && value.token_type==='bot'
          && value.is_enterprise_install===false && /^T[A-Z0-9]+$/.test(value.team?.id??'')
          && /^U[A-Z0-9]+$/.test(value.bot_user_id??'') && /^[UW][A-Z0-9]+$/.test(value.authed_user?.id??'')
          && /^xoxb-[A-Za-z0-9-]+$/.test(value.access_token??'') && granted.join(',')===scopes.join(','),
        'slack-installation-unverified');
        const identity = await slackBotIdentity(value.access_token,fetcher);
        requireValue(identity.teamId===value.team.id && identity.botUserId===value.bot_user_id,'slack-installation-unverified');
        await saveInstallation({...identity,profileId:pending.profileId,appId:app.id,
          ...(pending.bindingId===undefined ? {} : {bindingId:pending.bindingId}),
          installerId:value.authed_user.id,botToken:value.access_token},claim);
        return {status:303,installation:{appId:app.id,teamId:identity.teamId},headers:{...headers,location:`https://app.slack.com/client/${identity.teamId}`,
          'set-cookie':makeCookie(key,'',0)}};
      } finally {
        claim?.release();
      }
    },
  };
}

// This administrative call uses the owner's credentials. Installing users never see them.
export async function provisionSlackPortrait({appId,expectedName,configurationToken,png,fetcher=fetch}) {
  requireValue(/^A[A-Z0-9]+$/.test(appId) && typeof expectedName==='string' && expectedName.length>0
    && Buffer.isBuffer(png) && png.length>=24
    && png.length<=2_000_000 && png.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'))
    && png.readUInt32BE(16)===640 && png.readUInt32BE(20)===640, 'invalid-slack-portrait');
  const headers = {authorization:'Bearer '+credential(configurationToken)};
  const manifestResponse = await fetcher('https://slack.com/api/apps.manifest.export',{
    method:'POST',headers,body:new URLSearchParams({app_id:appId}),redirect:'error',signal:AbortSignal.timeout(10_000),
  });
  const exported = manifestResponse.ok ? await jsonResponse(manifestResponse,64_000) : {};
  requireValue(exported.ok===true && exported.manifest?.display_information?.name===expectedName
    && exported.manifest?.features?.bot_user?.display_name===expectedName,'slack-portrait-app-name-mismatch');
  const data = new FormData();
  data.set('app_id',appId);
  data.set('file',new Blob([png],{type:'image/png'}),'portrait.png');
  const response = await fetcher('https://slack.com/api/apps.icon.set',{
    method:'POST',headers,
    body:data,redirect:'error',signal:AbortSignal.timeout(10_000),
  });
  const outcome = response.ok ? await jsonResponse(response,16_384) : {};
  requireValue(outcome.ok===true,'slack-portrait-update-failed');
}
