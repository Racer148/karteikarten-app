/**
 * Rating by swiping the open card: left "Again", right "Good". The browser keeps vertical
 * scrolling (touch-action: pan-y in app.css). Thresholds like the Obsidian plugin
 * karten-gesten, so both feel the same.
 */

/** Movement after which a gesture is a swipe or a scroll. */
const DECIDE_PX = 10;
/** Horizontal must clearly win, or scrolling a long answer would move the card. */
const HORIZONTAL_RATIO = 1.3;
const COMMIT_SHARE = 0.32;
const COMMIT_MAX_PX = 140;
const FLICK_PX = 50;
const FLICK_PX_PER_MS = 0.5;
/** The speed of letting go is that of the last moments, not of the whole way. */
const SPEED_WINDOW_MS = 100;
const RESTING_MS = 60;
/** Two fingers on a trackpad: the way that rates, and the pause that ends the gesture. */
const TRACKPAD_PX = 180;
const TRACKPAD_PAUSE_MS = 150;
const LEAVE_MS = 180;
const RETURN_MS = 280;
const EASE = "cubic-bezier(.23,1,.32,1)";

export const reducedMotion = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

export type Direction = "left" | "right";

export const commitDistance = (width: number) => Math.min(width * COMMIT_SHARE, COMMIT_MAX_PX);

/** Whether letting go at `dx` px with `speed` (px/ms, signed) rates the card. */
export function isSwipe(dx: number, speed: number, width: number): boolean {
  const fast = Math.abs(speed) >= FLICK_PX_PER_MS;
  // Thrown back towards the middle: changed one's mind.
  if (fast && speed * dx < 0) return false;
  return Math.abs(dx) >= commitDistance(width) || (fast && Math.abs(dx) >= FLICK_PX);
}

/** Speed over the end of the way; 0 for a finger that rests before letting go. */
function speedAt(time: number, trace: Array<[time: number, x: number]>): number {
  const [t0, x0] = trace[0]!;
  const [t1, x1] = trace[trace.length - 1]!;
  return t1 > t0 && time - t1 < RESTING_MS ? (x1 - x0) / (t1 - t0) : 0;
}

export type Swipe = {
  /** The card is on its way out; its rating follows. */
  flying: () => boolean;
  /** Rate a card on its way out at once: the session or the app is about to be left. */
  flush: () => void;
  detach: () => void;
};

/** A wide table or formula under the finger scrolls sideways itself. */
function scrollsSideways(target: EventTarget | null, area: HTMLElement): boolean {
  for (let el = target instanceof Element ? target : null; el && el !== area; el = el.parentElement) {
    if (el.scrollWidth > el.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(el).overflowX)) return true;
  }
  return false;
}

