import {chartTimeKey} from './data.mjs';

const MARKER_COLORS = Object.freeze({buy: '#c34545', sell: '#316fae', mixed: '#6b587d'});

function canonicalDecimal(value) {
  if (typeof value !== 'string' || !/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)) return null;
  const negative = value.startsWith('-');
  const unsigned = negative ? value.slice(1) : value;
  const [integer, fraction = ''] = unsigned.split('.');
  const normalizedFraction = fraction.replace(/0+$/, '');
  const normalized = normalizedFraction ? `${integer}.${normalizedFraction}` : integer;
  return /^0(?:\.0*)?$/.test(normalized) ? '0' : `${negative ? '-' : ''}${normalized}`;
}

function makeMarkerId(eventIds, usedIds, sourceIds) {
  let markerId = eventIds.length === 1 ? eventIds[0] : `__trade_group__:${JSON.stringify(eventIds)}`;
  let suffix = 1;
  while (usedIds.has(markerId) || (eventIds.length > 1 && sourceIds.has(markerId))) {
    markerId = `__trade_group__:${JSON.stringify(eventIds)}:${suffix++}`;
  }
  usedIds.add(markerId);
  return markerId;
}

export function buildTradeMarkers(events, preparedSeries, {markerColors = MARKER_COLORS, distinguishSignals = false} = {}) {
  if (!Array.isArray(events)) throw new TypeError('Trade events must be an array.');
  if (!preparedSeries?.barsById || !preparedSeries?.chartTimeByBarId) throw new TypeError('Prepared candle data is required.');

  const eventsById = new Map();
  const groups = new Map();
  const unplaced = [];
  for (const event of events) {
    if (!event || typeof event.eventId !== 'string' || event.eventId.length === 0) {
      throw new TypeError('Every trade event requires its source eventId.');
    }
    if (eventsById.has(event.eventId)) throw new TypeError(`Duplicate source eventId: ${event.eventId}`);
    eventsById.set(event.eventId, event);

    const skip = reason => unplaced.push({eventId: event.eventId, reason, event});
    if (!['signal', 'fill'].includes(event.kind)) { skip('event_kind_has_no_price_marker'); continue; }
    if (event.status !== 'recorded') { skip('event_not_recorded'); continue; }
    if (!['buy', 'sell'].includes(event.side)) { skip('side_missing'); continue; }
    if (event.identityState !== 'source') { skip('source_event_identity_missing'); continue; }
    if (!event.barRef) { skip('exact_bar_reference_missing'); continue; }
    const bar = preparedSeries.barsById.get(event.barRef);
    const time = preparedSeries.chartTimeByBarId.get(event.barRef);
    if (!bar || time === undefined) { skip('exact_bar_not_in_series'); continue; }
    if (event.symbol !== preparedSeries.symbol || event.venue !== preparedSeries.venue) { skip('symbol_or_venue_mismatch'); continue; }
    if (event.sessionDate !== bar.sessionDate) { skip('session_date_mismatch'); continue; }

    if (event.occurredAt !== null) {
      const occurredAt = Date.parse(event.occurredAt);
      const startAt = Date.parse(bar.startAt);
      const endAt = Date.parse(bar.endAt);
      const insideBar = Number.isFinite(occurredAt) && occurredAt >= startAt && occurredAt < endAt;
      const signalAtClose = event.kind === 'signal' && occurredAt === endAt;
      if (!insideBar && !signalAtClose) { skip('event_time_outside_exact_bar'); continue; }
    }

    const priceField = event.kind === 'fill' ? 'fill' : 'signal';
    const priceText = event.prices?.[priceField];
    const priceKey = canonicalDecimal(priceText);
    const price = priceKey === null ? NaN : Number(priceText);
    if (!Number.isFinite(price)) { skip('recorded_price_missing_or_invalid'); continue; }

    const key = `${chartTimeKey(time)}|${priceKey}`;
    const group = groups.get(key) ?? {time, price, priceKey, events: []};
    group.events.push(event);
    groups.set(key, group);
  }

  const markerIndex = new Map();
  const markers = [];
  const usedIds = new Set();
  let previousTimeOrder = null;
  for (const group of groups.values()) {
    const eventIds = group.events.map(event => event.eventId);
    const sides = new Set(group.events.map(event => event.side));
    const kinds = new Set(group.events.map(event => event.kind));
    const side = sides.size === 1 ? group.events[0].side : 'mixed';
    const kind = kinds.size === 1 ? group.events[0].kind : 'mixed';
    const timeOrder = typeof group.time === 'number'
      ? group.time
      : typeof group.time === 'string' ? group.time
        : `${String(group.time.year).padStart(4, '0')}-${String(group.time.month).padStart(2, '0')}-${String(group.time.day).padStart(2, '0')}`;
    if (previousTimeOrder !== null && timeOrder < previousTimeOrder) {
      const error = new TypeError('Trade event order regressed; chart marker construction will not sort it.');
      error.code = 'TRADE_EVENT_OUT_OF_ORDER';
      throw error;
    }
    previousTimeOrder = timeOrder;
    const id = makeMarkerId(eventIds, usedIds, eventsById);
    const marker = {
      id,
      time: group.time,
      position: 'atPriceMiddle',
      price: group.price,
      shape: distinguishSignals && kind === 'signal' ? 'circle'
        : side === 'buy' ? 'arrowUp'
          : side === 'sell' ? 'arrowDown' : 'circle',
      color: markerColors[side] ?? MARKER_COLORS[side],
      size: 1.4,
      ...(eventIds.length > 1 ? {text: `${eventIds.length}건`} : {}),
    };
    const entry = Object.freeze({
      markerId: id,
      priceText: group.events[0].prices[group.events[0].kind === 'fill' ? 'fill' : 'signal'],
      price: group.price,
      time: group.time,
      timeZone: preparedSeries.timeZone,
      eventIds: Object.freeze([...eventIds]),
      events: Object.freeze([...group.events]),
      side,
    });
    markerIndex.set(id, entry);
    markers.push(marker);
  }

  return {markers, markerIndex, eventsById, unplaced};
}

