import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {pathToFileURL} from 'node:url';
import {perplexity} from './swing-v3-market/providers.mjs';

async function checkLuna() {
  try {
    const {stdout} = await promisify(execFile)(process.env.PRISM_PYTHON || 'python3',
      ['-m', 'tools.check_swing_v3_luna'], {timeout: 100_000});
    return JSON.parse(stdout);
  } catch (error) {
    try {
      const status = JSON.parse(error.stdout);
      if (/^[A-Z0-9_]{1,48}$/.test(status)) return status;
    } catch {
      // The child may fail before starting the API call.
    }
    return 'PROBE_ERROR';
  }
}

export async function checkProviderAuth({key = process.env.PERPLEXITY_API_KEY?.trim(),
  now = Date.now(), fetcher = fetch, lunaCheck = checkLuna} = {}) {
  const cutoff = new Date(now - 7 * 86_400_000).toISOString();
  const [web, archived, luna] = await Promise.all([
    perplexity({profile: 'FAST', ticker: '010060'}, {key, fetcher, clock: () => now}),
    perplexity({profile: 'TIME_MACHINE', ticker: '010060', asOf: cutoff}, {key, fetcher, clock: () => now}),
    lunaCheck(),
  ]);
  return {perplexity: web.error ?? web.status,
    timeMachine: archived.error ?? archived.status, luna};
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const status = await checkProviderAuth();
  console.log(JSON.stringify(status));
  if (![status.perplexity, status.timeMachine].every(value => ['OK', 'NO_EVIDENCE'].includes(value))
      || status.luna !== 'OK') process.exitCode = 1;
}
