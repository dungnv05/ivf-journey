import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DUE_DATE_STORAGE_KEY,
  DUE_OWNER_STORAGE_KEY,
  DUE_UNCONFIRMED_STORAGE_KEY,
  clearDueDate,
  computePregnancyFromDueDate,
  createScrollyObserverState,
  getPregnancyStatusDisplay,
  getStageIndexForPregnancy,
  loadDueDate,
  loadDueOwner,
  loadDueUnconfirmed,
  parseIsoDate,
  reduceScrollyObserverStage,
  saveDueDate,
  saveDueOwner,
  saveDueUnconfirmed,
} from '../src/utils/pregnancy.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

function createMockStorage(initialEntries = {}) {
  const store = new Map(Object.entries(initialEntries));
  return {
    getItem(key) {
      return store.has(key) ? store.get(key) : null;
    },
    setItem(key, value) {
      store.set(key, String(value));
    },
    removeItem(key) {
      store.delete(key);
    },
  };
}

function isoDueDateForWeek(rawWeek, now) {
  const daysRemaining = 280 - rawWeek * 7;
  const dueUtcMs =
    Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) +
    daysRemaining * 86400000;
  const d = new Date(dueUtcMs);
  const year = d.getUTCFullYear();
  const month = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

test('storage contract: key, load/save/clear round-trip, owner/unconfirmed sync helpers, and invalid ISO handling', () => {
  assert.equal(DUE_DATE_STORAGE_KEY, 'ivf_thaigiao_due_date');
  assert.equal(DUE_OWNER_STORAGE_KEY, 'ivf_thaigiao_due_owner_v1');
  assert.equal(DUE_UNCONFIRMED_STORAGE_KEY, 'ivf_thaigiao_due_unconfirmed_v1');

  const storage = createMockStorage();
  assert.equal(loadDueDate(storage), '');
  assert.equal(loadDueOwner(storage), '');
  assert.equal(loadDueUnconfirmed(storage), false);

  saveDueDate('2027-04-15', storage);
  assert.equal(storage.getItem(DUE_DATE_STORAGE_KEY), '2027-04-15');
  assert.equal(loadDueDate(storage), '2027-04-15');

  saveDueOwner('user-123', storage);
  assert.equal(loadDueOwner(storage), 'user-123');
  saveDueUnconfirmed(true, storage);
  assert.equal(loadDueUnconfirmed(storage), true);
  saveDueUnconfirmed(false, storage);
  assert.equal(loadDueUnconfirmed(storage), false);
  saveDueOwner('', storage);
  assert.equal(loadDueOwner(storage), '');

  clearDueDate(storage);
  assert.equal(storage.getItem(DUE_DATE_STORAGE_KEY), null);
  assert.equal(loadDueDate(storage), '');

  const originalWindow = globalThis.window;
  try {
    const winStorage = createMockStorage();
    globalThis.window = { localStorage: winStorage };
    saveDueDate('2027-05-20');
    assert.equal(loadDueDate(), '2027-05-20');
    clearDueDate();
    assert.equal(loadDueDate(), '');
  } finally {
    if (originalWindow === undefined) {
      delete globalThis.window;
    } else {
      globalThis.window = originalWindow;
    }
  }

  for (const invalid of ['2026-02-30', 'not-a-date', '', '2026-13-01', null]) {
    assert.equal(parseIsoDate(invalid), null);
    const seeded = createMockStorage(
      invalid === null ? {} : { [DUE_DATE_STORAGE_KEY]: invalid },
    );
    assert.equal(loadDueDate(seeded), '');

    saveDueDate('2027-04-15', storage);
    saveDueDate(invalid, storage);
    assert.equal(loadDueDate(storage), '');
  }
});

