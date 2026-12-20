"use client";

import { useState, useEffect, useRef } from "react";

interface UseCountdownOptions {
  durationSeconds: number;
  /**
   * Optional server-authoritative deadline (Unix timestamp in ms).
   * When provided, the remaining time is recalculated from the deadline on
   * tab-focus restore instead of resuming from stale client-side state (#346).
   */
  deadlineAt?: number;
  onExpire?: () => void;
  paused?: boolean;
}

export function useCountdown({
  durationSeconds,
  deadlineAt,
  onExpire,
  paused = false,
}: UseCountdownOptions) {
  const [timeLeftMs, setTimeLeftMs] = useState(durationSeconds * 1000);
  const [isPaused, setIsPaused] = useState(paused);
  const onExpireRef = useRef(onExpire);
  const pausedRef = useRef(paused);
  onExpireRef.current = onExpire;

  // Tracks how much wall-clock time has been "frozen out" of a deadline-based
  // countdown while paused (by the `paused` prop, tab-hidden, or window blur),
  // plus the timestamp the current pause period started. These let a
  // deadline-based timer actually stop advancing while paused, instead of
  // always recomputing `deadlineAt - now()` regardless of pause state.
  const pausedAccumMsRef = useRef(0);
  const pauseStartedAtRef = useRef<number | null>(null);

  // NOTE: `paused` is intentionally NOT a dependency of the effect below.
  // Re-running the effect on every `paused` toggle previously reset the
  // countdown back to full duration; instead we react to `paused` changes
  // via pausedRef/pausedAccumMsRef without tearing down the interval.
  useEffect(() => {
    pausedRef.current = paused;
    if (paused) {
      if (pauseStartedAtRef.current == null) {
        pauseStartedAtRef.current = Date.now();
      }
    } else if (pauseStartedAtRef.current != null) {
      pausedAccumMsRef.current += Date.now() - pauseStartedAtRef.current;
      pauseStartedAtRef.current = null;
    }
  }, [paused]);

  useEffect(() => {
    const totalMs = durationSeconds * 1000;
    setTimeLeftMs(totalMs);
    pausedAccumMsRef.current = 0;
    pauseStartedAtRef.current = pausedRef.current ? Date.now() : null;

    const hiddenNow = typeof document !== "undefined" && document.visibilityState === "hidden";
    setIsPaused(paused || hiddenNow);

    let remainingMs = deadlineAt != null ? Math.max(0, deadlineAt - Date.now()) : totalMs;
    let lastTickAt = Date.now();
    let expired = false;
    let hidden = hiddenNow;
    let blurred = false;

    // Returns whether the countdown should currently be frozen (not counting
    // down), and ensures pausedAccumMsRef / pauseStartedAtRef stay in sync
    // with that freeze state so a deadline-based timer's remaining time does
    // not advance while frozen.
    function syncFreezeState(): boolean {
      const frozen = pausedRef.current || hidden || blurred;
      if (frozen && pauseStartedAtRef.current == null) {
        pauseStartedAtRef.current = Date.now();
      } else if (!frozen && pauseStartedAtRef.current != null) {
        pausedAccumMsRef.current += Date.now() - pauseStartedAtRef.current;
        pauseStartedAtRef.current = null;
      }
      return frozen;
    }

    function readRemaining(now: number, frozen: boolean): number {
      if (deadlineAt != null) {
        // Subtract accumulated paused time (plus time paused so far in the
        // current pause period) so the deadline-based timer actually freezes
        // instead of continuing to count down against the raw deadline.
        const pausedSoFar =
          pausedAccumMsRef.current +
          (frozen && pauseStartedAtRef.current != null ? now - pauseStartedAtRef.current : 0);
        return Math.max(0, deadlineAt + pausedSoFar - now);
      }
      if (!frozen) {
        remainingMs = Math.max(0, remainingMs - (now - lastTickAt));
      }
      return remainingMs;
    }

    function tick() {
      const now = Date.now();
      const frozen = syncFreezeState();
      const remaining = readRemaining(now, frozen);
      lastTickAt = now;

      setTimeLeftMs(remaining);
      if (remaining === 0 && !expired) {
        expired = true;
        onExpireRef.current?.();
      }

      // Sync isPaused state for UI display
      setIsPaused(frozen);
    }

    const intervalId = setInterval(tick, 100);

    // Pause the countdown when the tab is hidden to prevent background timing
    // from advancing the displayed counter without the user seeing it. Deadline
    // based timers still re-sync when visible and online again.
    function handleVisibilityChange() {
      if (document.visibilityState === "hidden") {
        hidden = true;
      } else {
        hidden = false;
        lastTickAt = Date.now();
        tick();
      }
    }

    function handleBlur() {
      blurred = true;
      syncFreezeState();
      setIsPaused(true);
    }

    function handleFocus() {
      blurred = false;
      lastTickAt = Date.now();
      tick();
    }

    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleVisibilityChange);
      window.addEventListener("blur", handleBlur);
      window.addEventListener("focus", handleFocus);
    }

    return () => {
      clearInterval(intervalId);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleVisibilityChange);
        window.removeEventListener("blur", handleBlur);
        window.removeEventListener("focus", handleFocus);
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `paused` handled by the effect above
  }, [durationSeconds, deadlineAt]);

  return { timeLeftMs, isPaused };
}
