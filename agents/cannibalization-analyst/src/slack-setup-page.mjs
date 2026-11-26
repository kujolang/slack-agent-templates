export const escape=value=>String(value).replace(/[&<>"']/gu,char=>({
  '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;',
})[char]);

export function slackSetupPage(title,content,assets={}) {
  const font=assets['/assets/sitekit/fonts/DepartureMono-Regular.woff2'];
  const logo=assets['/assets/images/kujo-logomark.svg'];
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)} · Kujo</title><style>
${font?`@font-face{font-family:"Departure Mono";src:url(data:font/woff2;base64,${font}) format("woff2");font-display:swap}`:''}
:root{color-scheme:light;--ink:#060606;--paper:#f9f9f9;--line:#b8b8b8;--muted:#5d5d5d}
*{box-sizing:border-box}body{margin:0;background:var(--paper);color:var(--ink);font:400 .9375rem/1.65 "Departure Mono",Menlo,Consolas,monospace}
.kujo-header,main{width:min(100% - 2rem,48rem);margin-inline:auto}
.kujo-header{margin-top:clamp(1rem,5vw,3rem);min-height:3.3rem;padding:.65rem 1rem;border:1px solid var(--ink);background:#fff;display:flex;align-items:center;justify-content:space-between;gap:1rem}
.kujo-brand{display:inline-flex;align-items:center;gap:.7rem;text-decoration:none;font-size:1rem;text-transform:uppercase}
.kujo-brand img{display:block;width:1.5rem;height:1.5rem}.kujo-section{font-size:.75rem;text-transform:uppercase;color:var(--muted)}
main{padding:clamp(1.25rem,5vw,3rem);margin-block:1rem 2rem;border:1px solid var(--ink);background:#fff}
h1{font-size:clamp(1.8rem,5vw,3rem);font-weight:400;line-height:1.1;letter-spacing:-.055em;margin:0 0 1.25rem;text-wrap:balance}
h2{font-size:1.125rem;font-weight:400;margin-block:1.75rem .65rem}
p,li,code{overflow-wrap:anywhere}p{margin-block:.75rem 1rem}ol{padding-inline-start:1.6rem}li+li{margin-top:.55rem}
a{color:inherit;text-underline-offset:.2em}a:hover{text-decoration-thickness:2px}a:focus-visible,button:focus-visible,input:focus-visible{outline:2px solid var(--ink);outline-offset:3px}
label{display:block;margin:1rem 0 .35rem}input{display:block;width:100%;font:inherit;padding:.65rem .75rem;border:1px solid var(--ink);border-radius:0;background:#fff;color:var(--ink)}
button,.button{display:inline-block;max-width:100%;margin:.5rem .7rem .2rem 0;padding:.6rem .9rem;border:1px solid var(--ink);border-radius:0;background:var(--ink);color:#fff;font:inherit;font-size:.8125rem;text-align:left;text-decoration:none;text-transform:uppercase;white-space:normal;cursor:pointer}
button:hover,.button:hover{background:#fff;color:var(--ink)}
main img{display:block;width:4.75rem;height:4.75rem;object-fit:contain;border:1px solid var(--line);margin-bottom:1rem}
.notice{padding:.7rem .9rem;background:var(--paper);border-inline-start:3px solid var(--ink)}
</style></head><body><header class="kujo-header"><a class="kujo-brand" href="https://kujolang.ai/">${logo?`<img alt="" width="24" height="24" src="data:image/svg+xml;base64,${logo}">`:''}Kujo</a><span class="kujo-section">Slack setup</span></header><main><h1>${escape(title)}</h1>${content}</main></body></html>`;
}
