import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {readFileSync} from "node:fs";
import {dirname,join} from "node:path";
import {fileURLToPath} from "node:url";
import test from "node:test";

const here=dirname(fileURLToPath(import.meta.url));
const fixtureDir=join(here,"fixtures","agentic-v1");
const schema=JSON.parse(readFileSync(join(here,"..","docs","agentic-v1","schema.json"),"utf8"));
const readFixture=(name)=>JSON.parse(readFileSync(join(fixtureDir,name),"utf8"));
const refValue=(ref)=>ref.startsWith("#/$defs/")?schema.$defs[ref.slice("#/$defs/".length)]:undefined;
const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);

function validate(value,node,path="$"){
  if(node.$ref){
    const target=refValue(node.$ref);
    return target?validate(value,target,path):[path+" has an unresolved schema reference "+node.$ref];
  }
  if(node.anyOf){
    const outcomes=node.anyOf.map((branch)=>validate(value,branch,path));
    if(outcomes.some((errors)=>errors.length===0)) return [];
    return [path+" does not match any allowed shape"];
  }
  const errors=[];
  if(node.const!==undefined && !equal(value,node.const)) errors.push(path+" must equal "+JSON.stringify(node.const));
  if(node.enum && !node.enum.some((item)=>equal(value,item))) errors.push(path+" is outside its enum");
  if(node.type==="object"){
    if(value===null||typeof value!=="object"||Array.isArray(value)) return errors.concat(path+" must be an object");
    for(const key of node.required||[]) if(!Object.hasOwn(value,key)) errors.push(path+"."+key+" is required");
    for(const [key,child] of Object.entries(node.properties||{})){
      if(Object.hasOwn(value,key)) errors.push(...validate(value[key],child,path+"."+key));
    }
    if(node.additionalProperties===false){
      for(const key of Object.keys(value)) if(!Object.hasOwn(node.properties||{},key)) errors.push(path+"."+key+" is not allowed");
    }
  }
  if(node.type==="array"){
    if(!Array.isArray(value)) return errors.concat(path+" must be an array");
    if(node.minItems!==undefined&&value.length<node.minItems) errors.push(path+" has too few items");
    if(node.maxItems!==undefined&&value.length>node.maxItems) errors.push(path+" has too many items");
    if(node.items) value.forEach((item,index)=>errors.push(...validate(item,node.items,path+"["+index+"]")));
  }
  if(node.type==="string"){
    if(typeof value!=="string") return errors.concat(path+" must be a string");
    if(node.minLength!==undefined&&value.length<node.minLength) errors.push(path+" is too short");
    if(node.maxLength!==undefined&&value.length>node.maxLength) errors.push(path+" is too long");
    if(node.pattern&&!new RegExp(node.pattern).test(value)) errors.push(path+" has invalid syntax");
    if(node.format==="date" && (!Number.isFinite(Date.parse(value+"T00:00:00.000Z"))||new Date(value+"T00:00:00.000Z").toISOString().slice(0,10)!==value)) errors.push(path+" is not a calendar date");
    if(node.format==="date-time" && !Number.isFinite(Date.parse(value))) errors.push(path+" is not a valid instant");
  }
  if(node.type==="number"||node.type==="integer"){
    if(typeof value!=="number"||!Number.isFinite(value)||(node.type==="integer"&&!Number.isInteger(value))) return errors.concat(path+" must be "+node.type);
    if(node.minimum!==undefined&&value<node.minimum) errors.push(path+" is below minimum");
    if(node.maximum!==undefined&&value>node.maximum) errors.push(path+" is above maximum");
  }
  if(node.type==="boolean"&&typeof value!=="boolean") errors.push(path+" must be boolean");
  if(node.type==="null"&&value!==null) errors.push(path+" must be null");
  return errors;
}

