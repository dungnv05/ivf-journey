import React, { useState, useEffect, useRef, useReducer, useMemo, useCallback } from 'react';
import { Link } from 'react-router-dom';
import { useReducedMotion } from 'framer-motion';
import {
  BookOpen,
  CalendarDays,
  Layers,
  Sparkles,
  Utensils,
  ChevronLeft,
  ChevronRight,
  Baby,
  ArrowRight
} from 'lucide-react';
import Timeline from '../components/Timeline';
import StageContent from '../components/StageContent';
import Modal from '../components/Modal';
import { ivfStages, journeyMeta } from '../data/ivfData';
import {
  confirmSessionGone,
  getHeaderAuth,
  onHeaderAuthChange,
  onHeaderLogout
} from '../lib/wwwAuth';
import { decideSessionEnd, resolveLocalForUser } from '../lib/dueDateSync';
import {
  DUE_DATE_STORAGE_KEY,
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
  saveDueUnconfirmed
} from '../utils/pregnancy';

const SCROLL_INTERACTION_KEYS = new Set([
  'ArrowDown',
  'ArrowUp',
  'PageDown',
  'PageUp',
  'Home',
  'End',
  ' '
]);

function clampStageIndex(index) {
  if (!ivfStages.length) return 0;
  return Math.min(Math.max(index, 0), ivfStages.length - 1);
}

function syncDueOwnershipMetadata(hasDate) {
  const auth = getHeaderAuth();
  if (auth.state === 'signed-in' && auth.userId) {
    saveDueOwner(hasDate ? auth.userId : '');
    saveDueUnconfirmed(true);
  } else {
    saveDueOwner('');
    saveDueUnconfirmed(false);
  }
}

