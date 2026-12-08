import {createHash,createHmac,randomBytes,createCipheriv,createDecipheriv} from 'node:crypto';
const derive=secret=>{
  if(typeof secret!=='string'||secret.length<24) throw Error('Agentic job shared key is missing');
  return createHash('sha256').update('prism-agentic-job-v1\0').update(secret).digest();
};
export function encodeJob(input,secret) {
  const iv=randomBytes(12), cipher=createCipheriv('aes-256-gcm',derive(secret),iv);
  const encrypted=Buffer.concat([cipher.update(JSON.stringify(input),'utf8'),cipher.final()]);
  return Buffer.concat([iv,cipher.getAuthTag(),encrypted]).toString('base64url');
}
export function decodeJob(encoded,secret) {
  if(typeof encoded!=='string'||encoded.length>16000||!/^[A-Za-z0-9_-]+$/.test(encoded)) throw Error('Invalid job envelope');
  const bytes=Buffer.from(encoded,'base64url');
  if(bytes.length<=28) throw Error('Invalid job envelope');
  const decipher=createDecipheriv('aes-256-gcm',derive(secret),bytes.subarray(0,12));
  decipher.setAuthTag(bytes.subarray(12,28));
  return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)),decipher.final()]).toString('utf8'));
}
export const jobTitle=(owner,runId,secret)=>'Agentic stateful · '+createHmac('sha256',derive(secret)).update(JSON.stringify([owner,runId])).digest('hex').slice(0,24)+' · '+runId;
