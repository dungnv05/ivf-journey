import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useReducedMotion } from 'framer-motion';
import { ArrowLeft, ArrowRight, BookOpen, CalendarDays } from 'lucide-react';
import { allStories, getStory, thaiGiaoWeeks } from '../data/thaiGiao';
import ThaiGiaoLibrary from '../components/ThaiGiaoLibrary';
import ThaiGiaoStoryView from '../components/ThaiGiaoStoryView';
import DueDateSyncPrompt from '../components/DueDateSyncPrompt';
import {
  confirmSessionGone,
  getHeaderAuth,
  onHeaderAuthChange,
  onHeaderLogout,
  readCsrfCookie,
  refreshSession,
} from '../lib/wwwAuth';
import {
  createDueDateApi,
  decideAfterFailure,
  decideDueDateSync,
  decideSessionEnd,
  isSyncLaterFor,
  resolveLocalForUser,
  setSyncLaterUser,
} from '../lib/dueDateSync';
import { createSaveQueue } from '../lib/dueDateSaveQueue';
import {
  AUDIO_SPEED_OPTIONS,
  buildStoryAudioUrl,
  DEFAULT_AUDIO_BASE_URL,
  loadAudioManifest,
  loadPlaybackSpeed,
  resolveAudioBaseUrl,
  savePlaybackSpeed,
} from '../lib/thaiGiaoAudio';
import './ThaiGiaoPage.css';

const STORAGE_KEYS = {
  DUE_DATE: 'ivf_thaigiao_due_date',
  DUE_OWNER: 'ivf_thaigiao_due_owner_v1',
  DUE_UNCONFIRMED: 'ivf_thaigiao_due_unconfirmed_v1',
  READ_STORIES: 'ivf_thaigiao_read_stories',
  READING_PREFS: 'ivf_thaigiao_reading_prefs',
};

const MS_PER_DAY = 86400000;
const SYNC_FAILED_NOTE =
  'Chưa lưu được lên tài khoản, ngày trên máy vẫn được giữ.';
const SESSION_EXPIRED_NOTE = 'Phiên đã hết hạn — đăng nhập lại để lưu';
const FULL_TERM_DAYS = 280;
const STORY_ID_PATTERN = /^w\d+-d[1-7]$/;

const DAY_LABELS = {
  1: 'Thứ Hai',
  2: 'Thứ Ba',
  3: 'Thứ Tư',
  4: 'Thứ Năm',
  5: 'Thứ Sáu',
  6: 'Thứ Bảy',
  7: 'Chủ Nhật',
};

const MEDICAL_DISCLAIMER =
  'Lưu ý y khoa: Các câu chuyện thai giáo và ghi chú phát triển thai kỳ trên trang này được biên soạn phục vụ mục đích giáo dục, thư giãn và gắn kết gia đình, hoàn toàn không phải tư vấn y khoa và không thay thế chẩn đoán hay chỉ định cá nhân hóa của bác sĩ sản phụ khoa. Khi có dấu hiệu bất thường trong thai kỳ, mẹ hãy liên hệ bác sĩ hoặc cơ sở y tế theo dõi ngay.';

const WORDS_PER_MINUTE = 105;
const SPEECH_WATCHDOG_GRACE_MS = 20000;
const SPEECH_WATCHDOG_MIN_MS = 30000;
const SPEECH_WATCHDOG_MAX_MS = 180000;

function clamp(value, min, max) {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

function estimateSpeechTimeoutMs(text) {
  const words =
    typeof text === 'string'
      ? text.trim().split(/\s+/).filter(Boolean).length
      : 0;
  const estimatedSeconds = (words / WORDS_PER_MINUTE) * 60;
  const totalMs = estimatedSeconds * 1000 + SPEECH_WATCHDOG_GRACE_MS;
  return clamp(
    Math.round(totalMs),
    SPEECH_WATCHDOG_MIN_MS,
    SPEECH_WATCHDOG_MAX_MS,
  );
}

function parseStrictInt(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) return null;
  const num = Number(trimmed);
  return Number.isSafeInteger(num) ? num : null;
}

function parseIsoDate(raw) {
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

function computePregnancyFromDueDate(dueDateStr, minWeek, maxWeek, now = new Date()) {
  const parsed = parseIsoDate(dueDateStr);
  if (!parsed) {
    const defaultWeek = clamp(16, minWeek, maxWeek);
    return {
      hasDueDate: false,
      rawWeek: 16,
      week: defaultWeek,
      day: 1,
      isClamped: defaultWeek !== 16,
    };
  }

  const dueUtc = Date.UTC(parsed.year, parsed.month - 1, parsed.day);
  const todayUtc = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const daysRemaining = Math.round((dueUtc - todayUtc) / MS_PER_DAY);
  const gestationalDays = FULL_TERM_DAYS - daysRemaining;
  const rawWeek = Math.floor(gestationalDays / 7);
  const clampedWeek = clamp(rawWeek, minWeek, maxWeek);
  const day = clamp(getMondayToSundayDay(now), 1, 7);

  return {
    hasDueDate: true,
    rawWeek,
    week: clampedWeek,
    day,
    isClamped: rawWeek !== clampedWeek,
  };
}

function loadDueDate() {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return '';
    const raw = window.localStorage.getItem(STORAGE_KEYS.DUE_DATE);
    return parseIsoDate(raw) ? raw.trim() : '';
  } catch {
    return '';
  }
}

