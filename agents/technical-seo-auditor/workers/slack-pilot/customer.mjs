import {Rejected,requireValue} from '../../src/protocol.mjs';
import {SlackHosted,privateHeaders} from './hosted.mjs';
import {fetchViaWorker} from './worker-fetch.mjs';
import {configureCustomer,customerKeys,customerOrigin} from './customer-config.mjs';
import catalog from './catalog.generated.mjs';
import {escape,slackSetupPage} from '../../src/slack-setup-page.mjs';

// Chrome preserves the Origin on private, same-origin form submissions with this policy.
const headers={...privateHeaders,'referrer-policy':'same-origin','x-content-type-options':'nosniff',
  'content-security-policy':"default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; font-src data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"};
const redirect=(location,extra={})=>new Response(null,{status:303,headers:{...headers,location,...extra}});
const missing=()=>new Response('Not found',{status:404,headers});
const stateKey='slack-customer-setup/v1';
const profilePath='/agents/'+catalog.slug+'/';
const hasSetupKey=env=>/^[a-f0-9]{64}$/u.test(env.KUJO_SETUP_KEY);

function screen(title,content,status=200) {
  return new Response(slackSetupPage(title,content,catalog.files),{status,headers:{...headers,'content-type':'text/html; charset=utf-8'}});
}

async function readForm(request,origin) {
  const contentType=request.headers.get('content-type')?.split(';',1)[0].trim().toLowerCase();
  requireValue(request.headers.get('origin')===origin
    && contentType==='application/x-www-form-urlencoded'
    && Number(request.headers.get('content-length'))<=8192,'invalid-setup-form');
  const reader=request.body?.getReader();
  requireValue(reader,'invalid-setup-form');
  try{
    const decoder=new TextDecoder('utf-8',{fatal:true});
    let source='',bytes=0;
    for(;;){
      const chunk=await reader.read();
      if(chunk.done)break;
      bytes+=chunk.value.length;
      requireValue(bytes<=8192,'invalid-setup-form');
      source+=decoder.decode(chunk.value,{stream:true});
    }
    const form=new URLSearchParams(source+decoder.decode());
    const fields=[...form.keys()];
    requireValue(new Set(fields).size===fields.length,'invalid-setup-form');
    return form;
  }finally{
    await reader.cancel().catch(()=>{});
    reader.releaseLock();
  }
}

export class SlackCustomer extends SlackHosted {
  constructor(ctx,env) {
    super(ctx,env);
    this.keys=customerKeys(env.KUJO_SETUP_KEY);
    const row=this.store.get("SELECT scope,value FROM entity WHERE kind=? AND id='state'",stateKey);
    if(row){
      this.origin=row.scope;
      this.configuration=this.keys.open(row.value,row.scope);
      this.load();
    }
  }

  load() {
    const record=this.configuration;
    if(record?.app?.portraitVerified) {
      const dailyReplies=Number(this.env.KUJO_DAILY_REPLIES??100);
      requireValue(Number.isInteger(dailyReplies) && dailyReplies>=1 && dailyReplies<=250,'invalid-customer-usage-limit');
      this.initialize({origin:this.origin,key:this.keys.key,catalog,app:{...record.app,name:record.name,
        profileId:catalog.role.id,dailyReplies,maxInvites:20,
        modelFailureMessage:'I couldn’t reach the model. If your Workers AI allowance is exhausted, wait for it to reset. Otherwise, try a new mention in a moment.'}});
    }
  }

  save(origin,value) {
    this.store.run("INSERT INTO entity VALUES (?,?,'state',?) ON CONFLICT(kind,scope,id) DO UPDATE SET value=excluded.value",
      stateKey,origin,this.keys.seal(value,origin));
    this.origin=origin;
    this.configuration=value;
  }