function canonical(value){
  if(value===null||typeof value!=="object") return JSON.stringify(value);
  if(Array.isArray(value)) return "["+value.map(canonical).join(",")+"]";
  return "{"+Object.keys(value).sort().map((key)=>JSON.stringify(key)+":"+canonical(value[key])).join(",")+"}";
}
const digest=(value)=>createHash("sha256").update(canonical(value),"utf8").digest("hex");
const instant=(value)=>Date.parse(value);
function graphTimelineError(graph){
  const s=graph.snapshot,p=graph.packet,ds=graph.decisions;
  if(instant(s.capturedAt)>instant(s.availableAt)||instant(s.availableAt)>instant(s.asOf)) return "INVALID_TIMELINE";
  if(s.snapshotId!==p.snapshotId||s.contentSha256!==p.snapshotSha256||instant(s.asOf)>instant(p.asOf)||instant(p.asOf)>instant(p.generatedAt)) return "INVALID_LINKAGE";
  for(const d of ds){
    if(d.packetId!==p.packetId||d.packetSha256!==p.contentSha256) return "INVALID_LINKAGE";
    if(instant(d.asOf)<instant(p.asOf)||instant(d.asOf)>instant(d.sentAt)||instant(d.sentAt)>instant(d.completedAt)) return "INVALID_TIMELINE";
    if(instant(d.completedAt)-instant(d.sentAt)>45000||instant(d.completedAt)>=Date.parse(d.tradeDate+"T08:50:00+09:00")) return "INVALID_TIMELINE";
  }
  const a1=ds.find((d)=>d.stage==="A1"),l4=ds.find((d)=>d.stage==="L4");
  if(a1&&l4&&instant(a1.completedAt)>instant(l4.sentAt)) return "INVALID_TIMELINE";
  return null;
}
function requestError(request){
  const expected=request.window.expectedTradeDates;
  const actual=request.sessions.map((session)=>session.tradeDate);
  if(expected[0]!==request.window.startDate||expected[expected.length-1]!==request.window.endDate) return "DATE_WINDOW";
  if(new Set(expected).size!==expected.length||expected.some((d,i)=>i>0&&expected[i-1]>=d)) return "DATE_ORDER";
  if(!equal(actual,expected)) return "DATE_COVERAGE";
  if(request.decisionMode==="on"&&request.replaySource!=="existing_records") return "REPLAY_SOURCE";
  if(request.decisionMode==="off"&&request.replaySource!=="baseline_only") return "REPLAY_SOURCE";
  if(request.decisionMode==="off"&&request.sessions.some((session)=>session.snapshotRef!==null||session.packetRef!==null||session.decisionRefs.length>0||session.planRef!==null)) return "OFF_AGENTIC_INPUT";
  return null;
}
function sourceClass(sessions){
  const known=new Set(sessions.map((s)=>s.classification).filter((c)=>c!=="missing"));
  if(known.size>1) return "mixed";
  if(known.size===0) return "unverified";
  return [...known][0];
}

test("v1 schema accepts the complete observed graph, request and result",()=>{
  const graph=readFixture("valid-observed-artifacts.json");
  const request=readFixture("valid-observed-request.json");
  const result=readFixture("valid-observed-result.json");
  assert.deepEqual(validate(graph.snapshot,schema.$defs.SnapshotV1),[]);
  assert.deepEqual(validate(graph.packet,schema.$defs.PacketV1),[]);
  for(const decision of graph.decisions) assert.deepEqual(validate(decision,schema.$defs.DecisionV1),[]);
  assert.deepEqual(validate(graph.plan,schema.$defs.PlanV1),[]);
  assert.deepEqual(validate(request,schema.$defs.RunRequestV1),[]);
  assert.deepEqual(validate(result,schema.$defs.RunResultV1),[]);
  assert.equal(result.payloadSha256,digest(request));
  assert.equal(graphTimelineError(graph),null);
  assert.equal(requestError(request),null);
});

test("missing required field is rejected by the schema without defaults",()=>{
  const item=readFixture("missing-field-request.json");
  const errors=validate(item.request,schema.$defs.RunRequestV1);
  assert(errors.some((error)=>error.includes("policy.policySha256")));
  assert.equal(item.expectedHttp,400);
  assert.equal(item.expectedCode,"INVALID_REQUEST");
});

