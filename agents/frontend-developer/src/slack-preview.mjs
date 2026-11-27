import {createCipheriv,createDecipheriv,createHash,randomBytes,randomUUID} from 'node:crypto';
import {createCollaboration} from './core-runtime.mjs';
import {slackOAuth} from './connectors/slack-oauth.mjs';
import {slackEvent,slackAgentTransport,verifySlackRequest} from './connectors/slack.mjs';
import {body,digest,HOST,Rejected,requireValue} from './protocol.mjs';
import {runTeamReview} from './hosts/team-review.mjs';
import {catalogInvite} from './slack-catalog-page.mjs';
import {slackPilotInvites} from './slack-pilot-invites.mjs';
import {escape,slackSetupPage} from './slack-setup-page.mjs';

const DAY=86_400_000;
const operator='installer', connection='slack', hostId='slack-preview-advisory';
const commander='chain.general-commander', producer='videoops.producer';
const hash=value=>createHash('sha256').update(value).digest('hex');
const headers={'cache-control':'no-store','referrer-policy':'no-referrer','x-content-type-options':'nosniff',
  'content-security-policy':"default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; frame-ancestors 'none'"};
function reply(res,status,body,type='text/html; charset=utf-8',extra={}) {
  res.writeHead(status,{...headers,'content-type':type,...extra}).end(body);
}
async function rawBody(req) {
  const parts=[];
  let bytes=0;
  for await(const part of req){
    bytes+=part.length;
    if(bytes>65_536){req.destroy();throw new Rejected('body-too-large');}
    parts.push(part);
  }
  return Buffer.concat(parts);
}