  setupPage(origin,message='',status=200) {
    const notice=message?`<p class="notice" role="status">${escape(message)}</p>`:'';
    const record=this.configuration;
    if(!this.preview){
      const recovery=record&&!record.app?`<h2>Recover the Slack app</h2><p>Open your Slack apps and find <strong>${escape(record.name)}</strong>. Copy these values from Basic Information. If the app is missing, check the Slack workspace selected when you created the token before retrying setup with a fresh deployment.</p>
<label for="app">App ID</label><input id="app" name="appId" required>
<label for="client">Client ID</label><input id="client" name="clientId" required>
<label for="secret">Client Secret</label><input id="secret" name="clientSecret" type="password" required>
<label for="signing">Signing Secret</label><input id="signing" name="signingSecret" type="password" required>`:'';
      return screen('Set up '+catalog.role.name,`${notice}<img src="/setup/portrait" alt="${escape(catalog.role.name)} catalog portrait">
<p>The bot runs on this Cloudflare account and uses its Workers AI allowance. It can plan and review in Slack. It has no execution tools.</p>
<form method="post" action="/setup/configure">${record?`<p>Bot name <strong>${escape(record.name)}</strong></p>`:`<label for="name">Bot name</label><input id="name" name="name" value="${escape(catalog.role.name)}" maxlength="35" required>`}
<p>Open <a href="https://api.slack.com/apps" target="_blank" rel="noreferrer">Your Slack Apps</a>. Under <strong>App Configuration Tokens</strong>, generate an access token for the workspace where the bot will live. This Worker uses it to create and configure the app and apply its portrait. The token is discarded after the request.</p>
<label for="config">Slack configuration access token</label><input id="config" name="configurationToken" type="password" autocomplete="off" required>${recovery}
<button type="submit">${record?'Finish Slack app setup':'Create Slack app'}</button></form>`,status);
    }
    const {signedCallback,installations}=this.status();
    const bot=escape(record.name);
    if(!signedCallback){
      const events=escape(origin+'/slack/events/'+this.app.id);
      return screen(`Connect ${record.name} to Slack`,`${notice}<img src="/setup/portrait" alt="Catalog portrait">
<p>Slack created <strong>${bot}</strong> with the catalog portrait. The bot needs Slack to verify this Worker before it can receive mentions.</p>
<ol><li>Open <a href="https://api.slack.com/apps/${this.app.id}/event-subscriptions" target="_blank" rel="noreferrer">Event Subscriptions in Slack</a>.</li>
<li>Verify the Request URL <code>${events}</code> and save the changes.</li>
<li>Return here and check the connection.</li></ol><a class="button" href="/setup">Check connection</a>`,status);
    }
    const installation=installations[0];
    if(installation){
      const delivered=installation.lastReply?.state==='sent' && installation.lastReply.receiptSha256;
      return screen(`${record.name} is connected`,`${notice}<img src="/setup/portrait" alt="Catalog portrait">
<p>${delivered?'Your first model-backed Slack reply was delivered.':'Open a Slack channel and mention your bot. If Slack prompts you, add the app to that channel.'}</p>
<p>Try <strong>@${bot}</strong> followed by “Give me three steps for reviewing a client brief.” The first mention from the installer selects the channel for this version.</p>
<p><a class="button" href="https://app.slack.com/client/${escape(installation.teamId)}${installation.channel?'/'+escape(installation.channel):''}">Open Slack</a> <a href="/setup">Check for first reply</a></p>`,status);
    }
    return screen(`Connect ${record.name} to Slack`,`${notice}<img src="/setup/portrait" alt="Catalog portrait">
<p>The Slack connection is ready. Review the ${escape(catalog.role.name)} catalog entry and authorize <strong>${bot}</strong> to receive mentions and post threaded replies.</p>
<form method="post" action="/setup/connect"><button type="submit">Continue to catalog</button></form>`,status);
  }

