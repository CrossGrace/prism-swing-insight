// One preference for future decisions. Never infer a historical model from today's setting.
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

export function decisionModel(root=process.env.PRISM_WATCH_ROOT) {
  if (root) {
    if (!isAbsolute(root) || !lstatSync(root).isDirectory()) throw Error('UNAVAILABLE_DIRECTORY');
    const path=join(root,'decision-model.json');
    const stat=lstatSync(path,{throwIfNoEntry:false});
    if (stat) {
      if (!stat.isFile() || stat.size>512) throw Error('INVALID_FILE');
      return check(JSON.parse(readFileSync(path,'utf8')),1);
    }
  }
  const {id:model,effort}=decisionModels.models[0];
  return {model,effort,revision:0};
}

export function modelSnapshot(root, editable) {
  try { return {...decisionModel(root),...decisionModels,editable}; }
  catch { return {state:'unavailable'}; }
}

export async function changeModel(root,python,body) {
  check(body,0);
  if (body.revision!==decisionModel(root).revision) throw Error('STALE_DECISION_MODEL');
  const script=fileURLToPath(new URL('./decision_model.py',import.meta.url));
  const {stdout}=await promisify(execFile)(python,['-IB',script,root,JSON.stringify(body)],
    {timeout:5000,maxBuffer:4096,env:{PATH:'/usr/bin:/bin',PRISM_DISABLE_SIGNAL_PUBLISH:'1'}});
  return check(JSON.parse(stdout),1);
}