/** Run behind HTTPS as a private, allowlisted, single-process preview. */
export function slackPreview({store, origin, key, apps, propose, pilotCatalog, selfServe, brand, fetcher=fetch, now=Date.now}) {
  const page=(title,content)=>slackSetupPage(title,content,brand);
  const external=new URL(origin);
  requireValue(external.protocol==='https:' && external.origin===origin,'invalid-slack-origin');
  requireValue(Buffer.isBuffer(key) && key.length===32 && typeof propose==='function','invalid-preview-host');
  requireValue(Array.isArray(apps)&&(apps.length>0||selfServe)&&apps.length<=256,'invalid-preview-apps');
  const teamProfiles=new Set(),byApp=new Map(),byTarget=new Map(),byInvite=new Map();
  const targetKey=(appId,teamId)=>appId+'/'+teamId;
  for(const app of apps){
    const profileKey=app.teamId+'/'+app.profileId, existing=byApp.get(app.id);
    requireValue(/^[a-z0-9][a-z0-9.-]+$/.test(app.profileId) && /^A[A-Z0-9]+$/.test(app.id)
      && /^T[A-Z0-9]+$/.test(app.teamId) && (app.activateOnMention===true
        ? app.channel===undefined : /^[CG][A-Z0-9]+$/.test(app.channel))
      && /^[UW][A-Z0-9]+$/.test(app.installerId) && /^[a-f0-9]{64}$/.test(app.inviteHash)
      && typeof app.name==='string' && app.name.length>0 && app.portraitVerified===true
      && Number.isInteger(app.dailyReplies) && app.dailyReplies>0 && app.dailyReplies<=25
      && !byTarget.has(targetKey(app.id,app.teamId)) && !byInvite.has(app.inviteHash)
      && !teamProfiles.has(profileKey)
      && (!existing || ['profileId','clientId','clientSecret','signingSecret','name'].every(key=>existing[key]===app[key])),
    'invalid-preview-app');
    byApp.set(app.id,app);
    teamProfiles.add(profileKey);
    byTarget.set(targetKey(app.id,app.teamId),app);
    byInvite.set(app.inviteHash,app);
  }
  let invites;
  if(selfServe){
    const existing=byApp.get(selfServe.id);
    requireValue(typeof selfServe.profileId==='string' && /^[a-z0-9][a-z0-9.-]+$/u.test(selfServe.profileId) && typeof selfServe.name==='string'
      && selfServe.name.length>0 && selfServe.portraitVerified===true && /^\d+\.\d+$/.test(selfServe.clientId)
      && typeof selfServe.clientSecret==='string' && selfServe.clientSecret.length>0
      && typeof selfServe.signingSecret==='string' && selfServe.signingSecret.length>0
      && Number.isInteger(selfServe.dailyReplies) && selfServe.dailyReplies>0 && selfServe.dailyReplies<=250
      && (!existing || ['profileId','clientId','clientSecret','signingSecret','name'].every(key=>existing[key]===selfServe[key])),
    'invalid-self-serve-app');
    requireValue(pilotCatalog?.profileId===selfServe.profileId && pilotCatalog.teamId===undefined,'invalid-self-serve-catalog');
    byApp.set(selfServe.id,selfServe);
    invites=slackPilotInvites({store,appId:selfServe.id,maxInvites:selfServe.maxInvites,now});
  }
  const core=createCollaboration({store,clock:now});
  const get=(kind,scope,id)=> {
    const row=store.get('SELECT value FROM entity WHERE kind=? AND scope=? AND id=?',kind,scope,id);
    return row && JSON.parse(row.value);
  };
  const put=(kind,scope,id,record)=>store.run(
    'INSERT INTO entity VALUES (?,?,?,?) ON CONFLICT(kind,scope,id) DO UPDATE SET value=excluded.value',
    kind,scope,id,JSON.stringify(record),
  );
  const binding=app=>get('slack-preview-installation',app.teamId,app.id);
  const enrollment=(teamId,installerId)=>({...selfServe,teamId,installerId,channel:undefined,activateOnMention:true});
  function installedApp(appId,teamId){
    if(typeof teamId!=='string')return;
    const app=byTarget.get(targetKey(appId,teamId));
    if(app || selfServe?.id!==appId)return app;
    const record=binding({id:appId,teamId});
    if(record?.installerId)return enrollment(teamId,record.installerId);
  }
  function runtimeApps(){
    if(!selfServe)return apps;
    const installed=store.all("SELECT scope,value FROM entity WHERE kind='slack-preview-installation' AND id=? AND json_extract(value,'$.installerId') IS NOT NULL",selfServe.id);
    return [...apps,...installed.map(row=>enrollment(row.scope,JSON.parse(row.value).installerId))];
  }
  const callbackStatus=app=>get('slack-preview-callback',origin,app.id);
  const lastUninstall=app=>get('slack-preview-uninstall',app.teamId,app.id);
  const ready=app=>(app!==selfServe && !app.requireVerifiedCallback) || !!callbackStatus(app);
  const catalogApp=invite=>{
    if(invites?.forToken(invite))return selfServe;
    const app=invite && byInvite.get(hash(invite));
    return app?.profileId===pilotCatalog?.profileId && app?.teamId===pilotCatalog?.teamId ? app : undefined;
  };
  const aad=(app,record)=>Buffer.from(JSON.stringify([
    app.id,app.teamId,app.profileId,app.installerId,app.channel,record.workspace,record.botUserId,
    ...(record.channel ? [record.channel] : []),
  ]));
  function seal(app,record,token) {
    const nonce=randomBytes(12), cipher=createCipheriv('aes-256-gcm',key,nonce);
    cipher.setAAD(aad(app,record));
    return [nonce,cipher.update(token,'utf8'),cipher.final(),cipher.getAuthTag()]
      .map(value=>value.toString('base64url')).join('.');
  }
  function unseal(app,record) {
    const [nonce,body,tail,tag]=record.token.split('.').map(value=>Buffer.from(value,'base64url'));
    const decipher=createDecipheriv('aes-256-gcm',key,nonce);
    decipher.setAAD(aad(app,record));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(Buffer.concat([body,tail])),decipher.final()]).toString('utf8');
  }
  const oauth=slackOAuth({store,lookupApp(profile,key){
    const app=byTarget.get(key) ?? (invites?.has(key) ? selfServe : undefined);
    return app?.profileId===profile ? app : undefined;
  },callbackUrl:origin+'/slack/callback',fetcher,now,
    claimInstallation: key=>key.includes('/') ? undefined : invites.claim(key),
    saveInstallation(verified,claim) {
      const key=targetKey(verified.appId,verified.teamId);
      const existing=byTarget.get(key);
      const app=claim ? enrollment(verified.teamId,verified.installerId) : existing;
      requireValue(app?.installerId===verified.installerId && app.profileId===verified.profileId
        && (claim ? !existing : verified.bindingId===key) && !binding(app),'preview-installation-unavailable');
      const workspace='slack-'+randomUUID();
      core.workspace(workspace);
      core.human(workspace,operator,['task.request','admit']);
      core.agent(workspace,{id:app.profileId,definitionId:app.profileId,hostId,capabilities:['task.request']});
      core.connection(workspace,{id:connection,platform:'slack',externalAccount:app.teamId});
      core.map(workspace,connection,app.installerId,operator);
      if (app.channel) core.allowRoom(workspace,{connection,room:app.channel,defaultAgent:app.profileId,publish:true});
      const record={workspace,botUserId:verified.botUserId,installedAt:now(),...(claim?{installerId:app.installerId}:{})};
      const sealed={...record,token:seal(app,record,verified.botToken)};
      store.transaction(()=>{
        requireValue(!binding(app),'preview-installation-unavailable');
        if(claim)invites.redeem(verified.bindingId,claim.lease);
        put('slack-preview-installation',app.teamId,app.id,sealed);
      });
    },
  });

  const boundRoom=(app,record)=>app.channel??record?.channel;
  const trySlack=app=>{
    const room=boundRoom(app,binding(app));
    return `https://app.slack.com/client/${app.teamId}${room?'/'+room:''}`;
  };
  const portrait=brand?.portrait?`<img src="data:image/png;base64,${brand.portrait}" alt="Catalog portrait">`:'';
  const connected=app=>page(`${app.name} is installed`,`${portrait}<ol><li>Open the Slack channel where you want to use ${escape(app.name)}. If Slack asks, select <strong>Add Them</strong>.</li><li>Mention <strong>@${escape(app.name)}</strong> and ask for a short plan. For example, “Give me three steps for reviewing a client brief.”</li></ol><p>You’ll get a reply in the same thread. This preview can help plan and review. It has no tools or access to other conversations.</p><p><a class="button" href="${trySlack(app)}">Open Slack</a></p>`);

  async function handler(req,res) {
    try {
      const url=new URL(req.url,origin);
      if(pilotCatalog?.serve(req,res,url,invite=>{
        const app=catalogApp(invite);
        return app && ready(app);
      }))return;
      if(req.method==='GET' && ['/','/slack/install'].includes(url.pathname)){
        const profileId=url.searchParams.get('agent');
        const invite=url.searchParams.get('invite');
        const token=catalogInvite(req);
        const app=invite===null ? catalogApp(token) : invite.length<=128 && byInvite.get(hash(invite));
        requireValue(app && app.profileId===profileId,'preview-invite-required');
        if(app!==selfServe && binding(app))return reply(res,200,connected(app));
        if(!ready(app))return reply(res,409,page(app.name,'<p>Slack setup is still being checked. Try the invitation again after the operator confirms setup.</p>'));
        if(url.pathname==='/'){
          const install='/slack/install?'+new URLSearchParams({agent:app.profileId,...(invite!==null?{invite}:{})});
          return reply(res,200,page(app.name,`<p>Get help planning and reviewing work directly in Slack. Mention the agent to send that message to the model configured for this preview.</p><p><a class="button" href="${escape(install)}">Add to Slack</a></p>`));
        }
        const result=oauth.begin(app.profileId,app===selfServe ? invites.forToken(token) : targetKey(app.id,app.teamId),app.teamId);
        return reply(res,result.status,'','text/plain',result.headers);
      }
      if(req.method==='GET' && url.pathname==='/slack/callback'){
        const result=await oauth.complete(url.searchParams,req.headers.cookie);
        const app=installedApp(result.installation.appId,result.installation.teamId);
        return reply(res,200,connected(app),'text/html; charset=utf-8',{'set-cookie':result.headers['set-cookie']});
      }
      const appId=url.pathname.match(/^\/slack\/events\/(A[A-Z0-9]+)$/u)?.[1];
      if(req.method!=='POST' || !byApp.has(appId))return reply(res,404,'Not found','text/plain');
      const payload=verifySlackRequest(await rawBody(req),req.headers,byApp.get(appId).signingSecret,now());
      if(payload?.type==='url_verification'){
        requireValue(typeof payload.challenge==='string' && payload.challenge.length<=256,'invalid-challenge');
        put('slack-preview-callback',origin,appId,{verifiedAt:now()});
        return reply(res,200,JSON.stringify({challenge:payload.challenge}),'application/json');
      }
      const app=installedApp(appId,payload?.team_id);
      requireValue(payload?.type==='event_callback' && payload.api_app_id===appId && app,'account-mismatch');
      const record=binding(app);
      if(record && payload.event?.type==='app_uninstalled'){
        requireValue(Number.isSafeInteger(payload.event_time) && /^Ev[A-Za-z0-9]+$/u.test(payload.event_id??''),'invalid-uninstall');
        const prior=lastUninstall(app);
        if(payload.event_time>=Math.floor(record.installedAt/1000)
          && (!prior || payload.event_id!==prior.occurrence && payload.event_time>prior.eventTime)){
          core.revoke(record.workspace,'connection',connection);
          store.transaction(()=>{
            store.run("DELETE FROM entity WHERE kind='slack-preview-installation' AND scope=? AND id=?",app.teamId,app.id);
            put('slack-preview-uninstall',app.teamId,app.id,
              {occurrence:payload.event_id,eventTime:payload.event_time,receivedAt:now()});
          });
        }
      }else if(record && payload.event?.type==='app_mention'){
        const {event}=payload;
        // The signed request can be retried after a reinstall. The message's own
        // timestamp identifies its enrollment epoch even in an older thread.
        if(typeof event.ts==='string' && /^\d{10}\.\d{6}$/u.test(event.ts)
          && Number(event.ts.slice(0,10))*1000+Number(event.ts.slice(11,14))>=record.installedAt){
          const input=slackEvent(payload,{appId,teamId:app.teamId,botUserId:record.botUserId});
          const mention=new RegExp('^<@'+record.botUserId+'>\\s*','u');
          if(!input.ignored && input.subject===app.installerId && /^[CG][A-Z0-9]+$/.test(input.room)
            && typeof event.text==='string' && mention.test(event.text) && input.text?.trim()){
            const room=boundRoom(app,record);
            const request={...input,type:'task.request'};
            if(app.activateOnMention && !room){
              body(input.text);
              const linked={...record,channel:input.room};
              const sealed={...linked,token:seal(app,linked,unseal(app,record))};
              core.allowRoom(record.workspace,{connection,room:linked.channel,defaultAgent:app.profileId,publish:true});
              core.inbound(record.workspace,connection,request);
              put('slack-preview-installation',app.teamId,app.id,sealed);
            }else if(input.room===room){
              core.inbound(record.workspace,connection,request);
            }
          }
        }
      }
      return reply(res,200,'{"ok":true}','application/json');
    } catch(error) {
      if(error instanceof Rejected){
        if(['invalid-signature','account-mismatch'].includes(error.code))return reply(res,401,'Unauthorized','text/plain');
        if(error.code==='preview-invite-required')return reply(res,404,'Not found','text/plain');
        if(error.code==='slack-installation-cancelled')return reply(res,400,page('Slack installation cancelled',
          '<p>Return to the catalog or reopen your invitation whenever you’re ready.</p>'));
        if(['journal-full','queue-full'].includes(error.code))return reply(res,503,'Try again','text/plain');
        if(req.method==='POST')return reply(res,200,'{"ok":false}','application/json');
        return reply(res,400,page('Slack setup needs attention','<p>Go back to your preview link and try again. If Slack requires approval, ask your workspace admin.</p>'));
      }
      return reply(res,503,'Try again','text/plain');
    }
  }

  function requestToProcess(workspace) {
    const row=store.get(`SELECT e.value FROM event e JOIN entity r
      ON r.kind='request' AND r.scope=e.workspace AND r.id=e.id
      LEFT JOIN entity a ON a.kind='slack-preview-attempt' AND a.scope=e.workspace AND a.id=e.id
      WHERE e.workspace=? AND json_extract(e.value,'$.data.type')='task.request'
        AND ((a.id IS NULL AND json_extract(r.value,'$.state')='staged')
        OR (a.id IS NOT NULL AND json_extract(a.value,'$.published')=0))
      ORDER BY e.seq LIMIT 1`,workspace);
    return row && JSON.parse(row.value);
  }
  function reserve(app,workspace,eventId,peer,enabled=true) {
    return store.transaction(()=>{
      const prior=get('slack-preview-attempt',workspace,eventId);
      if(prior)return {...prior,recovered:true};
      const used=target=>store.get(`SELECT coalesce(sum(json_extract(value,'$.counted')),0) AS n FROM entity WHERE kind='slack-preview-attempt'
        AND json_extract(value,'$.app')=? AND json_extract(value,'$.team')=?
        AND CAST(json_extract(value,'$.created') AS INTEGER)>?`,
      target.id,target.teamId,now()-DAY).n;
      const cost=peer ? 2 : 1;
      const allowed=enabled && used(app)+cost<=app.dailyReplies && (!peer || used(peer)<peer.dailyReplies);
      const attempt={app:app.id,team:app.teamId,created:now(),published:0,counted:allowed?cost:0};
      put('slack-preview-attempt',workspace,eventId,attempt);
      if(allowed&&peer)put('slack-preview-attempt',workspace,'peer-'+eventId,
        {app:peer.id,team:peer.teamId,created:now(),published:1,counted:1});
      return attempt;
    });
  }
  function publishAttempt(workspace,eventId,attempt) {
    const {result:_reply,recovered:_recovered,...record}=attempt;
    put('slack-preview-attempt',workspace,eventId,{...record,published:1});
  }
  async function process(app,record) {
    const ws=record.workspace;
    const room=boundRoom(app,record);
    if(!room)return;
    core.recoverDeliveries(ws);
    const peer=app.profileId===commander && apps.find(candidate=>candidate.profileId===producer
      && candidate.teamId===app.teamId && candidate.installerId===app.installerId);
    const installedPeer=peer&&binding(peer);
    const peerRecord=installedPeer && boundRoom(peer,installedPeer)===room ? installedPeer : null;
    const agents={[app.profileId]:{userId:record.botUserId,token:unseal(app,record)}};
    if(peerRecord)agents[peer.profileId]={userId:peerRecord.botUserId,token:unseal(peer,peerRecord)};
    const sender=slackAgentTransport({teamId:app.teamId,agents,reviewUsers:{[room]:app.installerId},fetcher});
    const transport={...sender,send(delivery) {
      const current=binding(app)?.workspace===ws;
      const peerCurrent=delivery.event.actor.id!==producer || app.profileId===producer
        || !!peerRecord && binding(peer)?.workspace===peerRecord.workspace;
      return current && peerCurrent ? sender.send(delivery) : {state:'dead'};
    }};
    await core.deliver(ws,connection,transport);
    const event=requestToProcess(ws);
    if(!event)return;
    const handoff=app.profileId===commander && /\bVideoOps Producer\b/iu.test(event.data.text);
    const attempt=reserve(app,ws,event.id,handoff&&peerRecord?peer:null,!handoff||!!peerRecord);
    if(handoff){
      let message=attempt.counted
        ? 'I couldn’t finish the handoff. Please try a new mention in a moment.'
        : 'This preview has reached its daily limit for model replies. Please try again tomorrow.';
      if(!peerRecord)message='Connect VideoOps Producer to this channel, then mention me again to start the handoff.';
      else if(attempt.counted && !attempt.recovered){
        core.agent(ws,{id:commander,definitionId:commander,hostId,capabilities:['task.request'],operations:['delegation.request']});
        core.agent(ws,{id:producer,definitionId:producer,hostId,capabilities:['delegation.request']});
        try{
          await runTeamReview({core,workspace:ws,eventId:event.id,operator,coordinator:commander,specialist:producer,
            reviewInDecision:true,
            propose:async({stage,deployment,request,brief,specialistResult})=>{
              requireValue(binding(app)?.workspace===ws && binding(peer)?.workspace===peerRecord.workspace,'preview-team-revoked');
              while((await core.deliver(ws,connection,transport))?.state==='sent'){}
              const result=await propose({stage,teamId:app.teamId,profileId:deployment.id,
                eventId:request.id,text:request.data.text,brief,specialistResult});
              requireValue(binding(app)?.workspace===ws && binding(peer)?.workspace===peerRecord.workspace,'preview-team-revoked');
              return {message:result.text,reviewQuestion:'',evidence:{kind:'provider-receipt',
                ref:'model-'+result.receiptSha256.slice(0,24),sha256:result.receiptSha256}};
            }});
          message=null;
        }catch{}
      }
      if(binding(app)?.workspace!==ws)return;
      if(message)core.post(ws,event.threadId,{kind:'agent',id:app.profileId},
        {type:'execution.observation',cause:event.id,text:message},event.id);
      publishAttempt(ws,event.id,attempt);
      await core.deliver(ws,connection,transport);
      return;
    }
    let saved=attempt.result;
    if(!saved && !attempt.recovered && attempt.counted){
      const modelHost={schema:HOST,id:hostId,operations:['task.request'],async accept({event:request}){
        requireValue(binding(app)?.workspace===ws,'preview-installation-revoked');
        const result=await propose({teamId:app.teamId,profileId:app.profileId,eventId:request.id,text:request.data.text});
        requireValue(typeof result?.text==='string' && result.text.trim() && Buffer.byteLength(result.text)<=3200
          && /^[a-f0-9]{64}$/.test(result.receiptSha256),'invalid-preview-proposal');
        saved={text:result.text,receiptSha256:result.receiptSha256};
        if(binding(app)?.workspace===ws)put('slack-preview-attempt',ws,event.id,{...attempt,result:saved});
        return {state:'accepted',ref:'model-'+saved.receiptSha256.slice(0,24)};
      }};
      try{await core.admit(ws,event.id,operator,modelHost);}
      catch(error){if(!(error instanceof Rejected) && !error?.receipt)throw error;}
    }
    if(binding(app)?.workspace!==ws)return;
    const confirmed=saved && core.request(ws,event.id)?.state==='accepted';
    const text=confirmed?saved.text:attempt.counted
      ? (app.modelFailureMessage??'I couldn’t get a model reply. Please try a new mention in a moment.')
      : 'This preview has reached its daily reply limit. Please try again tomorrow.';
    core.post(ws,event.threadId,{kind:'agent',id:app.profileId},{type:'execution.observation',cause:event.id,text,
      ...(confirmed?{evidence:[{kind:'provider-receipt',ref:'model-'+saved.receiptSha256.slice(0,24),sha256:saved.receiptSha256}]}:{})},event.id);
    publishAttempt(ws,event.id,attempt);
    await core.deliver(ws,connection,transport);
  }
  let active;
  return {handler,invites,pendingAt(){
    return store.get(`SELECT min(due) AS due FROM (
      SELECT d.due FROM delivery d JOIN entity i ON i.kind='slack-preview-installation'
        AND json_extract(i.value,'$.workspace')=d.workspace
        WHERE d.state IN ('pending','sending')
      UNION ALL
      SELECT 0 FROM entity r JOIN entity i ON i.kind='slack-preview-installation'
        AND json_extract(i.value,'$.workspace')=r.scope
        LEFT JOIN entity a ON a.kind='slack-preview-attempt' AND a.scope=r.scope AND a.id=r.id
        WHERE r.kind='request' AND ((a.id IS NULL AND json_extract(r.value,'$.state')='staged')
          OR json_extract(a.value,'$.published')=0)
    )`).due;
  },status:()=>runtimeApps().map(app=>({
    appId:app.id,profileId:app.profileId,teamId:app.teamId,
    callbackVerifiedAt:callbackStatus(app)?.verifiedAt??null,
    installedAt:binding(app)?.installedAt??null,
    channel:boundRoom(app,binding(app))??null,
    lastUninstallAt:lastUninstall(app)?.receivedAt??null,
  })),tick(){
    if(active)return active;
    active=(async()=>{
      const outcomes=[];
      for(const app of runtimeApps()){
        const record=binding(app);
        if(record)try{await process(app,record);}catch{outcomes.push(app.profileId);}
      }
      return outcomes;
    })().finally(()=>{active=undefined;});
    return active;
  },close:async()=>{await active;core.close();}};
}