  async fetch(request) {
    const url=new URL(request.url);
    const path=url.pathname;
    const setup=path==='/setup'||path.startsWith('/setup/');
    let origin;
    try{origin=customerOrigin(request,this.env.KUJO_PUBLIC_ORIGIN);}catch{return missing();}
    if(this.origin && origin!==this.origin)return missing();
    if(path!=='/'&&!setup)return this.preview ? this.handle(request) : missing();
    if(path==='/')return request.method==='GET'?redirect('/setup'):missing();
    if(path==='/setup/login' && request.method==='POST'){
      try {
        const form=await readForm(request,origin);
        requireValue(this.keys.validKey(form.get('key')??''),'invalid-setup-key');
        return redirect('/setup',{'set-cookie':this.keys.session(origin)});
      }catch{return screen('Couldn’t open setup','<p>Check the setup key and try again.</p><a href="/setup">Back to setup</a>',401);}
    }
    const authenticated=this.keys.authorized(request.headers.get('cookie'),origin);
    if(!authenticated){
      return path==='/setup' && request.method==='GET'?screen('Set up Kujo for Slack',
        '<p>Enter the setup key you saved when deploying this Worker.</p><form method="post" action="/setup/login"><label for="key">Setup key</label><input id="key" name="key" type="password" autocomplete="off" required><button type="submit">Open setup</button></form>'):missing();
    }
    if(path==='/setup' && request.method==='GET')return this.setupPage(origin);
    if(path==='/setup/portrait' && request.method==='GET'){
      return new Response(Buffer.from(catalog.portrait,'base64'),{headers:{...headers,'content-type':'image/png'}});
    }
    if(path==='/setup/configure' && request.method==='POST' && !this.preview){
      if(this.configuring)return this.setupPage(origin,'Slack setup is already running in this deployment.',409);
      this.configuring=true;
      try {
        const form=await readForm(request,origin);
        this.configuration=await configureCustomer({form,prior:this.configuration,origin,role:catalog.role,
          png:Buffer.from(catalog.portrait,'base64'),fetcher:fetchViaWorker,save:value=>this.save(origin,value)});
        this.load();
        return redirect('/setup');
      }catch(error){
        if(this.env.KUJO_SETUP_DIAGNOSTICS==='true') {
          const code=error instanceof Rejected ? error.code : error?.name;
          console.warn('Customer Slack setup failed', /^[A-Za-z0-9-]{1,80}$/u.test(code??'')?code:'unavailable');
        }
        const messages={
          'invalid-slack-name':'Use up to 35 letters, numbers, spaces, hyphens, or underscores for the name.',
          'slack-provision-invalid_auth':'Slack rejected the configuration token. Generate a fresh access token for the intended workspace.',
          'slack-provision-token_expired':'The configuration token expired. Generate a new access token and continue.',
          'slack-provision-missing_scope':'Slack requires a configuration token with permission to manage apps in this workspace.',
          'app-creation-needs-recovery':'Check the app details in Slack and enter all four values.',
        };
        return this.setupPage(origin,messages[error?.code]??'Slack setup could not be confirmed. Check Your Slack Apps before retrying.',400);
      }finally{this.configuring=false;}
    }
    if(path==='/setup/connect' && request.method==='POST' && this.preview){
      try {
        await readForm(request,origin);
        requireValue(this.status().signedCallback && !this.status().installations.length,'slack-connect-unavailable');
        const invite=this.setupInvite();
        return redirect(profilePath+'?invite='+invite);
      }catch{return this.setupPage(origin,'Connection could not start. Recheck Slack’s event verification and try again.',409);}
    }
    return missing();
  }

  setupInvite() {
    // Reopening setup should reuse a pending invite until it expires or is redeemed.
    const row=this.store.get("SELECT value FROM entity WHERE kind=? AND scope=? AND id='invite'",stateKey,this.origin);
    const existing=row&&this.keys.open(row.value,this.origin).invite;
    if(existing && this.preview.invites.forToken(existing))return existing;
    const invite=this.preview.invites.issue();
    this.store.run("INSERT INTO entity VALUES (?,?,'invite',?) ON CONFLICT(kind,scope,id) DO UPDATE SET value=excluded.value",
      stateKey,this.origin,this.keys.seal({invite},this.origin));
    return invite;
  }
}

export default {
  fetch(request,env){
    if(!hasSetupKey(env))return screen('Finish Cloudflare setup',
      '<p>Add the <strong>KUJO_SETUP_KEY</strong> secret to this Worker, then open this page again.</p>',503);
    return env.PILOT.getByName('slack-customer-v1').fetch(request);
  },
  scheduled(_event,env,ctx){if(hasSetupKey(env))ctx.waitUntil(env.PILOT.getByName('slack-customer-v1').reconcile());},
};
