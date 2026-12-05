import {providerStudy} from './v3-provider-study.mjs';
import {historicalStudy} from './runtime/v3-history-study.mjs';
import {runV3Study} from './runtime/v3-study.mjs';

self.onmessage = ({data}) => {
  try {
    const report = runV3Study(data.source, {...data.evidence, ledgerArm: 'M11'});
    report.providers = providerStudy(data.source, data.evidence, report, data.policyId);
    report.history = historicalStudy(data.source, data.evidence);
    self.postMessage({report});
  } catch (error) {
    self.postMessage({error: error.message});
  }
};