test('stage index mapping across full unclamped rawWeek partition', () => {
  const now = new Date(2026, 11, 6);

  for (const emptyOrInvalid of ['', '2026-02-30', 'not-a-date', null]) {
    const info = computePregnancyFromDueDate(emptyOrInvalid, now);
    assert.equal(info.hasDueDate, false);
    assert.equal(getStageIndexForPregnancy(info), 0);
  }
  assert.equal(getStageIndexForPregnancy(null), 0);

  for (const rawWeek of [-5, 0]) {
    const due = isoDueDateForWeek(rawWeek, now);
    const info = computePregnancyFromDueDate(due, now);
    assert.equal(info.hasDueDate, true);
    assert.equal(info.rawWeek, rawWeek);
    assert.equal(info.outOfRange, true);
    assert.equal(getStageIndexForPregnancy(info), 0);

    const storyClamped = computePregnancyFromDueDate(due, 16, 40, now);
    assert.equal(storyClamped.week, 16);
    assert.equal(storyClamped.rawWeek, rawWeek);
    assert.equal(getStageIndexForPregnancy(storyClamped), 0);
  }

  for (const rawWeek of [1, 3, 4]) {
    const due = isoDueDateForWeek(rawWeek, now);
    const info = computePregnancyFromDueDate(due, now);
    assert.equal(info.rawWeek, rawWeek);
    assert.equal(info.outOfRange, false);
    assert.equal(getStageIndexForPregnancy(info), 3);

    const storyClamped = computePregnancyFromDueDate(due, 16, 40, now);
    assert.equal(storyClamped.week, 16);
    assert.equal(getStageIndexForPregnancy(storyClamped), 3);
  }

  for (const rawWeek of [5, 8, 12]) {
    const due = isoDueDateForWeek(rawWeek, now);
    const info = computePregnancyFromDueDate(due, now);
    assert.equal(info.rawWeek, rawWeek);
    assert.equal(getStageIndexForPregnancy(info), 3);
  }

  for (const rawWeek of [13, 20, 27]) {
    const due = isoDueDateForWeek(rawWeek, now);
    const info = computePregnancyFromDueDate(due, now);
    assert.equal(info.rawWeek, rawWeek);
    assert.equal(getStageIndexForPregnancy(info), 4);
  }

  for (const rawWeek of [28, 34, 40]) {
    const due = isoDueDateForWeek(rawWeek, now);
    const info = computePregnancyFromDueDate(due, now);
    assert.equal(info.rawWeek, rawWeek);
    assert.equal(info.outOfRange, false);
    assert.equal(getStageIndexForPregnancy(info), 5);
  }

  for (const rawWeek of [41, 45]) {
    const due = isoDueDateForWeek(rawWeek, now);
    const info = computePregnancyFromDueDate(due, now);
    assert.equal(info.rawWeek, rawWeek);
    assert.equal(info.outOfRange, true);
    assert.equal(getStageIndexForPregnancy(info), 6);
  }
});

test('display contract: out-of-range rawWeek never renders negative or over-40 week labels', () => {
  const now = new Date(2026, 11, 6);

  const earlyInfo = computePregnancyFromDueDate(isoDueDateForWeek(-5, now), now);
  const earlyDisplay = getPregnancyStatusDisplay(earlyInfo);
  assert.equal(earlyDisplay.matchedStageIndex, 0);
  assert.match(earlyDisplay.badgeText, /Ngày dự sinh hiện nằm ngoài chu kỳ 40 tuần/);
  assert.doesNotMatch(earlyDisplay.badgeText, /-\d+/);
  assert.doesNotMatch(earlyDisplay.detailText, /Tuần\s*-?\d+/);

  const zeroInfo = computePregnancyFromDueDate(isoDueDateForWeek(0, now), now);
  const zeroDisplay = getPregnancyStatusDisplay(zeroInfo);
  assert.equal(zeroDisplay.matchedStageIndex, 0);
  assert.match(zeroDisplay.badgeText, /Ngày dự sinh hiện nằm ngoài chu kỳ 40 tuần/);
  assert.doesNotMatch(zeroDisplay.detailText, /Tuần\s*0\b/);

  const postInfo = computePregnancyFromDueDate(isoDueDateForWeek(45, now), now);
  const postDisplay = getPregnancyStatusDisplay(postInfo);
  assert.equal(postDisplay.matchedStageIndex, 6);
  assert.match(postDisplay.detailText, /Ngày dự sinh hiện nằm ngoài chu kỳ 40 tuần/);
  assert.doesNotMatch(postDisplay.badgeText, /4[1-9]|[5-9]\d/);
  assert.doesNotMatch(postDisplay.detailText, /4[1-9]|[5-9]\d/);

  const inRangeInfo = computePregnancyFromDueDate(isoDueDateForWeek(20, now), now);
  const inRangeDisplay = getPregnancyStatusDisplay(inRangeInfo);
  assert.equal(inRangeDisplay.matchedStageIndex, 4);
  assert.equal(inRangeDisplay.badgeText, 'Tuần thai 20');
  assert.equal(inRangeDisplay.trimesterLabel, '3 Tháng Giữa');
});

