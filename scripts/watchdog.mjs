// Independent health probe: run from another provider, not the guarded Cloudflare account.
const url=process.env.GUARD_STATUS_URL, key=process.env.GUARD_ADMIN_KEY;
try {
 if(!url || !key || new URL(url).protocol!=="https:") throw Error("configure HTTPS status URL and key");
 const res=await fetch(url,{headers:{"x-guard-key":key},redirect:"error",signal:AbortSignal.timeout(10000)});
 if(!res.ok) throw Error("status HTTP "+res.status);
 const {state}=await res.json();
 const age=Date.now()-state?.at;
 if(!Number.isFinite(age) || age<0 || age>300000 || state.mode!=="armed" || state.latched || state.failure || state.actions?.some(a=>a.error)) throw Error("guard unhealthy, stale, not armed, or latched");
 console.log("guard healthy");
} catch {
 console.error("Guard health check failed; inspect dashboard and apply emergency controls");
 process.exitCode=1;
}
