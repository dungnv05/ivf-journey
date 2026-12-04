import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  Square,
  Volume2,
} from 'lucide-react';
import {
  AUDIO_SPEED_OPTIONS,
  formatAudioTime,
} from '../lib/thaiGiaoAudio';

const AI_AUDIO_ERROR_NOTICE =
  'Không tải được giọng đọc AI, đã chuyển sang giọng trình duyệt.';
const MANIFEST_ERROR_NOTICE =
  'Không tải được giọng đọc AI, đã chuyển sang giọng trình duyệt.';
const SEEK_STEP_SECONDS = 15;

function clampTime(value, max) {
  if (!Number.isFinite(value) || value < 0) return 0;
  if (Number.isFinite(max) && max > 0 && value > max) return max;
  return value;
}

function ThaiGiaoAudioPlayer({
  storyId,
  storyTitle,
  audioEntry,
  audioUrl,
  manifestStatus,
  playbackSpeed,
  onChangePlaybackSpeed,
  speechSupported,
  isSpeaking,
  onToggleSpeech,
  onStopSpeech,
  audioStopToken,
}) {
  const audioRef = useRef(null);
  const pendingAutoFallbackRef = useRef(false);
  const failedAudioKeyRef = useRef(null);
  const isSpeakingRef = useRef(isSpeaking);
  isSpeakingRef.current = isSpeaking;
  const speechSupportedRef = useRef(speechSupported);
  speechSupportedRef.current = speechSupported;
  const onToggleSpeechRef = useRef(onToggleSpeech);
  onToggleSpeechRef.current = onToggleSpeech;
  const onStopSpeechRef = useRef(onStopSpeech);
  onStopSpeechRef.current = onStopSpeech;

  const currentAudioKey = storyId && audioUrl ? `${storyId}:${audioUrl}` : null;
  const currentAudioKeyRef = useRef(currentAudioKey);
  currentAudioKeyRef.current = currentAudioKey;

  const [failedAudioKey, setFailedAudioKey] = useState(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isBuffering, setIsBuffering] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(() => audioEntry?.duration_s ?? 0);

  const audioFailed = Boolean(
    currentAudioKey && failedAudioKey === currentAudioKey,
  );
  const canUseAiAudio = Boolean(audioEntry && audioUrl && !audioFailed);

  const resetAudioElement = useCallback(() => {
    pendingAutoFallbackRef.current = false;
    const el = audioRef.current;
    if (el) {
      try {
        el.pause();
      } catch {
        // Ignore pause errors on detached/reset element
      }
      try {
        el.currentTime = 0;
      } catch {
        // Ignore seek errors before metadata load
      }
    }
    setIsPlaying(false);
    setIsBuffering(false);
    setCurrentTime(0);
  }, []);

  useEffect(() => {
    failedAudioKeyRef.current = null;
    setFailedAudioKey(null);
    setDuration(audioEntry?.duration_s ?? 0);
    resetAudioElement();
  }, [storyId, audioUrl, audioEntry?.duration_s, resetAudioElement]);

  useEffect(() => {
    if (!canUseAiAudio) return undefined;
    if (typeof onStopSpeechRef.current === 'function') {
      onStopSpeechRef.current();
    }
    const el = audioRef.current;
    return () => {
      pendingAutoFallbackRef.current = false;
      if (el) {
        try {
          el.pause();
        } catch {
          // Ignore pause errors on unmount or audio switch
        }
      }
    };
  }, [canUseAiAudio, storyId, audioUrl]);

  useEffect(() => {
    if (!audioStopToken) return;
    resetAudioElement();
  }, [audioStopToken, resetAudioElement]);

  useEffect(() => {
    const el = audioRef.current;
    if (el && Number.isFinite(playbackSpeed) && playbackSpeed > 0) {
      el.playbackRate = playbackSpeed;
    }
  }, [playbackSpeed, audioUrl, canUseAiAudio]);

  const triggerAiFailureFallback = useCallback(() => {
    const shouldStartSpeech = pendingAutoFallbackRef.current;
    pendingAutoFallbackRef.current = false;

    const el = audioRef.current;
    if (el) {
      try {
        el.pause();
      } catch {
        // Ignore pause errors
      }
    }

    setIsPlaying(false);
    setIsBuffering(false);
    const activeKey = currentAudioKeyRef.current;
    if (activeKey && failedAudioKeyRef.current !== activeKey) {
      failedAudioKeyRef.current = activeKey;
      setFailedAudioKey(activeKey);
    }

    if (
      shouldStartSpeech &&
      speechSupportedRef.current &&
      !isSpeakingRef.current &&
      typeof onToggleSpeechRef.current === 'function'
    ) {
      onToggleSpeechRef.current();
    }
  }, []);

  const handlePlayPause = () => {
    const el = audioRef.current;
    if (!el || !canUseAiAudio) return;

    if (!el.paused && !el.ended) {
      pendingAutoFallbackRef.current = false;
      el.pause();
      setIsPlaying(false);
      setIsBuffering(false);
      return;
    }

    if (typeof onStopSpeechRef.current === 'function') {
      onStopSpeechRef.current();
    }

    el.playbackRate = playbackSpeed;
    pendingAutoFallbackRef.current = true;
    setIsBuffering(true);

    try {
      const playPromise = el.play();
      if (playPromise && typeof playPromise.then === 'function') {
        playPromise.then(
          () => {
            pendingAutoFallbackRef.current = false;
            setIsPlaying(true);
            setIsBuffering(false);
          },
          (err) => {
            const name = err?.name || '';
            if (name === 'AbortError' || name === 'NotAllowedError') {
              pendingAutoFallbackRef.current = false;
              setIsPlaying(false);
              setIsBuffering(false);
              return;
            }
            triggerAiFailureFallback();
          },
        );
      } else {
        pendingAutoFallbackRef.current = false;
        setIsPlaying(true);
        setIsBuffering(false);
      }
    } catch (err) {
      const name = err?.name || '';
      if (name === 'AbortError' || name === 'NotAllowedError') {
        pendingAutoFallbackRef.current = false;
        setIsPlaying(false);
        setIsBuffering(false);
        return;
      }
      triggerAiFailureFallback();
    }
  };

  const effectiveDuration =
    Number.isFinite(duration) && duration > 0
      ? duration
      : audioEntry?.duration_s ?? 0;

  const handleSeekBy = (deltaSeconds) => {
    const el = audioRef.current;
    if (!el || !canUseAiAudio) return;
    const baseTime = Number.isFinite(el.currentTime) ? el.currentTime : currentTime;
    const target = clampTime(baseTime + deltaSeconds, effectiveDuration);
    try {
      el.currentTime = target;
    } catch {
      // Ignore seek before ready
    }
    setCurrentTime(target);
  };

  const handleSeekChange = (event) => {
    const el = audioRef.current;
    if (!el || !canUseAiAudio) return;
    const raw = Number(event.target.value);
    const target = clampTime(raw, effectiveDuration);
    try {
      el.currentTime = target;
    } catch {
      // Ignore seek before ready
    }
    setCurrentTime(target);
  };

  const showNotice = audioFailed
    ? AI_AUDIO_ERROR_NOTICE
    : !audioEntry && manifestStatus === 'error'
      ? MANIFEST_ERROR_NOTICE
      : '';

  if (canUseAiAudio) {
    const formattedCurrent = formatAudioTime(currentTime);
    const formattedTotal = formatAudioTime(effectiveDuration);

    return (
      <section
        className="tg-audio-player"
        aria-label={`Trình phát âm thanh cho truyện ${storyTitle || storyId}`}
      >
        <audio
          ref={audioRef}
          src={audioUrl}
          preload="metadata"
          onLoadedMetadata={(event) => {
            const el = event.currentTarget;
            el.playbackRate = playbackSpeed;
            if (Number.isFinite(el.duration) && el.duration > 0) {
              setDuration(el.duration);
            }
          }}
          onDurationChange={(event) => {
            const nextDur = event.currentTarget.duration;
            if (Number.isFinite(nextDur) && nextDur > 0) {
              setDuration(nextDur);
            }
          }}
          onTimeUpdate={(event) => {
            const nextTime = event.currentTarget.currentTime;
            if (Number.isFinite(nextTime) && nextTime >= 0) {
              setCurrentTime(nextTime);
            }
          }}
          onWaiting={() => {
            if (!currentAudioKey || failedAudioKeyRef.current !== currentAudioKey) {
              setIsBuffering(true);
            }
          }}
          onCanPlay={() => {
            setIsBuffering(false);
          }}
          onPlaying={() => {
            pendingAutoFallbackRef.current = false;
            setIsPlaying(true);
            setIsBuffering(false);
          }}
          onPause={() => {
            setIsPlaying(false);
            setIsBuffering(false);
          }}
          onEnded={() => {
            pendingAutoFallbackRef.current = false;
            setIsPlaying(false);
            setIsBuffering(false);
            setCurrentTime(0);
          }}
          onError={() => {
            triggerAiFailureFallback();
          }}
        />

        <div className="tg-audio-top">
          <span className="tg-audio-badge tg-audio-badge-ai">
            <Volume2 size={14} aria-hidden="true" />
            <span>Giọng đọc AI · {audioEntry.voice}</span>
          </span>

          <div
            className="tg-audio-speeds"
            role="group"
            aria-label="Tốc độ đọc"
          >
            {AUDIO_SPEED_OPTIONS.map((rate) => {
              const active = playbackSpeed === rate;
              return (
                <button
                  key={rate}
                  type="button"
                  className={`tg-audio-speed-btn ${active ? 'tg-audio-speed-btn-active' : ''}`}
                  aria-pressed={active}
                  aria-label={`Tốc độ ${rate}x`}
                  onClick={() => onChangePlaybackSpeed(rate)}
                >
                  {rate}x
                </button>
              );
            })}
          </div>
        </div>

        <div className="tg-audio-controls">
          <button
            type="button"
            className="tg-audio-play-btn"
            aria-label={isPlaying ? 'Tạm dừng đọc truyện' : 'Nghe đọc truyện'}
            aria-pressed={isPlaying}
            onClick={handlePlayPause}
          >
            {isPlaying ? (
              <>
                <Pause size={18} aria-hidden="true" />
                <span>Tạm dừng</span>
              </>
            ) : (
              <>
                <Play size={18} aria-hidden="true" />
                <span>{isBuffering ? 'Đang tải...' : 'Nghe đọc'}</span>
              </>
            )}
          </button>

          <div className="tg-audio-skip-group">
            <button
              type="button"
              className="tg-audio-skip-btn"
              aria-label="Tua lùi 15 giây"
              disabled={effectiveDuration <= 0}
              onClick={() => handleSeekBy(-SEEK_STEP_SECONDS)}
            >
              <RotateCcw size={15} aria-hidden="true" />
              <span>-15s</span>
            </button>
            <button
              type="button"
              className="tg-audio-skip-btn"
              aria-label="Tua tới 15 giây"
              disabled={effectiveDuration <= 0}
              onClick={() => handleSeekBy(SEEK_STEP_SECONDS)}
            >
              <RotateCw size={15} aria-hidden="true" />
              <span>+15s</span>
            </button>
          </div>

          <div className="tg-audio-seek-row">
            <input
              type="range"
              className="tg-audio-range"
              min={0}
              max={effectiveDuration > 0 ? effectiveDuration : 0}
              step={1}
              value={clampTime(currentTime, effectiveDuration)}
              disabled={effectiveDuration <= 0}
              aria-label="Vị trí phát truyện"
              aria-valuetext={`${formattedCurrent} trên ${formattedTotal}`}
              onChange={handleSeekChange}
            />
            <span className="tg-audio-time" aria-live="off">
              {formattedCurrent} / {formattedTotal}
            </span>
          </div>
        </div>
      </section>
    );
  }

  return (
    <section
      className="tg-audio-player tg-audio-player-fallback"
      aria-label={`Trình phát đọc truyện cho ${storyTitle || storyId}`}
    >
      <div className="tg-audio-fallback-row">
        <div className="tg-audio-fallback-meta">
          <span className="tg-audio-badge tg-audio-badge-fallback">
            <Volume2 size={14} aria-hidden="true" />
            <span>Giọng trình duyệt (tạm)</span>
          </span>
          {isSpeaking ? (
            <span className="tg-story-playing-pill" role="status" aria-live="polite">
              Đang đọc truyện...
            </span>
          ) : manifestStatus === 'loading' && !audioFailed ? (
            <span className="tg-audio-loading-hint">Đang kiểm tra giọng đọc AI...</span>
          ) : null}
        </div>

        {speechSupported ? (
          <button
            type="button"
            className={`tg-audio-play-btn ${isSpeaking ? 'tg-audio-play-btn-speaking' : ''}`}
            aria-pressed={isSpeaking}
            onClick={onToggleSpeech}
          >
            {isSpeaking ? (
              <>
                <Square size={16} aria-hidden="true" />
                <span>Dừng đọc</span>
              </>
            ) : (
              <>
                <Play size={18} aria-hidden="true" />
                <span>Nghe đọc</span>
              </>
            )}
          </button>
        ) : (
          <p className="tg-audio-unavailable">
            Trình duyệt này chưa hỗ trợ đọc truyện tự động.
          </p>
        )}
      </div>

      {showNotice ? (
        <p className="tg-audio-notice" role="status" aria-live="polite">
          <AlertCircle size={15} aria-hidden="true" />
          <span>{showNotice}</span>
        </p>
      ) : null}
    </section>
  );
}

export default ThaiGiaoAudioPlayer;
