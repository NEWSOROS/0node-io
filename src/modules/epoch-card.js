// "Epoch" card: which epoch is running, how much of it is done and when it ends.
// staking.js owns the RPC and passes the numbers in; this module only shows them.

const NOTE = 'Rewards arrive when the epoch ends and compound with your stake.';

export function formatEpochLeft(ms) {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return 'ending now';
  if (minutes < 60) return `about ${minutes} min left`;
  return `about ${Math.round(minutes / 60)} h left`;
}

// Share of the epoch that is done at `now`, 0–100. The epoch is measured once
// (slots done + estimated end time) and then advances with the clock.
export function epochProgress({ slotIndex, slotsInEpoch, fetchedAt, endsAt }, now) {
  const doneAtFetch = Number(slotIndex) / Number(slotsInEpoch);
  const span = endsAt - fetchedAt;
  if (!Number.isFinite(doneAtFetch) || !(span > 0)) return 100;
  const passed = Math.min(1, Math.max(0, (now - fetchedAt) / span));
  return Math.min(100, (doneAtFetch + (1 - doneAtFetch) * passed) * 100);
}

let shown = null;
let timer = null;

function paint() {
  const title = document.getElementById('epoch-title');
  const left = document.getElementById('epoch-left');
  const bar = document.getElementById('epoch-bar');
  const note = document.getElementById('epoch-note');
  if (!title || !left || !bar || !note) return;

  if (!shown) {
    title.textContent = 'Epoch';
    left.textContent = '—';
    bar.style.width = '0';
    note.textContent = NOTE;
    return;
  }
  const now = Date.now();
  const percent = epochProgress(shown, now);
  title.textContent = `Epoch ${shown.epoch}`;
  left.textContent = formatEpochLeft(shown.endsAt - now);
  bar.style.width = `${percent.toFixed(1)}%`;
  note.textContent = `${Math.floor(percent)}% done. ${NOTE}`;
}

// Pass null when the epoch is unknown (network switched, RPC unavailable).
export function showEpoch(info) {
  shown = info;
  paint();
  if (timer) clearInterval(timer);
  timer = info ? setInterval(paint, 60_000) : null;
}
