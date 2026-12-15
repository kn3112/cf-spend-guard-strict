import test from "node:test";
import assert from "node:assert/strict";
import {aggregate,config,evaluate,periodStart} from "../src/policy.js";
const cfg=config({DRY_RUN:"true"});
const now=Date.parse("2026-12-15T00:00:00Z"), period="2026-12-01T00:00:00.000Z";
const zero={rowsRead:0,rowsWritten:0,requests:0};
test("sums across databases and scripts",()=>{
 const a=aggregate({d1:[{sum:{rowsRead:8e9,rowsWritten:1}},{sum:{rowsRead:8e9,rowsWritten:2}}],workers:[{sum:{requests:4e6}},{sum:{requests:4e6}}]});
 assert.deepEqual(a,{rowsRead:16e9,rowsWritten:3,requests:8e6});
 assert.deepEqual(evaluate(a,null,now,period,cfg).reasons,["rowsRead:threshold","requests:threshold"]);
});
test("validates missing and truncated analytics",()=>{
 assert.throws(()=>aggregate({d1:[],workers:null}));
 assert.throws(()=>aggregate({d1:[{sum:{rowsRead:null,rowsWritten:0}}],workers:[]}));
 assert.throws(()=>aggregate({d1:Array(10000).fill({sum:{rowsRead:1,rowsWritten:0}}),workers:[]}));
});
test("safe below threshold and exact boundary trips",()=>{
 assert.deepEqual(evaluate(zero,null,now,period,cfg).reasons,[]);
 assert.ok(evaluate({...zero,rowsWritten:30e6},null,now,period,cfg).reasons.includes("rowsWritten:threshold"));
});
test("forecasts spikes but ignores previous billing cycle",()=>{
 const prior={period,at:now-60000,totals:{...zero,rowsRead:1e9}};
 const current={...zero,rowsRead:2e9};
 assert.ok(evaluate(current,prior,now,period,cfg).reasons.includes("rowsRead:forecast"));
 assert.deepEqual(evaluate(current,{...prior,period:"old"},now,period,cfg).reasons,[]);
});
test("estimates cumulative overage, not each project",()=>{
 const r=evaluate({rowsRead:25.1e9,rowsWritten:50.1e6,requests:10e6},null,now,period,cfg);
 assert.ok(Math.abs(r.estimatedOverageUsd-0.2)<1e-9);
 assert.ok(r.reasons.includes("estimated-overage"));
});
test("invalid config rejected",()=>{
 assert.throws(()=>config({DRY_RUN:"false",MAX_D1_ROWS_READ:"50000000000"}));
 assert.throws(()=>config({DRY_RUN:"false",MAX_ESTIMATED_OVERAGE_USD:"1.01"}));
 assert.throws(()=>config({}));
});
test("UTC billing period",()=>{
 assert.equal(periodStart(new Date(now),20).toISOString(),"2026-11-20T00:00:00.000Z");
 assert.throws(()=>periodStart(new Date(now),31));
});
