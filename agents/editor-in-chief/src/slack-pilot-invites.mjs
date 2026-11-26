import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {requireValue} from './protocol.mjs';

const kind='slack-pilot-invite';
const tokenPattern=/^[A-Za-z0-9_-]{43}$/u;
const keyFor=token=>createHash('sha256').update(token).digest('hex');

export function slackPilotInvites({store,appId,maxInvites,now=Date.now}) {
  requireValue(/^A[A-Z0-9]+$/u.test(appId) && Number.isInteger(maxInvites)
    && maxInvites>0 && maxInvites<=20,'invalid-slack-pilot-capacity');
  const get=id=>{
    const row=store.get('SELECT value FROM entity WHERE kind=? AND scope=? AND id=?',kind,appId,id);
    return row && JSON.parse(row.value);
  };
  const save=(id,value)=>store.run(`INSERT INTO entity VALUES (?,?,?,?)
    ON CONFLICT(kind,scope,id) DO UPDATE SET value=excluded.value`,kind,appId,id,JSON.stringify(value));
  const available=record=>record && record.expires>now() && !record.used;
  return {
    issue(minutes=1440) {
      requireValue(Number.isInteger(minutes) && minutes>=10 && minutes<=10080,'invalid-slack-invite-duration');
      const token=randomBytes(32).toString('base64url');
      store.transaction(()=>{
        store.run(`DELETE FROM entity WHERE kind=? AND scope=? AND json_extract(value,'$.used') IS NULL
          AND json_extract(value,'$.expires')<=? AND coalesce(json_extract(value,'$.until'),0)<=?`,kind,appId,now(),now());
        const {count}=store.get('SELECT count(*) AS count FROM entity WHERE kind=? AND scope=?',kind,appId);
        requireValue(count<maxInvites,'slack-pilot-capacity-reached');
        save(keyFor(token),{expires:now()+minutes*60_000});
      });
      return token;
    },
    forToken(token) {
      if(!tokenPattern.test(token))return;
      const id=keyFor(token);
      if(available(get(id)))return id;
    },
    has: id=>!!available(get(id)),
    claim(id) {
      const lease=randomUUID();
      store.transaction(()=>{
        const record=get(id);
        requireValue(available(record) && !(record.until>now()),'slack-invite-unavailable');
        save(id,{...record,lease,until:now()+60_000});
      });
      return {lease,release(){
        store.transaction(()=>{
          const record=get(id);
          if(record?.lease===lease)save(id,{expires:record.expires});
        });
      }};
    },
    // Called inside the same transaction as the encrypted installation write.
    redeem(id,lease) {
      const record=get(id);
      requireValue(record?.lease===lease && record.until>now(),'slack-invite-unavailable');
      save(id,{expires:record.expires,used:now() || 1});
    },
  };
}
