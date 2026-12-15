import {graphql,listScripts} from "./cloudflare-api.js";
import {killScript,restoreScript,listKilled} from "./worker-kill-switch.js";
import {aggregate,config,evaluate,periodStart} from "./policy.js";
const QUERY = `query($acc: string!, $start: Date!, $end: Date!, $startTs: Time!, $endTs: Time!) {
 viewer { accounts(filter:{accountTag:$acc}) {
  d1:d1AnalyticsAdaptiveGroups(limit:10000,filter:{date_geq:$start,date_leq:$end}) {dimensions{databaseId} sum{rowsRead rowsWritten}}
  workers:workersInvocationsAdaptive(limit:10000,filter:{datetime_geq:$startTs,datetime_leq:$endTs}) {dimensions{scriptName} sum{requests}}
 } }
}`;
const STATE="STRICT:STATE", LATCH="STRICT:LATCH";
const log=(event,fields={})=>console.log(JSON.stringify({event,at:new Date().toISOString(),...fields}));
const safeError=e=>String(e?.message || "error").slice(0,160);
function inScope(env,name) {
  if (name.startsWith("cf-spend-guard") || name===env.GUARD_NAME) return false;
  return !env.GUARD_SCOPE || new RegExp(env.GUARD_SCOPE).test(name);
}
async function sample(env, now) {
  const start=periodStart(now,env.BILLING_DAY);
  const period=start.toISOString();
  const data=await graphql(env,QUERY,{acc:env.CF_ACCOUNT_ID,start:period.slice(0,10),end:now.toISOString().slice(0,10),startTs:period,endTs:now.toISOString()});
  return {period,at:+now,totals:aggregate(data)};
}
async function alert(env,message) {
  const jobs=[];
  if(env.TG_BOT_TOKEN && env.TG_CHAT_ID) jobs.push(fetch("https://api.telegram.org/bot"+env.TG_BOT_TOKEN+"/sendMessage",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({chat_id:env.TG_CHAT_ID,text:message})}));
  if(env.ALERT_WEBHOOK) jobs.push(fetch(env.ALERT_WEBHOOK,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({content:message,text:message})}));
  const result=await Promise.allSettled(jobs);
  const ok=result.length>0 && result.every(r=>r.status==="fulfilled" && r.value.ok);
  if(!ok) log("alert_unconfirmed",{configured:jobs.length});
  return ok;
}
export async function check(env, now=new Date()) {
  const cfg=config(env);
  const prior=await env.GUARD_KV.get(STATE,"json") || {};
  let current, result, failure;
  try {
    current=await sample(env,now);
    result=evaluate(current.totals,prior.sample,+now,current.period,cfg);
  } catch(e) { failure=safeError(e); result={reasons:["analytics-unavailable"],warnings:[]}; }
  // Latch survives billing rollover. Only manual recovery can clear it.
  const existingLatch=await env.GUARD_KV.get(LATCH,"json");
  const latched=!!existingLatch || result.reasons.length>0;
  if(latched && !existingLatch) await env.GUARD_KV.put(LATCH,JSON.stringify({at:+now,reasons:result.reasons}));
  const state={at:+now,latched,sample:current || prior.sample,result,failure,mode:env.DRY_RUN==="true"?"dry-run":"armed",actions:[],lastAlert:prior.lastAlert || 0};
  if(latched && env.DRY_RUN==="false") {
    try {
      for(const {name} of await listScripts(env)) {
        if(!inScope(env,name)) continue;
        try {state.actions.push(await killScript(env,name,result.reasons.join(",") || "latched"));}
        catch(e) {state.actions.push({name,error:safeError(e)});}
      }
    } catch(e) {state.actions.push({error:safeError(e)});}
  }
  const urgent=latched || result.warnings.length>0;
  if(urgent && +now-state.lastAlert>=15*60000) {
    if(await alert(env,JSON.stringify({mode:state.mode,latched,result,actions:state.actions}).slice(0,3500))) state.lastAlert=+now;
  }
  await env.GUARD_KV.put(STATE,JSON.stringify(state));
  log("check",{mode:state.mode,latched,totals:current?.totals,result,failure,actions:state.actions});
  return state;
}
export default {
  scheduled(_event,env,ctx) {
    if(env.MAINTENANCE_MODE==="true") return;
    ctx.waitUntil(check(env).catch(async e=>{log("check_failed",{error:safeError(e)});await alert(env,"Strict guard check failed; inspect immediately");throw e;}));
  },
  async fetch(req,env) {
    // Separate control credential; never transmit the Cloudflare API token to this endpoint.
    if(!env.GUARD_ADMIN_KEY || req.headers.get("x-guard-key")!==env.GUARD_ADMIN_KEY) return new Response("forbidden",{status:403});
    const url=new URL(req.url);
    if(req.method==="GET" && url.pathname==="/status") {
      const state=await env.GUARD_KV.get(STATE,"json");
      return Response.json({state,restorePoints:await listKilled(env)},{headers:{"Cache-Control":"no-store"}});
    }
    // Manual recovery is intentionally unavailable until the operator disables cron.
    if(req.method==="POST" && url.pathname==="/restore" && env.MAINTENANCE_MODE==="true" && env.DRY_RUN==="false") {
      const name=url.searchParams.get("script");
      if(!name || !inScope(env,name)) return new Response("invalid script",{status:400});
      const now=new Date(), current=await sample(env,now);
      const result=evaluate(current.totals,null,+now,current.period,config(env));
      if(result.reasons.length || result.warnings.length) return Response.json({error:"usage not safe",result},{status:409});
      const restored=await restoreScript(env,name);
      if(!(await listKilled(env)).length) {
        await env.GUARD_KV.delete(LATCH);
        await env.GUARD_KV.put(STATE,JSON.stringify({at:+now,latched:false,sample:current,result,mode:"maintenance",actions:[]}));
      }
      log("manual_restore",{name,restored});
      return Response.json(restored);
    }
    return new Response("not found",{status:404});
  }
};
