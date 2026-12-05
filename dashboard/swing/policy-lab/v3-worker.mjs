import {runV3Study} from './runtime/v3-study.mjs';

self.onmessage = ({data}) => {
  try {
    self.postMessage({report: runV3Study(data.source, data.evidence)});
  } catch (error) {
    self.postMessage({error: error.message});
  }
};