function saveDueDate(value) {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    if (value) {
      window.localStorage.setItem(STORAGE_KEYS.DUE_DATE, value);
    } else {
      window.localStorage.removeItem(STORAGE_KEYS.DUE_DATE);
    }
  } catch {
    // Ignore storage quota or privacy-mode errors
  }
}

function loadDueOwner() {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return '';
    return window.localStorage.getItem(STORAGE_KEYS.DUE_OWNER) || '';
  } catch {
    return '';
  }
}

function saveDueOwner(userId) {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    if (typeof userId === 'string' && userId) {
      window.localStorage.setItem(STORAGE_KEYS.DUE_OWNER, userId);
    } else {
      window.localStorage.removeItem(STORAGE_KEYS.DUE_OWNER);
    }
  } catch {
    // Ignore storage quota or privacy-mode errors
  }
}

function loadDueUnconfirmed() {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return false;
    return window.localStorage.getItem(STORAGE_KEYS.DUE_UNCONFIRMED) === '1';
  } catch {
    return false;
  }
}

function saveDueUnconfirmed(value) {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    if (value) {
      window.localStorage.setItem(STORAGE_KEYS.DUE_UNCONFIRMED, '1');
    } else {
      window.localStorage.removeItem(STORAGE_KEYS.DUE_UNCONFIRMED);
    }
  } catch {
    // Ignore storage quota or privacy-mode errors
  }
}

function loadReadStories() {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return [];
    const raw = window.localStorage.getItem(STORAGE_KEYS.READ_STORIES);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const valid = parsed.filter(
      (item) => typeof item === 'string' && STORY_ID_PATTERN.test(item),
    );
    return Array.from(new Set(valid));
  } catch {
    return [];
  }
}

function saveReadStories(ids) {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(STORAGE_KEYS.READ_STORIES, JSON.stringify(ids));
  } catch {
    // Ignore storage quota or privacy-mode errors
  }
}

function loadReadingPrefs() {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return { darkMode: false, largeText: false };
    }
    const raw = window.localStorage.getItem(STORAGE_KEYS.READING_PREFS);
    if (!raw) return { darkMode: false, largeText: false };
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { darkMode: false, largeText: false };
    }
    return {
      darkMode: parsed.darkMode === true,
      largeText: parsed.largeText === true,
    };
  } catch {
    return { darkMode: false, largeText: false };
  }
}

function saveReadingPrefs(prefs) {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(
      STORAGE_KEYS.READING_PREFS,
      JSON.stringify({
        darkMode: prefs.darkMode === true,
        largeText: prefs.largeText === true,
      }),
    );
  } catch {
    // Ignore storage quota or privacy-mode errors
  }
}

function detectSpeechSupport() {
  if (typeof window === 'undefined') return false;
  return (
    'speechSynthesis' in window &&
    window.speechSynthesis !== null &&
    typeof window.speechSynthesis.speak === 'function' &&
    typeof window.speechSynthesis.cancel === 'function' &&
    typeof window.SpeechSynthesisUtterance === 'function'
  );
}

