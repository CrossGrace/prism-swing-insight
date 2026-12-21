import {readFile,writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {inspectPipelines} from '../server/handlers/pipelines.mjs';

const page = await readFile(new URL('../dashboard/swing/gui/pipelines.html',import.meta.url),'utf8');
const data = await inspectPipelines(process.env.PRISM_PIPELINE_ROOT || join(homedir(),'.local/state'));
if (!page.includes('/*SNAPSHOT*/null') || data.issues.includes('journal')) throw Error('Incomplete export');
const payload = JSON.stringify(data).replaceAll('<','\\u003c');
await writeFile(process.argv[2],page.replace('/*SNAPSHOT*/null',()=>payload),{flag:'wx',mode:0o600});
console.log(data.at, data.issues);