export function resolveMarkerSelection(parameters, markerIndex) {
  const objectId = parameters?.hoveredInfo?.objectId ?? parameters?.hoveredObjectId;
  if (typeof objectId !== 'string') return null;
  const marker = markerIndex?.get(objectId);
  if (!marker) return null;
  if (marker.eventIds.length === 1) {
    const eventId = marker.eventIds[0];
    return {kind: 'event', eventId, event: marker.events[0], origin: 'chart'};
  }
  return {
    kind: 'group',
    markerId: marker.markerId,
    eventIds: [...marker.eventIds],
    events: [...marker.events],
    chartBucket: {time: marker.time, priceText: marker.priceText, timeZone: marker.timeZone},
    origin: 'chart',
  };
}

export function createTradeSelectionModel(events, onChange = () => {}) {
  if (!Array.isArray(events) || typeof onChange !== 'function') throw new TypeError('Events and a selection callback are required.');
  const eventsById = new Map();
  for (const event of events) {
    if (!event || typeof event.eventId !== 'string' || eventsById.has(event.eventId)) {
      throw new TypeError('The selection model requires unique source event IDs.');
    }
    eventsById.set(event.eventId, event);
  }
  let selectedEventId = null;
  const listeners = new Set();

  function clearSelection() {
    const hadSelection = selectedEventId !== null;
    selectedEventId = null;
    return hadSelection;
  }

  function select(eventId, origin) {
    const event = eventsById.get(eventId);
    if (!event) return false;
    selectedEventId = eventId;
    const selection = {kind: 'event', eventId, event, origin};
    onChange(selection);
    for (const listener of listeners) listener(selection);
    return selection;
  }

  return {
    get selectedEventId() { return selectedEventId; },
    get selectedEvent() { return selectedEventId === null ? null : eventsById.get(selectedEventId); },
    selectFromChart(selection) {
      if (selection?.kind === 'group') {
        clearSelection();
        return {kind: 'group', ...selection};
      }
      if (selection?.kind !== 'event') return false;
      return select(selection.eventId, 'chart');
    },
    selectFromList(eventId) { return select(eventId, 'list'); },
    clearSelection,
    subscribe(listener) {
      if (typeof listener !== 'function') throw new TypeError('Selection listener must be a function.');
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

const SIDE_LABELS = Object.freeze({buy: '매수', sell: '매도'});
const EVIDENCE_LABELS = Object.freeze({
  observed: '관측', restored: '복원', synthetic: '합성', missing: '누락',
  unverified: '미검증', invalid: '오류',
});

function labelFor(event) {
  const side = SIDE_LABELS[event.side] ?? '방향 미상';
  const kind = event.kind === 'fill' ? '체결' : '신호';
  const glyph = event.kind === 'fill' ? (event.side === 'buy' ? '▲' : '▼') : '○';
  const evidence = EVIDENCE_LABELS[event.provenance?.evidenceState] ?? '상태 미상';
  const quantity = typeof event.quantity === 'string' ? event.quantity : null;
  const priceField = event.kind === 'fill' ? 'fill' : 'signal';
  const price = event.prices?.[priceField] ?? null;
  return {
    eventId: event.eventId,
    markerId: null,
    kind: event.kind,
    side: event.side,
    glyph,
    title: `${side} ${kind}`,
    reference: event.eventId,
    evidence,
    evidenceState: event.provenance?.evidenceState ?? 'unavailable',
    occurredAt: event.occurredAt ?? null,
    price,
    quantity,
    ariaLabel: [
      `${event.kind === 'fill' ? '모의 체결' : '기록 신호'} ${side}`,
      `eventId ${event.eventId}`,
      `시각 ${event.occurredAt ?? '기록 없음'}`,
      `${event.kind === 'fill' ? '체결가' : '신호가'} ${price ?? '기록 없음'}`,
      `수량 ${quantity ?? '기록 없음'}`,
      evidence,
    ].join(' · '),
  };
}

/** Return one separately selectable label for each recorded event at plotted points. */
export function buildTradeEventLabels(markerData) {
  if (!(markerData?.markerIndex instanceof Map)) return [];
  const labels = [];
  for (const marker of markerData.markerIndex.values()) {
    for (const event of marker.events) {
      labels.push({
        ...labelFor(event),
        markerId: marker.markerId,
        time: marker.time,
        price: marker.priceText,
        priceValue: marker.price,
      });
    }
  }
  return labels;
}

function overlaps(first, second, gap) {
  return first.left < second.left + second.width + gap
    && first.left + first.width + gap > second.left
    && first.top < second.top + second.height + gap
    && first.top + first.height + gap > second.top;
}

function clamp(value, minimum, maximum) {
  return Math.max(minimum, Math.min(maximum, value));
}

/**
 * Fan labels out from their exact chart coordinates. Only the pill moves;
 * anchorX/anchorY remain the source time and price coordinates for its leader.
 */
export function layoutTradeEventLabels(items, {
  width,
  height,
  pillWidth = 148,
  pillHeight = 38,
  gap = 6,
  anchorGap = 12,
  edge = 4,
} = {}) {
  if (!Array.isArray(items) || !Number.isFinite(width) || !Number.isFinite(height)
      || width <= 0 || height <= 0) return [];

  const visible = items.filter(item => Number.isFinite(item.anchorX) && Number.isFinite(item.anchorY)
      && item.anchorX >= 0 && item.anchorX <= width && item.anchorY >= 0 && item.anchorY <= height)
    .map(item => ({...item, width: pillWidth, height: pillHeight}))
    .sort((first, second) => first.anchorY - second.anchorY || first.anchorX - second.anchorX
      || first.eventId.localeCompare(second.eventId));
  const placed = [];

  for (const item of visible) {
    const candidates = [];
    const rows = Math.max(3, visible.length + 1);
    for (let row = 0; row < rows; row += 1) {
      const vertical = -pillHeight / 2 + row * (pillHeight + gap);
      candidates.push({left: item.anchorX + anchorGap, top: item.anchorY + vertical});
      candidates.push({left: item.anchorX - pillWidth - anchorGap, top: item.anchorY + vertical});
      if (row > 0) {
        const reverseVertical = -pillHeight / 2 - row * (pillHeight + gap);
        candidates.push({left: item.anchorX + anchorGap, top: item.anchorY + reverseVertical});
        candidates.push({left: item.anchorX - pillWidth - anchorGap, top: item.anchorY + reverseVertical});
      }
    }

    let position = null;
    for (const candidate of candidates) {
      const left = clamp(candidate.left, edge, Math.max(edge, width - pillWidth - edge));
      const top = clamp(candidate.top, edge, Math.max(edge, height - pillHeight - edge));
      const rect = {left, top, width: pillWidth, height: pillHeight};
      const coversAnchor = item.anchorX >= left - 2 && item.anchorX <= left + pillWidth + 2
        && item.anchorY >= top - 2 && item.anchorY <= top + pillHeight + 2;
      if (!coversAnchor && !placed.some(other => overlaps(rect, other, gap))) {
        position = rect;
        break;
      }
    }
    if (!position) {
      const candidate = candidates[0] ?? {left: item.anchorX + anchorGap, top: item.anchorY};
      position = {
        left: clamp(candidate.left, edge, Math.max(edge, width - pillWidth - edge)),
        top: clamp(candidate.top, edge, Math.max(edge, height - pillHeight - edge)),
        width: pillWidth,
        height: pillHeight,
      };
    }
    placed.push({...item, ...position});
  }
  return placed;
}