export function attachSwipe(
  area: HTMLElement,
  sheet: HTMLElement,
  handlers: {
    enabled: () => boolean;
    /** While dragging: direction and how close it is to rating (1 = letting go rates); null at rest. */
    onDrag: (direction: Direction | null, share: number) => void;
    onSwipe: (direction: Direction) => void;
  },
): Swipe {
  let start: { id: number; x: number; y: number; swiping: boolean; trace: Array<[number, number]> } | null = null;
  let leaving: { direction: Direction; timer: ReturnType<typeof setTimeout> } | null = null;
  let wheel: { x: number; y: number; mode: "open" | "swipe" | "scroll" | "done"; timer: ReturnType<typeof setTimeout> | undefined } | null = null;
  let swallowClick = false;

  const reset = () => {
    sheet.style.transition = reducedMotion() ? "none" : `transform ${RETURN_MS}ms ${EASE}, opacity 200ms`;
    sheet.style.transform = "";
    sheet.style.opacity = "";
    handlers.onDrag(null, 0);
  };

  const drag = (dx: number, commit: number) => {
    const share = Math.min(Math.abs(dx) / commit, 1);
    sheet.style.transition = "none";
    sheet.style.transform = `translateX(${dx}px)`;
    sheet.style.opacity = String(1 - 0.6 * share);
    handlers.onDrag(dx > 0 ? "right" : "left", share);
  };

  const flush = () => {
    if (!leaving) return;
    const { direction, timer } = leaving;
    clearTimeout(timer);
    leaving = null;
    handlers.onDrag(null, 0);
    handlers.onSwipe(direction);
  };

  const leave = (direction: Direction) => {
    // With reduced motion the card only fades where it is.
    sheet.style.transition = `transform ${LEAVE_MS}ms ${EASE}, opacity ${LEAVE_MS}ms`;
    if (!reducedMotion()) sheet.style.transform = `translateX(${direction === "left" ? "-" : ""}${area.clientWidth}px)`;
    sheet.style.opacity = "0";
    leaving = { direction, timer: setTimeout(flush, LEAVE_MS) };
  };

  const down = (e: PointerEvent) => {
    // A mouse selects text and has the buttons.
    if (start || leaving || e.pointerType === "mouse" || !e.isPrimary || !handlers.enabled()) return;
    if (scrollsSideways(e.target, area)) return;
    start = { id: e.pointerId, x: e.clientX, y: e.clientY, swiping: false, trace: [[e.timeStamp, e.clientX]] };
  };

  const move = (e: PointerEvent) => {
    if (!start || e.pointerId !== start.id) return;
    const dx = e.clientX - start.x;
    const dy = e.clientY - start.y;
    if (!start.swiping) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) < DECIDE_PX) return;
      if (Math.abs(dx) < Math.abs(dy) * HORIZONTAL_RATIO) {
        start = null;
        return;
      }
      start.swiping = true;
      area.setPointerCapture?.(e.pointerId);
    }
    start.trace = [...start.trace, [e.timeStamp, e.clientX] as [number, number]].filter(([time]) => e.timeStamp - time < SPEED_WINDOW_MS);
    drag(dx, commitDistance(area.clientWidth));
  };

  const end = (e: PointerEvent) => {
    if (!start || e.pointerId !== start.id) return;
    const { x, trace, swiping } = start;
    start = null;
    if (!swiping) return;
    // The click that may follow belongs to the swipe, not to what lies under the finger.
    swallowClick = true;
    setTimeout(() => (swallowClick = false), 50);
    const dx = e.clientX - x;
    if (e.type === "pointercancel" || !isSwipe(dx, speedAt(e.timeStamp, trace), area.clientWidth)) {
      reset();
      return;
    }
    leave(dx > 0 ? "right" : "left");
  };

  // Two fingers on a trackpad.
  const roll = (e: WheelEvent) => {
    if (e.ctrlKey || e.shiftKey) return; // zoom, or a mouse wheel with shift
    if (!wheel) {
      if (leaving || !handlers.enabled() || scrollsSideways(e.target, area)) return;
      wheel = { x: 0, y: 0, mode: "open", timer: undefined };
    }
    const w = wheel;
    clearTimeout(w.timer);
    w.timer = setTimeout(() => {
      wheel = null;
      if (w.mode === "swipe") reset();
    }, TRACKPAD_PAUSE_MS);
    if (w.mode === "scroll") return;
    // Also keeps the browser from going back a page.
    if (Math.abs(e.deltaX) > Math.abs(e.deltaY) || w.mode !== "open") e.preventDefault();
    if (w.mode === "done") return; // the trackpad's momentum
    // The card follows the fingers. Safari tells whether "natural scrolling" is on; for other
    // browsers the Mac default (on) is assumed.
    const inverted = (e as WheelEvent & { webkitDirectionInvertedFromDevice?: boolean }).webkitDirectionInvertedFromDevice;
    w.x += inverted === false ? e.deltaX : -e.deltaX;
    w.y += e.deltaY;
    if (w.mode === "open") {
      if (Math.hypot(w.x, w.y) < DECIDE_PX) return;
      w.mode = Math.abs(w.x) > Math.abs(w.y) * HORIZONTAL_RATIO ? "swipe" : "scroll";
      if (w.mode === "scroll") return;
    }
    drag(w.x, TRACKPAD_PX);
    if (Math.abs(w.x) >= TRACKPAD_PX) {
      w.mode = "done";
      leave(w.x < 0 ? "left" : "right");
    }
  };

  // iOS stops timers in the background: a card already swiped away must still count. In the
  // capture phase, so that the app's own handler already finds the rating.
  const hide = () => {
    if (document.visibilityState === "hidden") flush();
  };

  const click = (e: MouseEvent) => {
    if (!swallowClick) return;
    swallowClick = false;
    e.preventDefault();
    e.stopPropagation();
  };

  area.addEventListener("pointerdown", down);
  area.addEventListener("pointermove", move);
  area.addEventListener("pointerup", end);
  area.addEventListener("pointercancel", end);
  area.addEventListener("click", click, true);
  area.addEventListener("wheel", roll, { passive: false });
  document.addEventListener("visibilitychange", hide, true);
  const detach = () => {
    if (leaving) clearTimeout(leaving.timer);
    if (wheel) clearTimeout(wheel.timer);
    area.removeEventListener("wheel", roll);
    document.removeEventListener("visibilitychange", hide, true);
    area.removeEventListener("pointerdown", down);
    area.removeEventListener("pointermove", move);
    area.removeEventListener("pointerup", end);
    area.removeEventListener("pointercancel", end);
    area.removeEventListener("click", click, true);
  };
  return { flying: () => leaving !== null, flush, detach };
}
