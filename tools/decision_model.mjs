// Resolve future paper decisions only. Historical decisions carry their original profile.
import {lstatSync,readFileSync} from 'node:fs';
import {isAbsolute,join} from 'node:path';
import {execFile} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {decisionModels,validModel} from '../dashboard/swing/policy-lab/runtime/agentic-decisions.mjs';

function check(row, min) {
  if (!row || !validModel(row.model,row.effort) || Object.keys(row).length!==3 ||
      !Number.isSafeInteger(row.revision) || row.revision<min) throw Error('INVALID_DECISION_MODEL');
  return row;
}

const scheduled = ['010060','005850','005930'];

function readPreference(root, ticker) {
  if (!root) return null;
  if (!isAbsolute(root) || !lstatSync(root).isDirectory()) throw Error('UNAVAILABLE_DIRECTORY');
  const path=join(root,ticker ? `decision-model-${ticker}.json` : 'decision-model.json');
  const stat=lstatSync(path,{throwIfNoEntry:false});
  if (!stat) return null;
  if (!stat.isFile() || stat.size>512) throw Error('INVALID_FILE');
  return check(JSON.parse(readFileSync(path,'utf8')),1);
}

function lookup(root,ticker) {
  const own = scheduled.includes(ticker) ? readPreference(root,ticker) : null;
  const {id:model,effort}=decisionModels.models[0];
  const profile = own ?? readPreference(root) ?? {model,effort,revision:0};
  return {profile,inherited:own===null};
}

export function decisionModel(root=process.env.PRISM_WATCH_ROOT,ticker) {
  return lookup(root,ticker).profile;
}

export function modelSnapshot(root, editable, ticker) {
  if (!scheduled.includes(ticker)) return null;
  try {
    const {profile,inherited}=lookup(root,ticker);
    return {...profile,...decisionModels,ticker,inherited,editable};
  } catch { return {state:'unavailable'}; }
}

export async function changeModel(root,python,{ticker,...body}) {
  if (!scheduled.includes(ticker)) throw Error('INVALID_SYMBOL');
  check(body,0);
  if (body.revision!==decisionModel(root,ticker).revision) throw Error('STALE_DECISION_MODEL');
  const script=fileURLToPath(new URL('./decision_model.py',import.meta.url));
  const {stdout}=await promisify(execFile)(python,['-IB',script,root,JSON.stringify(body),ticker],
    {timeout:5000,maxBuffer:4096,env:{PATH:'/usr/bin:/bin',PRISM_DISABLE_SIGNAL_PUBLISH:'1'}});
  return {...check(JSON.parse(stdout),1),ticker,inherited:false};
}