test("time reversal is schema-shaped but fails chronology as 422",()=>{
  const item=readFixture("time-reversal-artifacts.json");
  const graph=item.graph;
  assert.deepEqual(validate(graph.snapshot,schema.$defs.SnapshotV1),[]);
  assert.deepEqual(validate(graph.packet,schema.$defs.PacketV1),[]);
  for(const decision of graph.decisions) assert.deepEqual(validate(decision,schema.$defs.DecisionV1),[]);
  assert.equal(graphTimelineError(graph),"INVALID_TIMELINE");
  assert.equal(item.expectedHttp,422);
  assert.equal(item.expectedCode,"CONTRACT_VIOLATION");
});

test("an omitted expected trade date fails instead of shifting later dates",()=>{
  const item=readFixture("missing-date-request.json");
  assert.deepEqual(validate(item.request,schema.$defs.RunRequestV1),[]);
  assert.equal(requestError(item.request),"DATE_COVERAGE");
  assert.equal(item.expectedHttp,422);
  assert.equal(item.expectedCode,"CONTRACT_VIOLATION");
});

test("same UUID with different canonical input maps to 409",()=>{
  const item=readFixture("idempotency-conflict.json");
  assert.deepEqual(validate(item.originalRequest,schema.$defs.RunRequestV1),[]);
  assert.deepEqual(validate(item.retryRequest,schema.$defs.RunRequestV1),[]);
  assert.equal(item.originalRequest.idempotencyKey,item.retryRequest.idempotencyKey);
  assert.notEqual(digest(item.originalRequest),digest(item.retryRequest));
  assert.equal(item.expectedHttp,409);
  assert.equal(item.expectedCode,"IDEMPOTENCY_CONFLICT");
});

test("fixed request hash vector uses canonical JSON, separate from response hashes",()=>{
  const vector=readFixture("hash-vectors.json");
  const request=readFixture(vector.inputFile);
  assert.equal(canonical(request),vector.canonicalJson);
  assert.equal(digest(request),vector.sha256);
});

test("response mutation is detected by exact-text hash and maps to 502",()=>{
  const item=readFixture("tampered-response.json");
  const recorded=createHash("sha256").update(item.recordedResponseText,"utf8").digest("hex");
  const delivered=createHash("sha256").update(item.deliveredResponseText,"utf8").digest("hex");
  assert.notEqual(recorded,delivered);
  assert.equal(item.expectedHttp,502);
  assert.equal(item.expectedCode,"RESPONSE_HASH_MISMATCH");
});

test("mixed per-date sources remain mixed and measured return stays null",()=>{
  const result=readFixture("mixed-date-result.json");
  assert.deepEqual(validate(result,schema.$defs.RunResultV1),[]);
  assert.equal(sourceClass(result.sessions),"mixed");
  assert.equal(result.classification,"mixed");
  assert.equal(result.coverage.observed+result.coverage.synthetic+result.coverage.restored+result.coverage.missing,result.coverage.expected);
  assert.equal(result.pointBReplay.coverage.status,"PARTIAL");
  assert.equal(result.pointBReplay.on.netPct,null);
  assert.equal(result.pointBReplay.differencePctPoints,null);
  assert.equal(result.performance.eligible,false);
});

test("missing observed sessions preserve null ON profitability",()=>{
  const result=readFixture("null-on-return-result.json");
  assert.deepEqual(validate(result,schema.$defs.RunResultV1),[]);
  assert.equal(result.coverage.missing,1);
  assert.equal(result.classification,"unverified");
  assert.equal(result.pointBReplay.on.netPct,null);
  assert.equal(result.pointBReplay.differencePctPoints,null);
  assert.equal(result.performance.onNetPct,null);
  assert.equal(result.performance.differencePctPoints,null);
  assert.equal(result.performance.eligible,false);
});

