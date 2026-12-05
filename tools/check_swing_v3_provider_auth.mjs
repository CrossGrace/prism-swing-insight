import {perplexity} from './swing-v3-market/providers.mjs';

async function checkLuna(key) {
  if (!key?.trim()) return 'NOT_CONFIGURED';
  try {
    const res = await fetch('https://api.openai.com/v1/responses', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(40_000),
      headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + key},
      body: JSON.stringify({model: 'gpt-6-luna', reasoning: {effort: 'max'}, store: false,
        input: 'This is an API connectivity test. Reply with the word OK.', max_output_tokens: 512}),
    });
    if (!res.ok) return 'HTTP_' + res.status;
    const body = await res.json();
    return body.status === 'completed' ? 'OK' : 'INCOMPLETE';
  } catch {
    return 'PROVIDER_UNAVAILABLE';
  }
}

const [web, luna] = await Promise.all([
  perplexity({profile: 'FAST', ticker: '010060'}, {key: process.env.PERPLEXITY_API_KEY?.trim()}),
  checkLuna(process.env.OPENAI_API_KEY),
]);
const status = {perplexity: web.error ?? web.status, luna};
const json = JSON.stringify(status);
console.log(json);
if (!['OK', 'NO_EVIDENCE'].includes(status.perplexity) || status.luna !== 'OK') process.exitCode = 1;
