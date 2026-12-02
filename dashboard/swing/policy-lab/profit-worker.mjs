import {tuneOciLadder} from './runtime/profit-study.mjs';

self.onmessage = ({data}) => {
  try {
    self.postMessage({report: tuneOciLadder(data)});
  } catch (error) {
    self.postMessage({error: error.message});
  }
};
