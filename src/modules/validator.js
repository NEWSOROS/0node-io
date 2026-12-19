// ============================================
// 0node Validator Stats
//
// Stakewiz (https://stakewiz.com) indexes validators and has every number we
// show: APYs, commission, uptime, voting stats, stake weight.
//
// Resolution order on page load:
//   1. localStorage cache (instant paint, even if stale)
//   2. Our relay, /api/validator-stats (netlify/functions): works where an ISP
//      blocks Stakewiz, and keeps the last known numbers during its outages
//   3. Stakewiz directly, if the relay does not answer
//   4. Explicit unavailable state (we never present hardcoded metrics as live)
//
// Old data stays visible during an outage, but its age is shown explicitly.
// ============================================

import { glassGauge } from './gauge.js';
import { fetchRelay, fetchStakewiz, parseSnapshot } from './validator-stats.js';

const CACHE_KEY = '0node_validator_stats';
const REFRESH_MS = 5 * 60 * 1000;
// The CDN may serve an answer up to 65 minutes old while it refreshes it.
// Anything older means Stakewiz has stopped answering.
const STALE_MS = 90 * 60 * 1000;

// Metrics shown as text. Each row:
//   key      — field name in the Stakewiz response
//   elId     — DOM id of the stat-value span
//   decimals — precision in the animated number
const FIELDS = [
  { key: 'total_apy',    elId: 'stat-total-apy',    decimals: 2, label: 'Total APY' },
  { key: 'staking_apy',  elId: 'stat-staking-apy',  decimals: 2, label: 'Staking APY' },
  { key: 'jito_apy',     elId: 'stat-jito-apy',     decimals: 2, label: 'Jito MEV APY' },
  { key: 'commission',   elId: 'stat-commission',   decimals: 0, label: 'Commission' },
  { key: 'stake_weight', elId: 'stat-stake-weight', decimals: 2, label: 'Stake Weight' },
];

// Metrics shown as gauges. Zone colours are CSS variables, so a gauge follows
// the theme without being redrawn.
const HIGHER_IS_BETTER = [[0.6, 'var(--zone-bad)'], [0.85, 'var(--zone-warn)'], [1, 'var(--zone-good)']];
const LOWER_IS_BETTER = [[0.3, 'var(--zone-good)'], [0.6, 'var(--zone-warn)'], [1, 'var(--zone-bad)']];
const DIALS = [
  { key: 'uptime',       hostId: 'dial-uptime', options: { label: 'Uptime', zones: HIGHER_IS_BETTER } },
  { key: 'vote_success', hostId: 'dial-vote',   options: { label: 'Voting rate', decimals: 2, zones: HIGHER_IS_BETTER } },
  { key: 'skip_rate',    hostId: 'dial-skip',   options: { label: 'Skip rate', decimals: 2, max: 10, zones: LOWER_IS_BETTER } },
];
const gauges = new Map(); // metric key → gauge

function getCached() {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    return raw ? parseSnapshot(JSON.parse(raw)) : null;
  } catch {
    try { localStorage.removeItem(CACHE_KEY); } catch (_) { /* storage unavailable */ }
    return null;
  }
}

function setCache(snapshot) {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(snapshot));
  } catch { /* quota exceeded — ignore */ }
}

async function fetchStats() {
  let snapshot;
  try {
    snapshot = await fetchRelay();
  } catch (err) {
    console.warn('Stats relay failed, asking Stakewiz directly:', err?.message);
    snapshot = { data: await fetchStakewiz(8_000), ts: Date.now() };
  }
  setCache(snapshot);
  return snapshot;
}

// --- Loading / error UI helpers ---

function setAllLoading() {
  for (const field of FIELDS) {
    const el = document.getElementById(field.elId);
    if (el) {
      el.classList.add('stat-loading');
      el.textContent = '';
    }
  }
}

function clearLoading() {
  for (const field of FIELDS) {
    document.getElementById(field.elId)?.classList.remove('stat-loading');
  }
}

function markErrorOnUpdatedRow(message) {
  const updated = document.getElementById('stats-updated');
  if (updated) {
    updated.textContent = message;
    updated.classList.add('stats-updated-error');
  }
}

