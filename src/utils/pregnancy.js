export const DUE_DATE_STORAGE_KEY = 'ivf_thaigiao_due_date';
export const DUE_OWNER_STORAGE_KEY = 'ivf_thaigiao_due_owner_v1';
export const DUE_UNCONFIRMED_STORAGE_KEY = 'ivf_thaigiao_due_unconfirmed_v1';

const MS_PER_DAY = 86400000;
const FULL_TERM_DAYS = 280;

/**
 * Clamp a numeric value into `[min, max]`.
 */
export function clamp(value, min, max) {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

/**
 * Validate a strict `YYYY-MM-DD` calendar date string.
 * Returns `{ year, month, day }` or `null` when invalid.
 */
export function parseIsoDate(raw) {
  if (typeof raw !== 'string') return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const candidate = new Date(year, month - 1, day);
  if (
    candidate.getFullYear() !== year ||
    candidate.getMonth() !== month - 1 ||
    candidate.getDate() !== day
  ) {
    return null;
  }
  return { year, month, day };
}

function getMondayToSundayDay(dateObj) {
  const jsDay = dateObj.getDay();
  return jsDay === 0 ? 7 : jsDay;
}

function getDefaultStorage() {
  if (typeof window !== 'undefined' && window.localStorage) {
    return window.localStorage;
  }
  if (typeof globalThis !== 'undefined' && globalThis.localStorage) {
    return globalThis.localStorage;
  }
  return null;
}

/**
 * Load a validated `YYYY-MM-DD` due date from `localStorage`.
 */
export function loadDueDate(storage = getDefaultStorage()) {
  try {
    if (!storage || typeof storage.getItem !== 'function') return '';
    const raw = storage.getItem(DUE_DATE_STORAGE_KEY);
    return parseIsoDate(raw) ? raw.trim() : '';
  } catch {
    return '';
  }
}

/**
 * Save a valid `YYYY-MM-DD` due date to `localStorage`, or clear on empty/invalid input.
 */
export function saveDueDate(value, storage = getDefaultStorage()) {
  try {
    if (!storage) return;
    if (typeof value === 'string' && parseIsoDate(value)) {
      if (typeof storage.setItem === 'function') {
        storage.setItem(DUE_DATE_STORAGE_KEY, value.trim());
      }
    } else if (typeof storage.removeItem === 'function') {
      storage.removeItem(DUE_DATE_STORAGE_KEY);
    }
  } catch {
    // Ignore storage quota or privacy-mode errors
  }
}

/**
 * Remove the stored due date from `localStorage`.
 */
export function clearDueDate(storage = getDefaultStorage()) {
  try {
    if (!storage || typeof storage.removeItem !== 'function') return;
    storage.removeItem(DUE_DATE_STORAGE_KEY);
  } catch {
    // Ignore storage quota or privacy-mode errors
  }
}

/**
 * Load the YunDev userId that owns the locally stored due date.
 */
export function loadDueOwner(storage = getDefaultStorage()) {
  try {
    if (!storage || typeof storage.getItem !== 'function') return '';
    return storage.getItem(DUE_OWNER_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

/**
 * Persist or clear the YunDev userId that owns the locally stored due date.
 */
export function saveDueOwner(userId, storage = getDefaultStorage()) {
  try {
    if (!storage) return;
    if (typeof userId === 'string' && userId) {
      if (typeof storage.setItem === 'function') {
        storage.setItem(DUE_OWNER_STORAGE_KEY, userId);
      }
    } else if (typeof storage.removeItem === 'function') {
      storage.removeItem(DUE_OWNER_STORAGE_KEY);
    }
  } catch {
    // Ignore storage quota or privacy-mode errors
  }
}

/**
 * Load whether the local due date has an edit not yet confirmed on the server.
 */
export function loadDueUnconfirmed(storage = getDefaultStorage()) {
  try {
    if (!storage || typeof storage.getItem !== 'function') return false;
    return storage.getItem(DUE_UNCONFIRMED_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

/**
 * Persist or clear the unconfirmed-edit flag for due-date sync.
 */
export function saveDueUnconfirmed(value, storage = getDefaultStorage()) {
  try {
    if (!storage) return;
    if (value) {
      if (typeof storage.setItem === 'function') {
        storage.setItem(DUE_UNCONFIRMED_STORAGE_KEY, '1');
      }
    } else if (typeof storage.removeItem === 'function') {
      storage.removeItem(DUE_UNCONFIRMED_STORAGE_KEY);
    }
  } catch {
    // Ignore storage quota or privacy-mode errors
  }
}

/**
 * Compute gestational week/day from an ISO due date (EDD).
 * Supports both `(dueDateStr, now)` and `(dueDateStr, minWeek, maxWeek, now)`.
 */
export function computePregnancyFromDueDate(
  dueDateStr,
  minWeekOrNow = 1,
  maxWeek = 40,
  maybeNow = new Date(),
) {
  const isTwoArgNow = minWeekOrNow instanceof Date;
  const minWeek = isTwoArgNow
    ? 1
    : typeof minWeekOrNow === 'number'
      ? minWeekOrNow
      : 1;
  const effectiveMaxWeek = isTwoArgNow
    ? 40
    : typeof maxWeek === 'number'
      ? maxWeek
      : 40;
  const now = isTwoArgNow
    ? minWeekOrNow
    : maybeNow instanceof Date
      ? maybeNow
      : new Date();

  const parsed = parseIsoDate(dueDateStr);
  if (!parsed) {
    const defaultWeek = clamp(16, minWeek, effectiveMaxWeek);
    return {
      hasDueDate: false,
      rawWeek: 16,
      week: defaultWeek,
      day: 1,
      isClamped: defaultWeek !== 16,
      outOfRange: false,
    };
  }

  const dueUtc = Date.UTC(parsed.year, parsed.month - 1, parsed.day);
  const todayUtc = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const daysRemaining = Math.round((dueUtc - todayUtc) / MS_PER_DAY);
  const gestationalDays = FULL_TERM_DAYS - daysRemaining;
  const rawWeek = Math.floor(gestationalDays / 7);
  const clampedWeek = clamp(rawWeek, minWeek, effectiveMaxWeek);
  const day = clamp(getMondayToSundayDay(now), 1, 7);

  return {
    hasDueDate: true,
    rawWeek,
    week: clampedWeek,
    day,
    isClamped: rawWeek !== clampedWeek,
    outOfRange: rawWeek < 1 || rawWeek > 40,
  };
}

/**
 * Map a pregnancy computation (using unclamped `rawWeek`) to a 0-based `ivfStages` index.
 */
export function getStageIndexForPregnancy(pregnancy) {
  if (
    !pregnancy ||
    !pregnancy.hasDueDate ||
    typeof pregnancy.rawWeek !== 'number' ||
    !Number.isFinite(pregnancy.rawWeek)
  ) {
    return 0;
  }

  const { rawWeek } = pregnancy;
  if (rawWeek < 1) return 0;
  if (rawWeek <= 12) return 3;
  if (rawWeek <= 27) return 4;
  if (rawWeek <= 40) return 5;
  return 6;
}

/**
 * Format safe Vietnamese status labels for the Home due-date banner without exposing
 * negative or over-40 gestational week numbers.
 */
export function getPregnancyStatusDisplay(pregnancy) {
  const matchedStageIndex = getStageIndexForPregnancy(pregnancy);

  if (
    !pregnancy ||
    !pregnancy.hasDueDate ||
    typeof pregnancy.rawWeek !== 'number' ||
    !Number.isFinite(pregnancy.rawWeek)
  ) {
    return {
      statusKind: 'unset',
      matchedStageIndex: 0,
      badgeText: 'Chưa nhập ngày dự sinh',
      trimesterLabel: null,
      detailText:
        'Nhập ngày dự sinh để gợi ý chặng thai kỳ phù hợp và đồng bộ với Truyện thai giáo.',
    };
  }

  const { rawWeek } = pregnancy;

  if (rawWeek < 1) {
    return {
      statusKind: 'out-of-range-early',
      matchedStageIndex,
      badgeText: 'Ngày dự sinh hiện nằm ngoài chu kỳ 40 tuần',
      trimesterLabel: 'Giai đoạn chuẩn bị & theo dõi sớm',
      detailText:
        'Ngày dự sinh hiện nằm ngoài chu kỳ 40 tuần — hành trình gợi ý bắt đầu từ chặng Kích Trứng & Tạo Phôi.',
    };
  }

  if (rawWeek > 40) {
    return {
      statusKind: 'out-of-range-postterm',
      matchedStageIndex,
      badgeText: 'Đã qua ngày dự sinh (Sau mốc 40 tuần)',
      trimesterLabel: 'Sinh & Sau Sinh',
      detailText:
        'Ngày dự sinh hiện nằm ngoài chu kỳ 40 tuần (đã qua mốc dự sinh) — chặng gợi ý: Sinh & Sau Sinh.',
    };
  }

  const trimesterLabel =
    rawWeek <= 12
      ? '3 Tháng Đầu'
      : rawWeek <= 27
        ? '3 Tháng Giữa'
        : '3 Tháng Cuối';

  return {
    statusKind: 'in-range',
    matchedStageIndex,
    badgeText: `Tuần thai ${rawWeek}`,
    trimesterLabel,
    detailText: `Đang ở tuần thai ${rawWeek} · Chặng gợi ý: ${trimesterLabel}.`,
  };
}

export const INITIAL_SCROLLY_OBSERVER_STATE = {
  activeStageIndex: 0,
  hasUserScrolled: false,
  isProgrammaticScroll: false,
};

/**
 * Create the initial scrolly observer-guard state for a given starting stage index.
 */
export function createScrollyObserverState(initialStageIndex = 0) {
  const validIndex =
    typeof initialStageIndex === 'number' &&
    Number.isInteger(initialStageIndex) &&
    initialStageIndex >= 0
      ? initialStageIndex
      : 0;
  return {
    activeStageIndex: validIndex,
    hasUserScrolled: false,
    isProgrammaticScroll: false,
  };
}

/**
 * Pure reducer governing `IntersectionObserver` stage updates so initial mount and
 * `viewMode` toggles do not overwrite the matched stage before user scroll or jump.
 */
export function reduceScrollyObserverStage(state, action) {
  const current = state ?? INITIAL_SCROLLY_OBSERVER_STATE;
  if (!action || typeof action !== 'object') {
    return current;
  }

  switch (action.type) {
    case 'INTERSECTION_OBSERVED': {
      if (!current.hasUserScrolled || current.isProgrammaticScroll) {
        return current;
      }
      if (
        typeof action.index !== 'number' ||
        !Number.isInteger(action.index) ||
        action.index < 0
      ) {
        return current;
      }
      if (action.index === current.activeStageIndex) {
        return current;
      }
      return {
        ...current,
        activeStageIndex: action.index,
      };
    }
    case 'USER_SCROLLED': {
      if (current.isProgrammaticScroll || current.hasUserScrolled) {
        return current;
      }
      return {
        ...current,
        hasUserScrolled: true,
      };
    }
    case 'USER_INTERACTION_SCROLL': {
      return {
        ...current,
        hasUserScrolled: true,
        isProgrammaticScroll: false,
      };
    }
    case 'EXPLICIT_JUMP_START': {
      const nextIndex =
        typeof action.index === 'number' &&
        Number.isInteger(action.index) &&
        action.index >= 0
          ? action.index
          : current.activeStageIndex;
      return {
        activeStageIndex: nextIndex,
        hasUserScrolled: true,
        isProgrammaticScroll: true,
      };
    }
    case 'EXPLICIT_JUMP_END': {
      if (!current.isProgrammaticScroll) {
        return current;
      }
      return {
        ...current,
        isProgrammaticScroll: false,
      };
    }
    case 'DATE_CHANGED': {
      const nextIndex =
        typeof action.index === 'number' &&
        Number.isInteger(action.index) &&
        action.index >= 0
          ? action.index
          : current.activeStageIndex;
      return {
        ...current,
        activeStageIndex: nextIndex,
        hasUserScrolled: false,
        isProgrammaticScroll: false,
      };
    }
    case 'VIEW_MODE_RESET': {
      return {
        ...current,
        hasUserScrolled: false,
        isProgrammaticScroll: false,
      };
    }
    default:
      return current;
  }
}
