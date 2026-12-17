const domesticIndices = {'INDEX.KOSPI': '코스피', 'INDEX.KOSDAQ': '코스닥'};
export const isDomesticIndex = entity => Object.hasOwn(domesticIndices, entity);

export const seriesOptions = {
  '1d': '종목 일봉', '1m': '종목 분봉', ...domesticIndices,
  'FRED.NASDAQCOM': '나스닥 종합', 'FRED.SP500': 'S&P 500', 'FRED.DEXKOUS': '원/달러',
  'FRED.DGS2': '미국 국채 2년', 'FRED.DGS10': '미국 국채 10년', 'FRED.VIXCLS': 'VIX',
  'FRED.CPIAUCSL': '미국 소비자물가', 'FRED.UNRATE': '미국 실업률', 'FRED.DFEDTARU': '미국 기준금리 상단',
};

// Check the envelope before rendering, including nested source metadata in DAILY records.
export function archiveOnly(data) {
  function marked(value) {
    if (!value || typeof value !== 'object') return false;
    return Object.entries(value).some(([key,item]) => {
      const field = key.toLowerCase().replaceAll('_','');
      if (['fixture','mock','stagemock','mocklabel','synthetic','simulation','generated'].includes(field) && item) return true;
      if (['origin','provider','source','sourceclass','lane','mode','phase'].includes(field) &&
          typeof item === 'string' && /^(?:mock|fixture|synthetic|simulation|demo|generated)(?:$|[. _-])/i.test(item.trim())) return true;
      return marked(item);
    });
  }
  return data?.lane === 'archive' && data.pit === false && !marked(data);
}