function markMetricsUnavailable() {
  clearLoading();
  for (const field of FIELDS) {
    const el = document.getElementById(field.elId);
    if (!el) continue;
    el.textContent = '—';
    el.classList.add('stat-error');
  }
  for (const gauge of gauges.values()) gauge.set(null);
}

// --- Animation ---

function animateValue(el, target, decimals, duration = 600) {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
    el.textContent = target.toFixed(decimals);
    return;
  }
  const start = parseFloat(el.textContent) || 0;
  const startTime = performance.now();

  function update(now) {
    const elapsed = now - startTime;
    const progress = Math.min(elapsed / duration, 1);
    const eased = 1 - Math.pow(1 - progress, 3);
    const current = start + (target - start) * eased;
    el.textContent = current.toFixed(decimals);
    if (progress < 1) requestAnimationFrame(update);
  }

  requestAnimationFrame(update);
}

// --- Apply data to DOM ---

function formatAge(ageMs) {
  const minutes = Math.max(1, Math.round(ageMs / 60_000));
  if (minutes < 60) return `${minutes} min old`;
  const hours = Math.round(minutes / 60);
  return `${hours}h old`;
}

function applyStats({ data, ts }, refreshing = false) {
  clearLoading();

  for (const field of FIELDS) {
    const el = document.getElementById(field.elId);
    if (!el || data[field.key] == null) continue;
    el.classList.remove('stat-error');
    animateValue(el, parseFloat(data[field.key]), field.decimals);
  }

  for (const [key, gauge] of gauges) {
    if (data[key] != null) gauge.set(data[key]);
  }

  const yieldInfo = document.getElementById('stat-yield');
  if (yieldInfo && data.total_apy != null) {
    yieldInfo.textContent = `About ${data.total_apy.toFixed(2)} SOL a year on a 100 SOL stake at today’s rate.`;
  }

  // Total APY also shown inline in the staking panel.
  const apyInfo = document.getElementById('staking-panel-apy');
  if (apyInfo && data.total_apy != null) {
    apyInfo.textContent = `~${parseFloat(data.total_apy).toFixed(2)}%`;
  }

  // Commission is repeated in the staking form ("0node (N% fee)").
  const commissionInfo = document.getElementById('validator-commission');
  if (commissionInfo && data.commission != null) {
    commissionInfo.textContent = `0node (${data.commission}% fee)`;
  }

  const updated = document.getElementById('stats-updated');
  if (updated) {
    const age = Date.now() - ts;
    const stale = !refreshing && age > STALE_MS;
    updated.classList.toggle('stats-updated-error', stale);
    if (refreshing) updated.textContent = `Showing cached data (${formatAge(age)}), refreshing...`;
    else if (stale) updated.textContent = `Stakewiz is not answering — last known data, ${formatAge(age)}.`;
    else updated.textContent = `Updated ${new Date(ts).toLocaleTimeString()}`;
  }
}

// --- Entry ---

export function initValidatorStats() {
  for (const { key, hostId, options } of DIALS) {
    const host = document.getElementById(hostId);
    if (host) gauges.set(key, glassGauge(host, options));
  }

  // Paint from cache immediately if available, else show skeletons.
  const cached = getCached();
  if (cached) applyStats(cached, true);
  else setAllLoading();

  fetchStats()
    .then(snapshot => applyStats(snapshot))
    .catch(err => {
      console.warn('Validator stats are unavailable:', err?.message);
      if (cached) {
        markErrorOnUpdatedRow(`Live metrics unavailable — cached data is ${formatAge(Date.now() - cached.ts)}. Retrying automatically.`);
      } else {
        markMetricsUnavailable();
        markErrorOnUpdatedRow('Live metrics unavailable. Retrying automatically.');
      }
    });

  // Background refresh. Silent on failure — old numbers remain.
  setInterval(() => {
    fetchStats()
      .then(snapshot => applyStats(snapshot))
      .catch(() => { /* silent — data already on screen stays */ });
  }, REFRESH_MS);
}
