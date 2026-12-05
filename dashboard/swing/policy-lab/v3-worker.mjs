import {providerStudy} from './v3-provider-study.mjs';
import {runV3Study} from './runtime/v3-study.mjs';

self.onmessage = ({data}) => {
  try {
    const report = runV3Study(data.source, {...data.evidence, ledgerArm: 'M11'});
    report.providers = providerStudy(data.source, data.evidence, report, data.policyId);
    self.postMessage({report});
  } catch (error) {
    self.postMessage({error: error.message});
  }
};
