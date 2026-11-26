import {DurableObject} from 'cloudflare:workers';
import {slackPreview} from '../../src/slack-preview.mjs';
import {slackCatalogPage} from '../../src/slack-catalog-page.mjs';
import {slackAdvisoryPrompt} from '../../src/hosts/slack-advisory-prompt.mjs';
import {digest,Rejected,requireValue} from '../../src/protocol.mjs';
import {schema} from '../../src/store-schema.mjs';
import {fetchViaWorker} from './worker-fetch.mjs';
import {advisoryReply,model} from './workers-ai.mjs';

export {model};
export const privateHeaders={'cache-control':'no-store','x-robots-tag':'noindex, nofollow'};

function storeFor(storage) {
  const sql=storage.sql;
  sql.exec(schema);
  return {
    run:(statement,...args)=>({changes:sql.exec(statement,...args).rowsWritten}),
    get:(statement,...args)=>sql.exec(statement,...args).toArray()[0],
    all:(statement,...args)=>sql.exec(statement,...args).toArray(),
    transaction:operation=>storage.transactionSync(operation),
  };
}

async function handle(preview,request) {
  let response;
  const req={method:request.method,url:request.url,headers:Object.fromEntries(request.headers),
    [Symbol.asyncIterator]:async function*(){
      if(request.body)for await(const bytes of request.body)yield Buffer.from(bytes);
    },destroy(){}};
  const res={writeHead(status,headers){
    return {end(data){response=new Response(data??null,{status,headers});}};
  }};
  await preview.handler(req,res);
  return response;
}

export class SlackHosted extends DurableObject {
  constructor(ctx,env) {
    super(ctx,env);
    this.store=storeFor(ctx.storage);
  }

  initialize({origin,key,app,catalog}) {
    this.origin=origin;
    this.app=app;
    this.catalog=catalog;
    const pilotCatalog=slackCatalogPage({slug:catalog.slug,profileId:app.profileId,read(file,maxSize){
      requireValue(typeof catalog.files[file]==='string','invalid-catalog-file');
      const bytes=Buffer.from(catalog.files[file],'base64');
      requireValue(bytes.length<=maxSize,'invalid-catalog-file');
      return bytes;
    }});
    this.preview=slackPreview({store:this.store,origin,apps:[],key,selfServe:app,pilotCatalog,
      brand:{...catalog.files,portrait:catalog.portrait},fetcher:fetchViaWorker,
      propose:input=>this.propose(input)});
  }

  async propose({eventId,text,profileId:target}) {
    requireValue(target===this.app.profileId,'model-route-unavailable');
    const role=this.catalog.role;
    const alias=this.app.name===role.name ? '' : '\nYour display name in Slack is '+JSON.stringify(this.app.name)+'.';
    let reply;
    try {
      const result=await this.env.AI.run(model,{messages:[
        {role:'system',content:slackAdvisoryPrompt(role,{text:''})+alias},
        {role:'user',content:text},
      ],max_completion_tokens:280,chat_template_kwargs:{enable_thinking:false}});
      reply=advisoryReply(result);
    }catch(error){
      if(this.env.KUJO_SETUP_DIAGNOSTICS==='true'){
        const code=error instanceof Rejected ? error.code : error?.name;
        console.warn('Slack preview inference failed',/^[A-Za-z0-9-]{1,80}$/u.test(code??'')?code:'unavailable');
      }
      throw error;
    }
    const receipt={provider:'workers-ai',model,eventId,profileId:target,observedToolCalls:0,
      replySha256:digest(reply),completedAt:Date.now()};
    const receiptSha256=digest(receipt);
    this.store.run("INSERT INTO entity VALUES ('slack-pilot-model',?,?,?)",this.app.id,eventId,
      JSON.stringify({...receipt,receiptSha256}));
    return {text:reply,receiptSha256};
  }

  async reconcile(delay=1000) {
    const due=this.preview?.pendingAt()??null;
    if(due===null || this.running)return;
    const wakeAt=Math.max(Date.now()+delay,due);
    const current=await this.ctx.storage.getAlarm();
    if(current===null || current>wakeAt)await this.ctx.storage.setAlarm(wakeAt);
  }

  async alarm() {
    this.running=true;
    let retry=5000;
    try {
      // A future wakeup also makes interrupted admissions visible after eviction.
      await this.ctx.storage.setAlarm(Date.now()+120_000);
      const issues=await this.preview?.tick()??[];
      if(issues.length)console.error('Slack pilot delivery needs attention');
      else retry=1000;
    } finally {
      this.running=false;
      await this.ctx.storage.deleteAlarm();
      await this.reconcile(retry);
    }
  }

  status() {
    if(!this.preview)return {signedCallback:false,installations:[]};
    const status=this.preview.status().map(installation=>{
      const row=this.store.get("SELECT value FROM entity WHERE kind='slack-preview-installation' AND scope=? AND id=?",
        installation.teamId,this.app.id);
      const {workspace}=JSON.parse(row.value);
      const receipts=this.store.get(`SELECT count(*) AS count FROM entity r
        JOIN event e ON e.id=r.id WHERE r.kind='slack-pilot-model' AND r.scope=? AND e.workspace=?`,
      this.app.id,workspace).count;
      const lastReply=this.store.get(`SELECT d.state,d.result AS slackTimestamp,
        json_extract(e.value,'$.data.evidence[0].sha256') AS receiptSha256
        FROM delivery d JOIN event e ON e.id=d.eventId
        WHERE d.workspace=? ORDER BY e.seq DESC LIMIT 1`,workspace)??null;
      return {...installation,model,receipts,lastReply};
    });
    return {signedCallback:!!this.store.get("SELECT id FROM entity WHERE kind='slack-preview-callback' AND scope=? AND id=?",this.origin,this.app.id),
      installations:status};
  }

  async handle(request) {
    const response=await handle(this.preview,request);
    if(request.method==='POST' && response.ok && new URL(request.url).pathname==='/slack/events/'+this.app.id)await this.reconcile();
    return response;
  }
}