function Home() {
  const prefersReducedMotion = useReducedMotion();
  const [dueDate, setDueDate] = useState(() => loadDueDate());
  const [auth, setAuth] = useState(() => getHeaderAuth());
  const [observerState, dispatchObserver] = useReducer(
    reduceScrollyObserverStage,
    dueDate,
    (initialDueDate) =>
      createScrollyObserverState(
        clampStageIndex(
          getStageIndexForPregnancy(computePregnancyFromDueDate(initialDueDate))
        )
      )
  );
  const activeStageIndex = clampStageIndex(observerState.activeStageIndex);
  const [viewMode, setViewMode] = useState('scrolly'); // 'scrolly' | 'stepped'
  const [selectedCard, setSelectedCard] = useState(null);
  const sectionRefs = useRef([]);
  const mainRef = useRef(null);
  const programmaticScrollTimerRef = useRef(null);
  const scrollEndCleanupRef = useRef(null);
  const mountedRef = useRef(true);
  const authSeqRef = useRef(0);
  const dueDateRef = useRef(dueDate);
  dueDateRef.current = dueDate;
  const prevNonLoadingAuthStateRef = useRef(
    auth.state !== 'loading' ? auth.state : null
  );

  const pregnancyInfo = useMemo(
    () => computePregnancyFromDueDate(dueDate),
    [dueDate]
  );

  const statusDisplay = useMemo(
    () => getPregnancyStatusDisplay(pregnancyInfo),
    [pregnancyInfo]
  );

  const matchedStageIndex = clampStageIndex(statusDisplay.matchedStageIndex);
  const matchedStage = ivfStages[matchedStageIndex] || ivfStages[0];

  const clearProgrammaticScrollWait = useCallback(() => {
    if (programmaticScrollTimerRef.current !== null) {
      clearTimeout(programmaticScrollTimerRef.current);
      programmaticScrollTimerRef.current = null;
    }
    if (scrollEndCleanupRef.current) {
      scrollEndCleanupRef.current();
      scrollEndCleanupRef.current = null;
    }
  }, []);

  const clearDueStateLocally = useCallback(() => {
    clearProgrammaticScrollWait();
    setDueDate('');
    dueDateRef.current = '';
    clearDueDate();
    saveDueOwner('');
    saveDueUnconfirmed(false);
    dispatchObserver({ type: 'DATE_CHANGED', index: 0 });
  }, [clearProgrammaticScrollWait]);

  const handleStageSelect = (index) => {
    if (!ivfStages.length) return;
    const boundedIndex = clampStageIndex(index);
    const scrollBehavior = prefersReducedMotion ? 'auto' : 'smooth';

    clearProgrammaticScrollWait();

    if (viewMode === 'scrolly') {
      dispatchObserver({ type: 'EXPLICIT_JUMP_START', index: boundedIndex });

      const finishJump = () => {
        clearProgrammaticScrollWait();
        dispatchObserver({ type: 'EXPLICIT_JUMP_END' });
      };

      const onScrollEnd = () => finishJump();
      window.addEventListener('scrollend', onScrollEnd, { once: true });
      scrollEndCleanupRef.current = () => {
        window.removeEventListener('scrollend', onScrollEnd);
      };

      programmaticScrollTimerRef.current = setTimeout(
        finishJump,
        prefersReducedMotion ? 120 : 900
      );

      sectionRefs.current[boundedIndex]?.scrollIntoView({
        behavior: scrollBehavior,
        block: 'start'
      });
    } else {
      dispatchObserver({ type: 'DATE_CHANGED', index: boundedIndex });
      mainRef.current?.scrollIntoView({
        behavior: scrollBehavior,
        block: 'start'
      });
    }
  };

  const handleViewModeChange = (nextMode) => {
    if (nextMode === viewMode) return;
    clearProgrammaticScrollWait();
    dispatchObserver({ type: 'VIEW_MODE_RESET' });
    setViewMode(nextMode);
  };

  const handleDueDateChange = (event) => {
    const nextValue = event.target.value;
    clearProgrammaticScrollWait();

    if (!nextValue) {
      setDueDate('');
      clearDueDate();
      syncDueOwnershipMetadata(false);
      dispatchObserver({ type: 'DATE_CHANGED', index: 0 });
      return;
    }

    if (!parseIsoDate(nextValue)) {
      return;
    }

    setDueDate(nextValue);
    saveDueDate(nextValue);
    syncDueOwnershipMetadata(true);
    const nextPregnancy = computePregnancyFromDueDate(nextValue);
    const nextIndex = clampStageIndex(getStageIndexForPregnancy(nextPregnancy));
    dispatchObserver({ type: 'DATE_CHANGED', index: nextIndex });
  };

  const handleClearDueDate = () => {
    clearProgrammaticScrollWait();
    setDueDate('');
    clearDueDate();
    syncDueOwnershipMetadata(false);
    dispatchObserver({ type: 'DATE_CHANGED', index: 0 });
  };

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
          : next
      );
    };
    syncAuth();
    const unsubscribeAuth = onHeaderAuthChange(syncAuth);
    const unsubscribeLogout = onHeaderLogout(() => {
      if (!mountedRef.current) return;
      authSeqRef.current += 1;
      const action = decideSessionEnd({
        trigger: 'logout',
        hasUnconfirmedEdit: loadDueUnconfirmed()
      });
      if (action === 'clear') {
        clearDueStateLocally();
      }
    });
    return () => {
      mountedRef.current = false;
      unsubscribeAuth();
      unsubscribeLogout();
    };
  }, [clearDueStateLocally]);

  useEffect(() => {
    authSeqRef.current += 1;
    const reqSeq = authSeqRef.current;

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
            hasUnconfirmedEdit: loadDueUnconfirmed()
          });
          if (action === 'clear') {
            clearDueStateLocally();
          }
          return;
        }

        if (auth.reason === 'signed-out') {
          (async () => {
            const confirm = await confirmSessionGone();
            if (!mountedRef.current || reqSeq !== authSeqRef.current) return;
            const action = decideSessionEnd({
              trigger: 'signed-out',
              confirm,
              hasUnconfirmedEdit: loadDueUnconfirmed()
            });
            if (action === 'clear') {
              clearDueStateLocally();
            }
          })();
          return;
        }
      }
      return;
    }

    if (auth.state === 'signed-in' && auth.userId) {
      const owner = loadDueOwner();
      const storedLocal = dueDateRef.current;
      const resolved = resolveLocalForUser({
        local: storedLocal,
        owner,
        userId: auth.userId
      });
      if (owner && owner !== auth.userId) {
        saveDueUnconfirmed(false);
      }
      if (storedLocal && !resolved) {
        clearDueStateLocally();
      } else if (owner && owner !== auth.userId) {
        saveDueOwner('');
      }
    }
  }, [auth.state, auth.userId, auth.reason, clearDueStateLocally]);

  useEffect(() => {
    const handleStorage = (event) => {
      if (event.key !== null && event.key !== DUE_DATE_STORAGE_KEY) {
        return;
      }
      clearProgrammaticScrollWait();
      const syncedDueDate = loadDueDate();
      setDueDate(syncedDueDate);
      const syncedPregnancy = computePregnancyFromDueDate(syncedDueDate);
      const nextIndex = clampStageIndex(getStageIndexForPregnancy(syncedPregnancy));
      dispatchObserver({ type: 'DATE_CHANGED', index: nextIndex });
    };

    window.addEventListener('storage', handleStorage);
    return () => {
      window.removeEventListener('storage', handleStorage);
    };
  }, [clearProgrammaticScrollWait]);

  useEffect(() => {
    return () => {
      clearProgrammaticScrollWait();
    };
  }, [clearProgrammaticScrollWait]);

  useEffect(() => {
    if (viewMode !== 'scrolly') return undefined;

    let armFrameId = null;
    let listenersAttached = false;

    const handleScroll = () => {
      dispatchObserver({ type: 'USER_SCROLLED' });
    };

    const handleUserInteractionScroll = () => {
      clearProgrammaticScrollWait();
      dispatchObserver({ type: 'USER_INTERACTION_SCROLL' });
    };

    const handleKeyDown = (event) => {
      if (SCROLL_INTERACTION_KEYS.has(event.key)) {
        handleUserInteractionScroll();
      }
    };

    armFrameId = window.requestAnimationFrame(() => {
      listenersAttached = true;
      window.addEventListener('scroll', handleScroll, { passive: true });
      window.addEventListener('wheel', handleUserInteractionScroll, { passive: true });
      window.addEventListener('touchmove', handleUserInteractionScroll, { passive: true });
      window.addEventListener('keydown', handleKeyDown);
    });

    const observerOptions = {
      root: null,
      rootMargin: '-30% 0px -55% 0px',
      threshold: 0
    };

    const observerCallback = (entries) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting) {
          const index = sectionRefs.current.findIndex(
            (ref) => ref === entry.target
          );
          if (index !== -1) {
            dispatchObserver({ type: 'INTERSECTION_OBSERVED', index });
          }
        }
      });
    };

    const observer = new IntersectionObserver(observerCallback, observerOptions);

    sectionRefs.current.forEach((ref) => {
      if (ref) observer.observe(ref);
    });

    return () => {
      if (armFrameId !== null) {
        window.cancelAnimationFrame(armFrameId);
      }
      if (listenersAttached) {
        window.removeEventListener('scroll', handleScroll);
        window.removeEventListener('wheel', handleUserInteractionScroll);
        window.removeEventListener('touchmove', handleUserInteractionScroll);
        window.removeEventListener('keydown', handleKeyDown);
      }
      observer.disconnect();
    };
  }, [viewMode, clearProgrammaticScrollWait]);

  const activeStage = ivfStages[activeStageIndex] || ivfStages[0];

  return (
    <div className="app-container">
      {/* Editorial Story Header (01-layout.md, 02-typography.md) */}
      <header className="editorial-hero">
        <div className="editorial-eyebrow">
          <Sparkles size={16} aria-hidden="true" />
          <span>{journeyMeta.eyebrow}</span>
        </div>

        <h1 className="title">{journeyMeta.title}</h1>

        <div className="editorial-byline">
          <span className="byline-pill">{journeyMeta.readingTime}</span>
          <span className="byline-pill">{ivfStages.length} chương hành trình</span>
          <span>{journeyMeta.editionNote}</span>
        </div>

        <p className="subtitle">{journeyMeta.dek}</p>

        <div className="editorial-actions">
          <div
            className="mode-toggle-group"
            role="group"
            aria-label="Chọn chế độ xem hành trình"
          >
            <button
              type="button"
              className={`mode-toggle-btn ${viewMode === 'scrolly' ? 'active' : ''}`}
              aria-pressed={viewMode === 'scrolly'}
              onClick={() => handleViewModeChange('scrolly')}
            >
              <BookOpen size={18} aria-hidden="true" />
              <span>Mạch truyện (Cuộn dọc)</span>
            </button>
            <button
              type="button"
              className={`mode-toggle-btn ${viewMode === 'stepped' ? 'active' : ''}`}
              aria-pressed={viewMode === 'stepped'}
              onClick={() => handleViewModeChange('stepped')}
            >
              <Layers size={18} aria-hidden="true" />
              <span>Từng giai đoạn (Tập trung)</span>
            </button>
          </div>

          <Link to="/pregnancy-diet" className="cta-button">
            <Utensils size={18} aria-hidden="true" />
            <span>Cẩm nang dinh dưỡng IVF</span>
          </Link>

          <Link to="/thai-giao" className="cta-button cta-button-thai-giao">
            <BookOpen size={18} aria-hidden="true" />
            <span>Truyện thai giáo mỗi ngày</span>
          </Link>
        </div>

        <section
          className="due-date-panel"
          aria-labelledby="home-due-date-heading"
        >
          <div className="due-date-status-col">
            <p id="home-due-date-heading" className="due-date-kicker">
              <CalendarDays size={16} aria-hidden="true" />
              <span>Theo dõi mốc thai kỳ</span>
            </p>

            <div className="due-date-badge-row">
              <span className="due-date-week-badge">
                {statusDisplay.badgeText}
              </span>
              {statusDisplay.trimesterLabel && (
                <span className="byline-pill">{statusDisplay.trimesterLabel}</span>
              )}
            </div>

            <p className="due-date-hint">{statusDisplay.detailText}</p>

            {pregnancyInfo.hasDueDate && (
              <button
                type="button"
                className="due-jump-btn"
                onClick={() => handleStageSelect(matchedStageIndex)}
                aria-label={`Xem chặng phù hợp: ${matchedStage?.title || ''}`}
              >
                <span>Xem chặng phù hợp</span>
                <ArrowRight size={16} aria-hidden="true" />
              </button>
            )}
          </div>

          <div className="due-date-input-col">
            <label htmlFor="home-due-date" className="due-date-label">
              Ngày dự sinh
            </label>
            <div className="due-date-input-row">
              <input
                id="home-due-date"
                type="date"
                className="due-date-input"
                value={dueDate}
                onChange={handleDueDateChange}
              />
              {dueDate && (
                <button
                  type="button"
                  className="due-clear-btn"
                  onClick={handleClearDueDate}
                  aria-label="Xóa ngày dự sinh"
                >
                  Xóa
                </button>
              )}
            </div>
          </div>
        </section>

        <div className="interaction-cue-banner" role="note">
          <div>
            <strong>Hướng dẫn tương tác: </strong>
            <span>{journeyMeta.interactionHint}</span>
          </div>
        </div>
      </header>

      {/* Wayfinding Timeline */}
      <Timeline
        stages={ivfStages}
        activeStageIndex={activeStageIndex}
        onStageSelect={handleStageSelect}
      />

      {/* Main Stage Journey */}
      <main id="journey-main" ref={mainRef} className="stages-container">
        {ivfStages.length === 0 ? (
          <div className="empty-state-box">
            <p className="empty-state-text">
              Hiện chưa có dữ liệu giai đoạn nào được tải. Vui lòng kiểm tra lại nguồn dữ liệu hành trình hoặc xem trang dinh dưỡng.
            </p>
            <Link to="/pregnancy-diet" className="cta-button">
              Mở cẩm nang dinh dưỡng
            </Link>
          </div>
        ) : viewMode === 'scrolly' ? (
          ivfStages.map((stage, index) => (
            <React.Fragment key={stage.id}>
              <StageContent
                stage={stage}
                ref={(el) => {
                  sectionRefs.current[index] = el;
                }}
                onCardClick={(cardData) => setSelectedCard(cardData)}
              />
              {index < ivfStages.length - 1 && (
                <hr className="stage-divider" aria-hidden="true" />
              )}
            </React.Fragment>
          ))
        ) : (
          <>
            <StageContent
              key={activeStage.id}
              stage={activeStage}
              onCardClick={(cardData) => setSelectedCard(cardData)}
            />

            <div className="stepped-pagination" aria-label="Điều hướng chương ở chế độ từng giai đoạn">
              <button
                type="button"
                className="timeline-step-btn"
                disabled={activeStageIndex === 0}
                onClick={() => handleStageSelect(activeStageIndex - 1)}
              >
                <ChevronLeft size={18} aria-hidden="true" />
                <span>
                  {activeStageIndex > 0
                    ? `Trước: ${ivfStages[activeStageIndex - 1].shortLabel}`
                    : 'Đầu hành trình'}
                </span>
              </button>

              <button
                type="button"
                className="lens-next-btn"
                onClick={() => handleViewModeChange('scrolly')}
              >
                Hiển thị toàn bộ 7 chương (Cuộn dọc)
              </button>

              <button
                type="button"
                className="timeline-step-btn"
                disabled={activeStageIndex === ivfStages.length - 1}
                onClick={() => handleStageSelect(activeStageIndex + 1)}
              >
                <span>
                  {activeStageIndex < ivfStages.length - 1
                    ? `Tiếp: ${ivfStages[activeStageIndex + 1].shortLabel}`
                    : 'Cuối hành trình'}
                </span>
                <ChevronRight size={18} aria-hidden="true" />
              </button>
            </div>
          </>
        )}
      </main>

      {/* Next-chapter Handoff CTA -> baby-journey.yundev.space */}
      <section className="baby-handoff-banner" aria-label="Chuyển sang hành trình nuôi dạy bé">
        <div className="baby-handoff-copy">
          <span className="baby-handoff-eyebrow">
            <Baby size={16} aria-hidden="true" />
            <span>Chương tiếp theo sau ngày dự sinh</span>
          </span>
          <h2 className="baby-handoff-title">
            Bé sắp hoặc đã chào đời? Tiếp tục Hành Trình Lớn Khôn
          </h2>
          <p className="baby-handoff-desc">
            Đồng bộ ngày dự sinh từ hành trình IVF để theo dõi tiêm chủng Việt Nam, biểu đồ tăng trưởng WHO, mốc phát triển và ăn dặm 0–12 tháng.
          </p>
        </div>
        <a
          href="https://baby-journey.yundev.space"
          className="cta-button baby-handoff-cta"
        >
          <span>Mở Hành Trình Lớn Khôn</span>
          <ArrowRight size={18} aria-hidden="true" />
        </a>
      </section>

      {/* Editorial Credits & Plain-Text Disclaimer Block (02-typography.md) */}
      <footer className="editorial-footer" aria-label="Thông tin biên tập và miễn trừ y khoa">
        <h2 className="editorial-footer-title">
          Thông tin biên tập & Phạm vi tham khảo
        </h2>

        <p className="editorial-disclaimer">{journeyMeta.disclaimer}</p>

        {journeyMeta.credits && journeyMeta.credits.length > 0 && (
          <ul className="editorial-credits-list">
            {journeyMeta.credits.map((item) => (
              <li key={item.role} className="editorial-credit-item">
                <span className="editorial-credit-role">{item.role}</span>
                <span className="editorial-credit-detail">{item.detail}</span>
              </li>
            ))}
          </ul>
        )}
      </footer>

      <Modal
        isOpen={!!selectedCard}
        onClose={() => setSelectedCard(null)}
        data={selectedCard}
      />
    </div>
  );
}

export default Home;