test('observer-guard pure reducer ignores callbacks before scroll/jump and after viewMode reset', () => {
  let state = createScrollyObserverState(4);
  assert.deepEqual(state, {
    activeStageIndex: 4,
    hasUserScrolled: false,
    isProgrammaticScroll: false,
  });

  state = reduceScrollyObserverStage(state, {
    type: 'INTERSECTION_OBSERVED',
    index: 0,
  });
  assert.equal(state.activeStageIndex, 4);

  state = reduceScrollyObserverStage(state, { type: 'USER_SCROLLED' });
  assert.equal(state.hasUserScrolled, true);

  state = reduceScrollyObserverStage(state, {
    type: 'INTERSECTION_OBSERVED',
    index: 5,
  });
  assert.equal(state.activeStageIndex, 5);

  state = reduceScrollyObserverStage(state, { type: 'VIEW_MODE_RESET' });
  assert.equal(state.hasUserScrolled, false);
  state = reduceScrollyObserverStage(state, {
    type: 'INTERSECTION_OBSERVED',
    index: 0,
  });
  assert.equal(state.activeStageIndex, 5);

  state = reduceScrollyObserverStage(state, {
    type: 'EXPLICIT_JUMP_START',
    index: 3,
  });
  assert.equal(state.activeStageIndex, 3);
  state = reduceScrollyObserverStage(state, {
    type: 'INTERSECTION_OBSERVED',
    index: 1,
  });
  assert.equal(state.activeStageIndex, 3);

  state = reduceScrollyObserverStage(state, { type: 'EXPLICIT_JUMP_END' });
  state = reduceScrollyObserverStage(state, {
    type: 'INTERSECTION_OBSERVED',
    index: 4,
  });
  assert.equal(state.activeStageIndex, 4);

  state = reduceScrollyObserverStage(state, { type: 'DATE_CHANGED', index: 6 });
  assert.equal(state.activeStageIndex, 6);
  assert.equal(state.hasUserScrolled, false);
  state = reduceScrollyObserverStage(state, {
    type: 'INTERSECTION_OBSERVED',
    index: 0,
  });
  assert.equal(state.activeStageIndex, 6);
});

test('Home.jsx and ThaiGiaoPage.jsx share helper imports and preserve PR #5, #7, #8 features', () => {
  const homeSource = fs.readFileSync(
    path.join(repoRoot, 'src/pages/Home.jsx'),
    'utf8',
  );
  const thaiGiaoSource = fs.readFileSync(
    path.join(repoRoot, 'src/pages/ThaiGiaoPage.jsx'),
    'utf8',
  );

  for (const source of [homeSource, thaiGiaoSource]) {
    assert.match(source, /from ['"]\.\.\/utils\/pregnancy['"]/);
    assert.match(source, /\bDUE_DATE_STORAGE_KEY\b/);
    assert.match(source, /\bloadDueDate\b/);
    assert.match(source, /\bsaveDueDate\b/);
    assert.doesNotMatch(source, /'ivf_thaigiao_due_date'|"ivf_thaigiao_due_date"/);
    assert.doesNotMatch(source, /'ivf_thaigiao_due_owner_v1'|"ivf_thaigiao_due_owner_v1"/);
    assert.doesNotMatch(source, /'ivf_thaigiao_due_unconfirmed_v1'|"ivf_thaigiao_due_unconfirmed_v1"/);
    assert.doesNotMatch(source, /function\s+computePregnancyFromDueDate\b/);
    assert.doesNotMatch(source, /function\s+parseIsoDate\b/);
  }

  assert.match(homeSource, /useState\(\(\)\s*=>\s*loadDueDate\(\)\)/);
  assert.match(homeSource, /getStageIndexForPregnancy/);
  assert.match(homeSource, /window\.addEventListener\(['"]storage['"]/);
  assert.match(homeSource, /clearDueDate\(\)/);
  assert.match(homeSource, /onHeaderLogout\(/);
  assert.match(homeSource, /onHeaderAuthChange\(/);
  assert.match(homeSource, /decideSessionEnd\(/);
  assert.match(homeSource, /resolveLocalForUser\(/);
  assert.match(homeSource, /confirmSessionGone\(/);
  assert.match(homeSource, /baby-handoff-banner/);
  assert.match(thaiGiaoSource, /DueDateSyncPrompt/);
  assert.match(thaiGiaoSource, /audioManifestMap/);
});

test('Home session-end and foreign-owner cleanup semantics match dueDateSync contract', async () => {
  const { decideSessionEnd, resolveLocalForUser } = await import(
    '../src/lib/dueDateSync.js'
  );

  // Explicit logout clears even with unconfirmed edits
  assert.equal(
    decideSessionEnd({ trigger: 'logout', hasUnconfirmedEdit: true }),
    'clear',
  );
  assert.equal(
    decideSessionEnd({ trigger: 'logout', hasUnconfirmedEdit: false }),
    'clear',
  );

  // Expired / confirmed signed-out clears when there is no unconfirmed edit
  assert.equal(
    decideSessionEnd({ trigger: 'expired', hasUnconfirmedEdit: false }),
    'clear',
  );
  assert.equal(
    decideSessionEnd({
      trigger: 'signed-out',
      confirm: 'confirmed',
      hasUnconfirmedEdit: false,
    }),
    'clear',
  );

  // Foreign-owner local due date is cleared when a different user signs in
  assert.equal(
    resolveLocalForUser({
      local: '2027-04-15',
      owner: 'user-a',
      userId: 'user-b',
    }),
    '',
  );
  assert.equal(
    resolveLocalForUser({
      local: '2027-04-15',
      owner: 'user-a',
      userId: 'user-a',
    }),
    '2027-04-15',
  );
});
