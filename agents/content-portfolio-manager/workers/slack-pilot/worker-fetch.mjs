export async function fetchViaWorker(url,options,fetcher=(...args)=>globalThis.fetch(...args)) {
  if(options?.redirect!=='error')return fetcher(url,options);
  // Workers only implements follow and manual. Keep the connector's fail-closed redirect behavior.
  const response=await fetcher(url,{...options,redirect:'manual'});
  if(response.status>=300 && response.status<400){
    await response.body?.cancel().catch(()=>{});
    throw new TypeError('Slack upstream redirected');
  }
  return response;
}