function ThaiGiaoPage() {
  const prefersReducedMotion = useReducedMotion();
  const [searchParams, setSearchParams] = useSearchParams();

  const weekBounds = useMemo(() => {
    if (thaiGiaoWeeks.length === 0) {
      return { minWeek: 16, maxWeek: 16 };
    }
    return {
      minWeek: thaiGiaoWeeks[0].week,
      maxWeek: thaiGiaoWeeks[thaiGiaoWeeks.length - 1].week,
    };
  }, []);

  const [dueDate, setDueDate] = useState(() => loadDueDate());
  const [readStoryList, setReadStoryList] = useState(() => loadReadStories());
  const [readingPrefs, setReadingPrefs] = useState(() => loadReadingPrefs());
  const [libraryWeekOverride, setLibraryWeekOverride] = useState(null);
  const [speechSupported] = useState(() => detectSpeechSupport());
  const [speakingStoryId, setSpeakingStoryId] = useState(null);
  const audioBaseUrl = useMemo(
    () =>
      resolveAudioBaseUrl(
        import.meta.env?.VITE_AUDIO_BASE_URL || DEFAULT_AUDIO_BASE_URL,
      ),
    [],
  );
  const [audioManifestMap, setAudioManifestMap] = useState(() => new Map());
  const [manifestStatus, setManifestStatus] = useState(() =>
    audioBaseUrl ? 'loading' : 'error',
  );
  const [playbackSpeed, setPlaybackSpeed] = useState(() => loadPlaybackSpeed());
  const [audioStopToken, setAudioStopToken] = useState(0);
  const [auth, setAuth] = useState(() => getHeaderAuth());
  const [syncStatus, setSyncStatus] = useState('idle');
  const [syncPrompt, setSyncPrompt] = useState(null);
  const [syncBusy, setSyncBusy] = useState(false);
  const [syncNote, setSyncNote] = useState('');
  const [retryTick, setRetryTick] = useState(0);

  const mountedRef = useRef(true);
  const syncSeqRef = useRef(0);
  const dueDateRef = useRef(dueDate);
  dueDateRef.current = dueDate;
  const authRef = useRef(auth);
  authRef.current = auth;
  const lastSyncedRef = useRef(undefined);
  const needsRetryRef = useRef(false);
  const lastRetryAtRef = useRef(0);
  const saveQueueRef = useRef(null);
  const prevNonLoadingAuthStateRef = useRef(
    auth.state !== 'loading' ? auth.state : null,
  );
  const prevAuthKeyRef = useRef(`${auth.state}:${auth.userId || ''}`);
  const unconfirmedEditRef = useRef(loadDueUnconfirmed());
  const setUnconfirmedEdit = useCallback((value) => {
    const next = Boolean(value);
    unconfirmedEditRef.current = next;
    saveDueUnconfirmed(next);
  }, []);

  const dueDateApi = useMemo(
    () =>
      createDueDateApi({
        fetchImpl:
          typeof window !== 'undefined'
            ? window.fetch.bind(window)
            : undefined,
        readCsrf: readCsrfCookie,
        refresh: refreshSession,
      }),
    [],
  );

  const speechSessionRef = useRef(0);
  const speechTimerRef = useRef(null);
  const articleRef = useRef(null);
  const libraryRef = useRef(null);

  const currentPregnancy = useMemo(
    () =>
      computePregnancyFromDueDate(
        dueDate,
        weekBounds.minWeek,
        weekBounds.maxWeek,
      ),
    [dueDate, weekBounds.minWeek, weekBounds.maxWeek],
  );

  const tuanParam = searchParams.get('tuan');
  const ngayParam = searchParams.get('ngay');
  const hasQuerySelection = tuanParam !== null || ngayParam !== null;

  const parsedTuan = parseStrictInt(tuanParam);
  const parsedNgay = parseStrictInt(ngayParam);

  const selectedWeek =
    hasQuerySelection && parsedTuan !== null
      ? clamp(parsedTuan, weekBounds.minWeek, weekBounds.maxWeek)
      : currentPregnancy.week;

  const selectedDay =
    hasQuerySelection && parsedNgay !== null
      ? clamp(parsedNgay, 1, 7)
      : hasQuerySelection
        ? 1
        : currentPregnancy.day;

  const selectedStory = useMemo(
    () => getStory(selectedWeek, selectedDay),
    [selectedWeek, selectedDay],
  );

  const selectedWeekData = useMemo(
    () => thaiGiaoWeeks.find((item) => item.week === selectedWeek) ?? null,
    [selectedWeek],
  );

  const availableStoryIdSet = useMemo(
    () => new Set(allStories.map((story) => story.id)),
    [],
  );

  const readStoryIds = useMemo(
    () => new Set(readStoryList.filter((id) => availableStoryIdSet.has(id))),
    [readStoryList, availableStoryIdSet],
  );

  const currentStoryIndex = useMemo(() => {
    if (!selectedStory) return -1;
    return allStories.findIndex((item) => item.id === selectedStory.id);
  }, [selectedStory]);

  const prevStory =
    currentStoryIndex > 0 ? allStories[currentStoryIndex - 1] : null;
  const nextStory =
    currentStoryIndex >= 0 && currentStoryIndex < allStories.length - 1
      ? allStories[currentStoryIndex + 1]
      : null;

  const activeLibraryWeek =
    libraryWeekOverride !== null ? libraryWeekOverride : selectedWeek;

  const isSpeaking =
    speakingStoryId !== null && speakingStoryId === selectedStory?.id;

  const isViewingTodayStory =
    selectedWeek === currentPregnancy.week &&
    selectedDay === currentPregnancy.day;

  const clearSpeechTimer = useCallback(() => {
    if (speechTimerRef.current !== null) {
      clearTimeout(speechTimerRef.current);
      speechTimerRef.current = null;
    }
  }, []);

  const stopSpeech = useCallback(() => {
    clearSpeechTimer();
    speechSessionRef.current += 1;
    setSpeakingStoryId(null);
    if (detectSpeechSupport()) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // Ignore speech cancellation errors
      }
    }
  }, [clearSpeechTimer]);

  const stopNarration = useCallback(() => {
    stopSpeech();
    if (mountedRef.current) {
      setAudioStopToken((prev) => prev + 1);
    }
  }, [stopSpeech]);

  const handleChangePlaybackSpeed = useCallback((rate) => {
    if (!AUDIO_SPEED_OPTIONS.includes(rate)) return;
    setPlaybackSpeed(rate);
    savePlaybackSpeed(rate);
  }, []);

  const selectedAudioEntry = useMemo(
    () => (selectedStory ? audioManifestMap.get(selectedStory.id) ?? null : null),
    [selectedStory, audioManifestMap],
  );

  const selectedAudioUrl = useMemo(
    () =>
      selectedAudioEntry && audioBaseUrl
        ? buildStoryAudioUrl(audioBaseUrl, selectedAudioEntry)
        : '',
    [audioBaseUrl, selectedAudioEntry],
  );

  const aiAudioStoryIds = useMemo(
    () => new Set(audioManifestMap.keys()),
    [audioManifestMap],
  );

  useEffect(() => {
    if (!audioBaseUrl) {
      setAudioManifestMap(new Map());
      setManifestStatus('error');
      return undefined;
    }

    const controller = new AbortController();
    setManifestStatus('loading');

    loadAudioManifest(audioBaseUrl, { signal: controller.signal }).then(
      (result) => {
        if (controller.signal.aborted || !mountedRef.current) return;
        if (result.ok) {
          setAudioManifestMap(result.entries);
          setManifestStatus('ready');
        } else {
          setAudioManifestMap(new Map());
          setManifestStatus('error');
        }
      },
    );

    return () => {
      controller.abort();
    };
  }, [audioBaseUrl]);

  const stopNarrationRef = useRef(stopNarration);
  stopNarrationRef.current = stopNarration;
  const setSearchParamsRef = useRef(setSearchParams);
  setSearchParamsRef.current = setSearchParams;

  useEffect(() => {
    return () => {
      stopNarration();
    };
  }, [selectedStory?.id, stopNarration]);

  const scrollToElement = useCallback(
    (ref) => {
      if (!ref.current) return;
      ref.current.scrollIntoView({
        behavior: prefersReducedMotion ? 'auto' : 'smooth',
        block: 'start',
      });
    },
    [prefersReducedMotion],
  );

  const handleSelectStory = useCallback(
    (week, day, shouldScroll = true) => {
      const targetWeek = clamp(week, weekBounds.minWeek, weekBounds.maxWeek);
      const targetDay = clamp(day, 1, 7);
      stopNarration();
      setLibraryWeekOverride(null);
      setSearchParams({
        tuan: String(targetWeek),
        ngay: String(targetDay),
      });
      if (shouldScroll) {
        scrollToElement(articleRef);
      }
    },
    [
      weekBounds.minWeek,
      weekBounds.maxWeek,
      stopNarration,
      setSearchParams,
      scrollToElement,
    ],
  );

  const applyServerDueDate = useCallback(
    (serverValue) => {
      if (!serverValue || !parseIsoDate(serverValue)) return;
      stopNarration();
      setLibraryWeekOverride(null);
      setDueDate(serverValue);
      saveDueDate(serverValue);
      const computed = computePregnancyFromDueDate(
        serverValue,
        weekBounds.minWeek,
        weekBounds.maxWeek,
      );
      setSearchParams({
        tuan: String(computed.week),
        ngay: String(computed.day),
      });
    },
    [stopNarration, weekBounds.minWeek, weekBounds.maxWeek, setSearchParams],
  );

  const applyServerDueDateRef = useRef(applyServerDueDate);
  applyServerDueDateRef.current = applyServerDueDate;

  const applySessionEndAction = useCallback(
    (action) => {
      if (action === 'clear') {
        saveQueueRef.current?.cancel();
        stopNarrationRef.current();
        setLibraryWeekOverride(null);
        setDueDate('');
        dueDateRef.current = '';
        saveDueDate('');
        saveDueOwner('');
        setUnconfirmedEdit(false);
        setSearchParamsRef.current({});
        setSyncPrompt(null);
        setSyncBusy(false);
        setSyncNote('');
        setSyncStatus('idle');
        return;
      }
      if (action === 'keep_notice') {
        saveQueueRef.current?.cancel();
        setSyncPrompt(null);
        setSyncBusy(false);
        setSyncStatus('local');
        setSyncNote(SESSION_EXPIRED_NOTE);
        return;
      }
      setSyncStatus('idle');
    },
    [setUnconfirmedEdit],
  );
  const applySessionEndActionRef = useRef(applySessionEndAction);
  applySessionEndActionRef.current = applySessionEndAction;

  useEffect(() => {
    mountedRef.current = true;
    const syncAuth = () => {
      if (!mountedRef.current) return;
      const next = getHeaderAuth();
      setAuth((prev) =>
        prev.state === next.state &&
        prev.userId === next.userId &&
        prev.reason === next.reason
          ? prev
          : next,
      );
    };
    syncAuth();
    const unsubscribeAuth = onHeaderAuthChange(syncAuth);
    const unsubscribeLogout = onHeaderLogout(() => {
      if (!mountedRef.current) return;
      syncSeqRef.current += 1;
      const action = decideSessionEnd({
        trigger: 'logout',
        hasUnconfirmedEdit: unconfirmedEditRef.current,
      });
      applySessionEndActionRef.current(action);
    });
    return () => {
      mountedRef.current = false;
      unsubscribeAuth();
      unsubscribeLogout();
    };
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') {
      return undefined;
    }

    const triggerRetry = () => {
      if (!needsRetryRef.current) return;
      const currentAuth = authRef.current;
      if (currentAuth.state !== 'signed-in' || !currentAuth.userId) return;
      const now = Date.now();
      if (now - lastRetryAtRef.current < 10000) return;
      lastRetryAtRef.current = now;
      setRetryTick((t) => t + 1);
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        triggerRetry();
      }
    };

    window.addEventListener('online', triggerRetry);
    window.addEventListener('focus', triggerRetry);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('online', triggerRetry);
      window.removeEventListener('focus', triggerRetry);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, []);

  useEffect(() => {
    if (
      syncStatus !== 'synced' ||
      auth.state !== 'signed-in' ||
      !auth.userId
    ) {
      return undefined;
    }

    const expectedUserId = auth.userId;
    const queue = createSaveQueue({
      put: (nextValue) => dueDateApi.put(nextValue),
      getCurrentUserId: () => {
        const current = getHeaderAuth();
        return current.state === 'signed-in' ? current.userId : null;
      },
      expectedUserId,
      onDone: (result, sentValue) => {
        if (!mountedRef.current) return;
        if (result.kind === 'ok') {
          lastSyncedRef.current = result.dueDate || '';
          needsRetryRef.current = false;
          if (result.dueDate) {
            saveDueOwner(expectedUserId);
          } else {
            saveDueOwner('');
          }
          const currentLocalNorm = dueDateRef.current || null;
          if (sentValue === currentLocalNorm) {
            setUnconfirmedEdit(false);
          }
          return;
        }
        setSyncStatus('local');
        setSyncNote(SYNC_FAILED_NOTE);
        needsRetryRef.current = true;
      },
    });

    saveQueueRef.current = queue;
    return () => {
      queue.cancel();
      if (saveQueueRef.current === queue) {
        saveQueueRef.current = null;
      }
    };
  }, [syncStatus, auth.state, auth.userId, dueDateApi]);

  useEffect(() => {
    syncSeqRef.current += 1;
    const reqSeq = syncSeqRef.current;

    const authKey = `${auth.state}:${auth.userId || ''}`;
    if (prevAuthKeyRef.current !== authKey) {
      prevAuthKeyRef.current = authKey;
      lastSyncedRef.current = undefined;
      needsRetryRef.current = false;
      lastRetryAtRef.current = 0;
    }

    setSyncPrompt(null);
    setSyncBusy(false);
    setSyncNote('');

    const prevNonLoading = prevNonLoadingAuthStateRef.current;
    if (auth.state !== 'loading') {
      prevNonLoadingAuthStateRef.current = auth.state;
    }

    if (auth.state === 'signed-out') {
      const hasOwner = Boolean(loadDueOwner());
      if (prevNonLoading === 'signed-in' || hasOwner) {
        if (auth.reason === 'expired') {
          const action = decideSessionEnd({
            trigger: 'expired',
            hasUnconfirmedEdit: unconfirmedEditRef.current,
          });
          applySessionEndActionRef.current(action);
          return;
        }

        if (auth.reason === 'signed-out') {
          setSyncStatus('idle');
          (async () => {
            const confirm = await confirmSessionGone();
            if (!mountedRef.current || reqSeq !== syncSeqRef.current) return;
            const action = decideSessionEnd({
              trigger: 'signed-out',
              confirm,
              hasUnconfirmedEdit: unconfirmedEditRef.current,
            });
            applySessionEndActionRef.current(action);
          })();
          return;
        }
      }
      setSyncStatus('idle');
      return;
    }

    if (auth.state !== 'signed-in' || !auth.userId) {
      setSyncStatus('idle');
      return;
    }

    const userId = auth.userId;
    setSyncStatus('idle');

    const clearForeignLocal = (storedLocal) => {
      const owner = loadDueOwner();
      const resolved = resolveLocalForUser({
        local: storedLocal,
        owner,
        userId,
      });
      if (owner && owner !== userId) {
        setUnconfirmedEdit(false);
      }
      if (storedLocal && !resolved) {
        stopNarrationRef.current();
        setLibraryWeekOverride(null);
        setDueDate('');
        dueDateRef.current = '';
        saveDueDate('');
        saveDueOwner('');
        setSearchParamsRef.current({});
      }
      return resolved;
    };

    clearForeignLocal(dueDateRef.current);

    (async () => {
      const result = await dueDateApi.get();
      if (!mountedRef.current || reqSeq !== syncSeqRef.current) return;

      if (result.kind !== 'ok') {
        setSyncStatus('local');
        if (result.kind !== 'disabled') {
          needsRetryRef.current = true;
        } else {
          needsRetryRef.current = false;
        }
        return;
      }

      const wasRetry = needsRetryRef.current;
      needsRetryRef.current = false;
      const prevLastSynced = lastSyncedRef.current;
      lastSyncedRef.current = result.dueDate || '';

      const currentLocal = clearForeignLocal(dueDateRef.current);
      const decision = wasRetry
        ? decideAfterFailure({
            local: currentLocal,
            server: result.dueDate,
            lastSynced: prevLastSynced,
          })
        : decideDueDateSync({
            local: currentLocal,
            server: result.dueDate,
          });

      if (decision === 'in_sync' || decision === 'none') {
        if (currentLocal) {
          saveDueOwner(userId);
        }
        setUnconfirmedEdit(false);
        setSyncStatus('synced');
        return;
      }

      if (decision === 'apply_server') {
        applyServerDueDateRef.current(result.dueDate);
        saveDueOwner(userId);
        setUnconfirmedEdit(false);
        setSyncStatus('synced');
        return;
      }

      if (decision === 'upload_local') {
        const liveAuth = getHeaderAuth();
        if (liveAuth.state !== 'signed-in' || liveAuth.userId !== userId) {
          setSyncStatus('local');
          needsRetryRef.current = true;
          return;
        }
        const putResult = await dueDateApi.put(currentLocal || null);
        if (!mountedRef.current || reqSeq !== syncSeqRef.current) return;
        if (putResult.kind === 'ok') {
          lastSyncedRef.current = putResult.dueDate || '';
          if (currentLocal) {
            saveDueOwner(userId);
          } else {
            saveDueOwner('');
          }
          setUnconfirmedEdit(false);
          setSyncStatus('synced');
        } else {
          setSyncStatus('local');
          setSyncNote(SYNC_FAILED_NOTE);
          needsRetryRef.current = true;
        }
        return;
      }

      const sessionStorageObj =
        typeof window !== 'undefined' ? window.sessionStorage : null;
      if (isSyncLaterFor(sessionStorageObj, userId)) {
        setSyncStatus('local');
        return;
      }

      setSyncStatus('local');
      setSyncPrompt({
        kind: decision,
        serverDate: result.dueDate || '',
      });
    })();
  }, [auth.state, auth.userId, auth.reason, dueDateApi, retryTick, setUnconfirmedEdit]);

  const handleUseServerDate = () => {
    if (!syncPrompt?.serverDate) return;
    applyServerDueDate(syncPrompt.serverDate);
    if (authRef.current?.userId) {
      saveDueOwner(authRef.current.userId);
    }
    setUnconfirmedEdit(false);
    setSyncPrompt(null);
    setSyncNote('');
    setSyncStatus('synced');
  };

  const handleUseLocalDate = async () => {
    if (!syncPrompt || syncBusy) return;
    const targetDate = dueDateRef.current;

    if (!targetDate) {
      setSyncPrompt(null);
      setSyncStatus('local');
      return;
    }

    if (targetDate === syncPrompt.serverDate) {
      setSyncPrompt(null);
      lastSyncedRef.current = targetDate;
      needsRetryRef.current = false;
      if (authRef.current?.userId) {
        saveDueOwner(authRef.current.userId);
      }
      setUnconfirmedEdit(false);
      setSyncStatus('synced');
      return;
    }

    const expectedUserId = authRef.current?.userId;
    const liveAuth = getHeaderAuth();
    if (
      !expectedUserId ||
      liveAuth.state !== 'signed-in' ||
      liveAuth.userId !== expectedUserId
    ) {
      setSyncPrompt(null);
      setSyncStatus('local');
      return;
    }

    const reqSeq = ++syncSeqRef.current;
    setSyncBusy(true);
    setSyncNote('');
    const result = await dueDateApi.put(targetDate);
    if (!mountedRef.current || reqSeq !== syncSeqRef.current) return;
    setSyncBusy(false);
    setSyncPrompt(null);
    if (result.kind === 'ok') {
      lastSyncedRef.current = result.dueDate || '';
      needsRetryRef.current = false;
      saveDueOwner(expectedUserId);
      setUnconfirmedEdit(false);
      setSyncStatus('synced');
    } else {
      setSyncStatus('local');
      setSyncNote(SYNC_FAILED_NOTE);
      needsRetryRef.current = true;
    }
  };

  const handleLaterSync = () => {
    if (authRef.current?.userId) {
      const sessionStorageObj =
        typeof window !== 'undefined' ? window.sessionStorage : null;
      setSyncLaterUser(sessionStorageObj, authRef.current.userId);
    }
    setSyncPrompt(null);
    setSyncStatus('local');
  };

  const syncPutIfSynced = (nextValue) => {
    if (
      syncStatus !== 'synced' ||
      auth.state !== 'signed-in' ||
      !auth.userId ||
      !saveQueueRef.current
    ) {
      return;
    }
    setSyncNote('');
    saveQueueRef.current.schedule(nextValue === null ? '' : nextValue);
  };

  const handleDueDateChange = (event) => {
    const nextValue = event.target.value;
    stopNarration();
    setLibraryWeekOverride(null);

    if (!nextValue) {
      setDueDate('');
      saveDueDate('');
      saveDueOwner('');
      if (auth.state === 'signed-in' && auth.userId) {
        setUnconfirmedEdit(true);
      }
      setSearchParams({});
      syncPutIfSynced(null);
      return;
    }

    if (!parseIsoDate(nextValue)) {
      return;
    }

    setDueDate(nextValue);
    saveDueDate(nextValue);
    if (auth.state === 'signed-in' && auth.userId) {
      saveDueOwner(auth.userId);
      setUnconfirmedEdit(true);
    }
    syncPutIfSynced(nextValue);
    const computed = computePregnancyFromDueDate(
      nextValue,
      weekBounds.minWeek,
      weekBounds.maxWeek,
    );
    setSearchParams({
      tuan: String(computed.week),
      ngay: String(computed.day),
    });
  };

  const handleClearDueDate = () => {
    stopNarration();
    setLibraryWeekOverride(null);
    setDueDate('');
    saveDueDate('');
    saveDueOwner('');
    if (auth.state === 'signed-in' && auth.userId) {
      setUnconfirmedEdit(true);
    }
    setSearchParams({});
    syncPutIfSynced(null);
  };

  const handleToggleRead = (storyId) => {
    if (typeof storyId !== 'string' || !STORY_ID_PATTERN.test(storyId)) return;
    setReadStoryList((prev) => {
      const exists = prev.includes(storyId);
      const next = exists
        ? prev.filter((id) => id !== storyId)
        : [...prev, storyId];
      saveReadStories(next);
      return next;
    });
  };

  const handleToggleDarkMode = () => {
    setReadingPrefs((prev) => {
      const next = { ...prev, darkMode: !prev.darkMode };
      saveReadingPrefs(next);
      return next;
    });
  };

  const handleToggleLargeText = () => {
    setReadingPrefs((prev) => {
      const next = { ...prev, largeText: !prev.largeText };
      saveReadingPrefs(next);
      return next;
    });
  };

  const handleToggleSpeech = () => {
    if (!speechSupported || !selectedStory) return;

    if (isSpeaking) {
      stopNarration();
      return;
    }

    if (speakingStoryId !== null) {
      stopNarration();
    }

    const segments = [
      selectedStory.title,
      ...(Array.isArray(selectedStory.blocks)
        ? selectedStory.blocks
            .map((block) =>
              block && typeof block.text === 'string' ? block.text.trim() : '',
            )
            .filter(Boolean)
        : []),
    ];

    if (segments.length === 0) return;

    clearSpeechTimer();

    try {
      const synth = window.speechSynthesis;
      synth.cancel();
      const sessionId = speechSessionRef.current + 1;
      speechSessionRef.current = sessionId;
      setSpeakingStoryId(selectedStory.id);

      const voices =
        typeof synth.getVoices === 'function' ? synth.getVoices() : [];
      const viVoice = voices.find(
        (voice) =>
          typeof voice.lang === 'string' &&
          voice.lang.toLowerCase().startsWith('vi'),
      );

      const speakAt = (index) => {
        if (speechSessionRef.current !== sessionId) {
          return;
        }
        if (index >= segments.length) {
          clearSpeechTimer();
          setSpeakingStoryId(null);
          return;
        }

        clearSpeechTimer();

        try {
          const segmentText = segments[index];
          const timeoutMs = estimateSpeechTimeoutMs(segmentText);

          speechTimerRef.current = setTimeout(() => {
            if (speechSessionRef.current !== sessionId) return;
            speechSessionRef.current += 1;
            speechTimerRef.current = null;
            setSpeakingStoryId(null);
            if (detectSpeechSupport()) {
              try {
                window.speechSynthesis.cancel();
              } catch {
                // Ignore speech cancellation errors
              }
            }
          }, timeoutMs);

          const utterance = new window.SpeechSynthesisUtterance(segmentText);
          utterance.lang = viVoice?.lang || 'vi-VN';
          if (viVoice) {
            utterance.voice = viVoice;
          }
          utterance.rate = 0.95;
          utterance.pitch = 1;
          utterance.onend = () => {
            if (speechSessionRef.current !== sessionId) return;
            clearSpeechTimer();
            speakAt(index + 1);
          };
          utterance.onerror = () => {
            if (speechSessionRef.current !== sessionId) return;
            speechSessionRef.current += 1;
            clearSpeechTimer();
            setSpeakingStoryId(null);
            if (detectSpeechSupport()) {
              try {
                window.speechSynthesis.cancel();
              } catch {
                // Ignore speech cancellation errors
              }
            }
          };
          synth.speak(utterance);
        } catch {
          if (speechSessionRef.current === sessionId) {
            speechSessionRef.current += 1;
            clearSpeechTimer();
            setSpeakingStoryId(null);
            if (detectSpeechSupport()) {
              try {
                window.speechSynthesis.cancel();
              } catch {
                // Ignore speech cancellation errors
              }
            }
          }
        }
      };

      speakAt(0);
    } catch {
      clearSpeechTimer();
      speechSessionRef.current += 1;
      setSpeakingStoryId(null);
      if (detectSpeechSupport()) {
        try {
          window.speechSynthesis.cancel();
        } catch {
          // Ignore speech cancellation errors
        }
      }
    }
  };

  const pageClasses = [
    'tg-page',
    readingPrefs.darkMode ? 'tg-reading-dark' : '',
    readingPrefs.largeText ? 'tg-reading-large' : '',
  ]
    .filter(Boolean)
    .join(' ');

  const weekRangeLabel =
    weekBounds.minWeek === weekBounds.maxWeek
      ? `Tuần ${weekBounds.minWeek}`
      : `Tuần ${weekBounds.minWeek}–${weekBounds.maxWeek}`;

  return (
    <div className={pageClasses}>
      <div className="tg-shell">
        <nav className="tg-top-nav" aria-label="Điều hướng trang">
          <Link to="/" className="tg-back-link">
            <ArrowLeft size={18} aria-hidden="true" />
            <span>Quay lại Hành trình</span>
          </Link>

          <a
            href="#tg-library"
            className="tg-jump-link"
            onClick={(event) => {
              event.preventDefault();
              scrollToElement(libraryRef);
            }}
          >
            <BookOpen size={18} aria-hidden="true" />
            <span>Thư viện ({allStories.length})</span>
          </a>
        </nav>

        <header className="tg-hero">
          <p className="tg-section-eyebrow">
            Truyện thai giáo mỗi tối · Dịu nhẹ &amp; gắn kết
          </p>
          <h1 className="tg-page-title">Thai Giáo Cùng Con Yêu</h1>
          <p className="tg-page-subtitle">
            Mỗi tối 10–12 phút đọc chậm rãi cùng con theo từng tuần phát triển của
            thai kỳ. Lưu lại tiến độ đọc, tùy chỉnh ánh sáng ban đêm và bật chế độ
            nghe đọc khi mẹ muốn nghỉ mắt.
          </p>

          <section
            className="tg-due-panel"
            aria-labelledby="tg-due-heading"
          >
            <div className="tg-due-status-col">
              <p id="tg-due-heading" className="tg-due-kicker">
                <CalendarDays size={16} aria-hidden="true" />
                <span>Mốc thai kỳ hiện tại</span>
              </p>

              <div className="tg-current-week-row">
                <span className="tg-current-week-badge">
                  Tuần {currentPregnancy.week} · Ngày {currentPregnancy.day}
                </span>
                <span className="tg-current-day-name">
                  {DAY_LABELS[currentPregnancy.day]}
                </span>
              </div>

              {!currentPregnancy.hasDueDate ? (
                <p className="tg-due-hint">
                  Chưa cài ngày dự sinh — hệ thống đang hiển thị mặc định{' '}
                  <strong>
                    Tuần {currentPregnancy.week} · Ngày {currentPregnancy.day}
                  </strong>
                  . Bố mẹ có thể nhập ngày dự sinh bên cạnh để tự động tính đúng
                  tuần thai hiện tại.
                </p>
              ) : currentPregnancy.isClamped ? (
                <p className="tg-due-hint">
                  {currentPregnancy.rawWeek < 1 ? (
                    <>
                      Ngày dự sinh hiện nằm ngoài chu kỳ 40 tuần — thư viện hiện có{' '}
                      <strong>{weekRangeLabel}</strong>, đang gợi ý{' '}
                      <strong>
                        Tuần {currentPregnancy.week} · Ngày {currentPregnancy.day}
                      </strong>
                      .
                    </>
                  ) : (
                    <>
                      Thai kỳ ước tính theo ngày dự sinh là{' '}
                      <strong>Tuần {currentPregnancy.rawWeek}</strong> (thư viện hiện
                      có {weekRangeLabel}, đang hiển thị Tuần{' '}
                      {currentPregnancy.week}).
                    </>
                  )}
                </p>
              ) : (
                <p className="tg-due-hint">
                  Tính tự động theo ngày dự sinh đã lưu (thứ Hai đến Chủ Nhật tương
                  ứng Ngày 1–7).
                </p>
              )}

              {!isViewingTodayStory ? (
                <button
                  type="button"
                  className="tg-today-btn"
                  onClick={() =>
                    handleSelectStory(
                      currentPregnancy.week,
                      currentPregnancy.day,
                    )
                  }
                >
                  <span>
                    Về truyện hôm nay (Tuần {currentPregnancy.week} · Ngày{' '}
                    {currentPregnancy.day})
                  </span>
                  <ArrowRight size={16} aria-hidden="true" />
                </button>
              ) : null}
            </div>

            <div className="tg-due-input-col">
              <label htmlFor="tg-due-date" className="tg-due-label">
                Ngày dự sinh (EDD)
              </label>
              <div className="dds-input-wrap">
              <div className="tg-due-input-row">
                <input
                  id="tg-due-date"
                  type="date"
                  className="tg-due-input"
                  value={dueDate}
                  onChange={handleDueDateChange}
                />
                {dueDate ? (
                  <button
                    type="button"
                    className="tg-clear-date-btn"
                    onClick={handleClearDueDate}
                  >
                    Xóa
                  </button>
                ) : null}
              </div>
              {syncStatus === 'synced' ? (
                <p className="dds-status">Đã lưu theo tài khoản YunDev</p>
              ) : null}
              {syncNote ? (
                <p className="dds-note" role="status">
                  {syncNote}
                </p>
              ) : null}
              {syncPrompt ? (
                <DueDateSyncPrompt
                  kind={syncPrompt.kind}
                  localDate={dueDate}
                  serverDate={syncPrompt.serverDate}
                  busy={syncBusy}
                  onUseServer={handleUseServerDate}
                  onUseLocal={handleUseLocalDate}
                  onLater={handleLaterSync}
                />
              ) : null}
              </div>
            </div>
          </section>
        </header>

        {selectedWeekData ? (
          <section
            className="tg-week-context"
            aria-labelledby="tg-week-theme-heading"
          >
            <div className="tg-week-context-top">
              <span className="tg-week-context-pill">
                Tuần thai {selectedWeekData.week}
              </span>
              <h2 id="tg-week-theme-heading" className="tg-week-theme-title">
                Chủ đề: {selectedWeekData.theme}
              </h2>
            </div>
            <p className="tg-week-note-text">
              {selectedWeekData.developmentalNote}
            </p>
          </section>
        ) : null}

        <main id="journey-main" className="tg-main">
          <ThaiGiaoStoryView
            story={selectedStory}
            dayLabel={DAY_LABELS[selectedDay] || ''}
            isRead={selectedStory ? readStoryIds.has(selectedStory.id) : false}
            onToggleRead={handleToggleRead}
            isDarkMode={readingPrefs.darkMode}
            onToggleDarkMode={handleToggleDarkMode}
            isLargeText={readingPrefs.largeText}
            onToggleLargeText={handleToggleLargeText}
            audioEntry={selectedAudioEntry}
            audioUrl={selectedAudioUrl}
            manifestStatus={manifestStatus}
            playbackSpeed={playbackSpeed}
            onChangePlaybackSpeed={handleChangePlaybackSpeed}
            speechSupported={speechSupported}
            isSpeaking={isSpeaking}
            onToggleSpeech={handleToggleSpeech}
            onStopSpeech={stopSpeech}
            audioStopToken={audioStopToken}
            prevStory={prevStory}
            nextStory={nextStory}
            onSelectStory={handleSelectStory}
            onScrollToLibrary={() => scrollToElement(libraryRef)}
            requestedWeek={selectedWeek}
            requestedDay={selectedDay}
            articleRef={articleRef}
          />

          <ThaiGiaoLibrary
            weeks={thaiGiaoWeeks}
            activeLibraryWeek={activeLibraryWeek}
            onSelectLibraryWeek={(weekNum) => setLibraryWeekOverride(weekNum)}
            selectedStoryId={selectedStory?.id ?? null}
            readStoryIds={readStoryIds}
            aiAudioStoryIds={aiAudioStoryIds}
            onSelectStory={handleSelectStory}
            onToggleRead={handleToggleRead}
            dayLabels={DAY_LABELS}
            totalStoryCount={allStories.length}
            libraryRef={libraryRef}
          />
        </main>

        <footer
          className="tg-disclaimer-footer"
          aria-label="Lưu ý y khoa và phạm vi tham khảo"
        >
          <h2 className="tg-disclaimer-title">
            Lưu ý y khoa &amp; Phạm vi tham khảo
          </h2>
          <p className="tg-disclaimer-text">{MEDICAL_DISCLAIMER}</p>
        </footer>
      </div>
    </div>
  );
}

export default ThaiGiaoPage;
