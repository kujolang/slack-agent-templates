import {requireValue} from './protocol.mjs';

const cookieName='__Host-kujo-catalog-invite';
const secretPattern=/^[a-zA-Z0-9_-]{32,128}$/u;
const encodedQuote=/&quot;/gu;
const assetTypes={
  '.css':'text/css', '.js':'text/javascript', '.svg':'image/svg+xml', '.webp':'image/webp',
  '.woff':'font/woff', '.woff2':'font/woff2',
};

export function catalogInvite(request) {
  const tokens=(request.headers.cookie??'').split(';').map(value=>value.trim())
    .filter(value=>value.startsWith(cookieName+'='));
  const token=tokens.length===1 ? tokens[0].slice(cookieName.length+1) : '';
  return secretPattern.test(token) ? token : '';
}

export function slackCatalogPage({slug,profileId,teamId,read}){
  requireValue(/^[a-z0-9-]+$/u.test(slug) && /^[a-z0-9.-]+$/u.test(profileId)
    && (teamId===undefined || /^T[A-Z0-9]+$/u.test(teamId)),'invalid-catalog-pilot');
  const path='/agents/'+slug+'/';
  const connectPath='/slack/install?'+new URLSearchParams({agent:profileId});
  const source=read(path+'index.html',256_000).toString('utf8');
  const marker=/data-agent-connect="([^"]+)"/gu;
  const markers=[...source.matchAll(marker)];
  requireValue(markers.length===1,'missing-catalog-connection-panel');
  const platforms=JSON.parse(markers[0][1].replace(encodedQuote,'"'));
  const slack=platforms.find(option=>option.name==='Slack');
  requireValue(slack?.url==='/connect-slack/?agent='+profileId,'catalog-pilot-profile-mismatch');
  const browserOptions=platforms.map(option=>option===slack
    ? {name:'Slack',status:'qualified',url:connectPath} : option);
  const attribute=JSON.stringify(browserOptions).replace(/[&"<>'`]/gu,
    char=>({'&':'&amp;','"':'&quot;','<':'&lt;','>':'&gt;',"'":'&#39;','`':'&#96;'})[char]);
  const html=source.replace(marker,()=>`data-agent-connect="${attribute}"`)
    .replace('href="'+slack.url+'">Connect to Slack','href="'+connectPath+'">Connect to Slack')
    .replace('href="/connect-slack/">View Slack setup status','href="'+connectPath+'">Connect to Slack')
    .replace(/<script\b[^>]*\bsrc="[^"]*\/kujo-webmcp\.min\.js"[^>]*><\/script>/gu,'');
  const portrait=source.match(/src="\.\.\/\.\.(\/images\/[a-zA-Z0-9-]+\.webp)"/u)?.[1];
  const assetPaths=[
    '/assets/sitekit/sitekit.css','/assets/sitekit/sitekit.js','/assets/css/site.css','/assets/js/site.js',
    '/assets/sitekit/fonts/DepartureMono-Regular.woff','/assets/sitekit/fonts/DepartureMono-Regular.woff2',
    '/assets/images/kujo-logomark.svg','/assets/images/favicon.svg',...(portrait?[portrait]:[]),
  ];
  const files=new Map(assetPaths.map(file=>[file,{body:read(file,2_000_000),type:assetTypes[file.slice(file.lastIndexOf('.'))]}]));
  const headers={
    'cache-control':'private, no-store','referrer-policy':'no-referrer','x-robots-tag':'noindex, nofollow',
    'x-content-type-options':'nosniff',
    'content-security-policy':"default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self'; font-src 'self'; base-uri 'none'; frame-ancestors 'none'",
  };
  return {profileId,teamId,serve(req,res,url,authorize){
    if(req.method!=='GET' || (url.pathname!==path && !files.has(url.pathname)))return false;
    const invite=url.searchParams.get('invite');
    const send=(status,data='',extra={})=>res.writeHead(status,{...headers,...extra}).end(data);
    if(url.pathname===path && invite!==null){
      if(!secretPattern.test(invite) || !authorize(invite))send(404,'Not found');
      else send(303,'',{location:path,'set-cookie':
        `${cookieName}=${invite}; Path=/; Max-Age=1800; Secure; HttpOnly; SameSite=Lax`});
      return true;
    }
    if(!authorize(catalogInvite(req)))send(404,'Not found');
    else if(url.pathname===path)send(200,html,{'content-type':'text/html; charset=utf-8'});
    else {
      const {body,type}=files.get(url.pathname);
      send(200,body,{'content-type':type});
    }
    return true;
  }};
}
