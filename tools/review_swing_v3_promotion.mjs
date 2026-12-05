import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';

function verifiedReport(report) {
  return report?.schema === 'prism-swing-v3-forward' && report.version === 1
    && typeof report.planId === 'string' && Number.isInteger(report.captured)
    && Array.isArray(report.range) && report.range.length === 2;
}

export function promotionReview(initial, extension) {
  if (!verifiedReport(initial) || (extension && !verifiedReport(extension))) throw new Error('전진 검증 보고서를 확인하세요.');
  const passing = report => report?.verdict === 'OPERATOR_REVIEW' && report.gates?.result === true
    && report.gates?.completeFrozenCalendar === true && report.covered === report.captured;
  const initialPass = passing(initial) && initial.captured >= 20;
  const distinctExtension = extension && extension.ticker === initial.ticker
    && extension.planId !== initial.planId && initial.range[1] < extension.range[0];
  const extensionPass = distinctExtension && passing(extension) && extension.captured >= 60;
  const oneStudyPass = passing(initial) && initial.gates?.additional60Sessions && initial.captured >= 80;
  return {ticker: initial.ticker, initialDays: initial.captured,
    extensionDays: oneStudyPass ? initial.captured - 20 : distinctExtension ? extension.captured : 0,
    initialPass: Boolean(initialPass), extensionPass: Boolean(extensionPass || oneStudyPass),
    verdict: initialPass && (extensionPass || oneStudyPass) ? 'OPERATOR_REVIEW' : 'HOLD'};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , initial, extension, extra] = process.argv;
  if (!initial || extra) throw new Error('Usage: node tools/review_swing_v3_promotion.mjs <initial-report.json> [extension-report.json]');
  const parse = file => JSON.parse(readFileSync(file, 'utf8'));
  console.log(JSON.stringify(promotionReview(parse(initial), extension && parse(extension)), null, 2));
}
