import {createCipheriv,createDecipheriv,createHash,createHmac,randomBytes,timingSafeEqual} from 'node:crypto';
import {browserSlackManifest,slackProvisioner} from '../../src/connectors/slack-provision.mjs';
import {credential} from '../../src/connectors/provider.mjs';
import {requireValue} from '../../src/protocol.mjs';

const cookie='__Host-kujo-owner';
const distinctKey=(ownerKey,scope)=>createHash('sha256').update(scope+'\0'+ownerKey).digest();
export const setupKeyPattern=/^[a-f0-9]{64}$/u;
const namePattern=/^[\p{L}\p{N}][\p{L}\p{N} _-]{0,34}$/u;
const cloudPattern=/^[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev$/u;

export function customerOrigin(request,override) {
  const url=new URL(override??request.url);
  requireValue(url.protocol==='https:' && cloudPattern.test(url.host) && !url.username && !url.password
    && (override===undefined || override===url.origin),'invalid-cloudflare-origin');
  return url.origin;
}

export function customerKeys(ownerKey) {
  requireValue(setupKeyPattern.test(ownerKey),'setup-key-unavailable');
  const key=distinctKey(ownerKey,'kujo-slack-customer-encryption-v1');
  const sessionKey=distinctKey(ownerKey,'kujo-slack-customer-session-v1');
  const token=(origin,expires)=>createHmac('sha256',sessionKey).update(origin+' '+expires).digest('hex');
  const equal=(a,b)=>a.length===b.length && timingSafeEqual(Buffer.from(a),Buffer.from(b));
  return {
    key,
    validKey(input){return setupKeyPattern.test(input) && equal(input,ownerKey);},
    session(origin,now=Date.now()){
      const expires=now+4*3600_000;
      return `${cookie}=${expires}.${token(origin,expires)}; Path=/; Max-Age=14400; Secure; HttpOnly; SameSite=Strict`;
    },
    authorized(header,origin,now=Date.now()){
      const tokens=(header??'').split(';').map(item=>item.trim()).filter(item=>item.startsWith(cookie+'='));
      const match=tokens.length===1 && tokens[0].slice(cookie.length+1).match(/^(\d{13})\.([a-f0-9]{64})$/u);
      return !!match && Number(match[1])>now && equal(match[2],token(origin,match[1]));
    },
    seal(value,origin){
      const nonce=randomBytes(12), cipher=createCipheriv('aes-256-gcm',key,nonce);
      cipher.setAAD(Buffer.from(origin));
      const encrypted=Buffer.concat([cipher.update(JSON.stringify(value),'utf8'),cipher.final()]);
      return [nonce,encrypted,cipher.getAuthTag()].map(part=>part.toString('base64url')).join('.');
    },
    open(value,origin){
      const [nonce,encrypted,tag]=value.split('.').map(part=>Buffer.from(part,'base64url'));
      const cipher=createDecipheriv('aes-256-gcm',key,nonce);
      cipher.setAAD(Buffer.from(origin));
      cipher.setAuthTag(tag);
      return JSON.parse(Buffer.concat([cipher.update(encrypted),cipher.final()]).toString('utf8'));
    },
  };
}

export async function configureCustomer({form,prior,origin,role,png,save,fetcher=fetch}) {
  const name=prior?.name??(form.get('name')||role.name).trim();
  requireValue(namePattern.test(name),'invalid-slack-name');
  const configurationToken=credential(form.get('configurationToken'));
  const slack=slackProvisioner({configurationToken,fetcher});
  const bot={...role,name};
  let app=prior?.app;
  if(!app && prior) {
    app={id:form.get('appId'),clientId:form.get('clientId'),clientSecret:form.get('clientSecret'),
      signingSecret:form.get('signingSecret')};
    requireValue(/^A[A-Z0-9]+$/u.test(app.id??'') && /^\d+\.\d+$/u.test(app.clientId??'')
      && credential(app.clientSecret) && credential(app.signingSecret),'app-creation-needs-recovery');
  }
  if(!app){
    const manifest=browserSlackManifest(bot,origin);
    await slack.validate(manifest);
    save({name});
    app=await slack.create(manifest);
  }
  save({name,app});
  await slack.configure({appId:app.id,role:bot,origin,png});
  const result={name,app:{...app,portraitVerified:true}};
  save(result);
  return result;
}