test("preview result records the zero-write promise and preserves Point B fields",()=>{
  const result=readFixture("valid-observed-result.json");
  assert.equal(result.persistResult,false);
  assert.equal(result.state,"previewed");
  assert.equal(result.executionAudit.storageWrites,0);
  assert.equal(result.executionAudit.providerCalls,0);
  assert.equal(result.executionAudit.decisionGenerations,0);
  assert.deepEqual(Object.keys(result.pointBReplay).sort(),["coverage","daily","differencePctPoints","off","on","scope","stress"].sort());
  assert.deepEqual(Object.keys(result.pointBReplay.coverage).sort(),["expected","missing","observed","simulated","status"].sort());
});

test("Point A A1/L4 stored envelopes and WAIT semantics remain distinct",()=>{
  const legacy=readFixture("legacy-compatibility.json");
  const required=["target_date","ticker","version","mode","model","effort","as_of","completed_at","opinion","evidence","usage"];
  for(const key of required) assert(Object.hasOwn(legacy.a1,key),key);
  for(const key of required) assert(Object.hasOwn(legacy.l4,key),key);
  for(const key of ["action","a1Action","entryFactor","spacingFactor","weights","targetFactors","evidence_ids"]) assert(Object.hasOwn(legacy.l4.opinion,key),key);
  assert.equal(legacy.a1.opinion.action,"WAIT");
  assert.equal(legacy.l4.opinion.a1Action,"WAIT");
  assert.equal(legacy.pointBReplay.coverage.status,"ON");
});


test("OFF stays on baseline-only inputs with zero calls and zero decision generation",()=>{
  const request=readFixture("off-request.json");
  assert.deepEqual(validate(request,schema.$defs.RunRequestV1),[]);
  assert.equal(request.decisionMode,"off");
  assert.equal(request.replaySource,"baseline_only");
  assert.equal(requestError(request),null);
  assert.equal(request.sessions[0].decisionRefs.length,0);
  assert.equal(request.sessions[0].planRef,null);
  const result=readFixture("null-on-return-result.json");
  assert.equal(result.executionAudit.providerCalls,0);
  assert.equal(result.executionAudit.decisionGenerations,0);
});

test("save is distinct from preview and includes a readback result",()=>{
  const request=readFixture("saved-request.json");
  const result=readFixture("saved-result.json");
  assert.deepEqual(validate(request,schema.$defs.RunRequestV1),[]);
  assert.deepEqual(validate(result,schema.$defs.RunResultV1),[]);
  assert.equal(result.payloadSha256,digest(request));
  assert.equal(result.persistResult,true);
  assert.equal(result.state,"readback_verified");
  assert.equal(result.storedAt,result.createdAt);
  assert.equal(result.executionAudit.storageWrites,1);
});

test("synthetic and restored inputs keep separate ineligible classifications",()=>{
  const synthetic=readFixture("synthetic-result.json");
  const restored=readFixture("restored-result.json");
  assert.deepEqual(validate(synthetic,schema.$defs.RunResultV1),[]);
  assert.deepEqual(validate(restored,schema.$defs.RunResultV1),[]);
  assert.equal(synthetic.classification,"synthetic");
  assert.equal(synthetic.coverage.synthetic,1);
  assert.equal(synthetic.pointBReplay.coverage.status,"SYNTHETIC");
  assert.equal(synthetic.performance.onNetPct,null);
  assert.equal(restored.classification,"restored");
  assert.equal(restored.coverage.restored,1);
  assert.equal(restored.pointBReplay.coverage.status,"UNVERIFIED");
  assert.equal(restored.performance.onNetPct,null);
  assert.equal(restored.performance.differencePctPoints,null);
});


test("HTTP error envelopes keep the documented status and redacted shape",()=>{
  const expected={
    INVALID_REQUEST:400,RUN_NOT_FOUND:404,IDEMPOTENCY_CONFLICT:409,
    CONTRACT_VIOLATION:422,RESPONSE_HASH_MISMATCH:502,STORAGE_UNAVAILABLE:503,INTERNAL_ERROR:500
  };
  for(const item of readFixture("http-errors.json")){
    assert.deepEqual(validate(item.body,schema.$defs.ErrorEnvelopeV1),[]);
    assert.equal(item.expectedHttp,expected[item.body.error.code]);
    assert.deepEqual(Object.keys(item.body.error).sort(),["code","message","retryable"].sort());
  }
});
