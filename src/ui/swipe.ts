/**
 * Swiping the card: a finger on the phone or two fingers on a trackpad. Left and right rate the
 * card once the answer is shown; before that the card only gives a little and springs back.
 * Same rules and numbers as the vault's Obsidian plugin "Karten-Gesten".
 *
 * The movement runs outside Preact: the hook sets the sheet's transform and two data attributes
 * on the stack (`data-wisch`, `data-scharf`), which app.css turns into the coloured rating below
 * the card.
 */

import { useEffect, useRef } from "preact/hooks";

export type Direction = "left" | "right";

const LOCK_AT = 10; // px until it is clear whether the finger swipes or scrolls
const THRESHOLD_SHARE = 0.32; // share of the card's width from which letting go rates …
const THRESHOLD_MAX = 140; // … at most this many px
const FLICK_SPEED = 0.5; // px/ms: a quick flick counts below the threshold too …
const FLICK_MIN = 50; // … from this many px
const TRACKPAD_DISTANCE = 180; // px after which a trackpad swipe rates
const TRACKPAD_PAUSE = 150; // ms without an event end a trackpad swipe
const FLY_MS = 180;
const BACK_MS = 200;

const reducedMotion = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

/** Is there something under the finger that scrolls sideways itself (wide formula, table)? */
function scrollsSideways(target: EventTarget | null, sheet: HTMLElement): boolean {
  for (let el = target instanceof Element ? target : null; el && el !== sheet; el = el.parentElement) {
    if (el.scrollWidth > el.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(el).overflowX)) return true;
  }
  return false;
}

type Touching = { x0: number; y0: number; x: number; locked: boolean; trace: Array<[time: number, x: number]> };
type Wheeling = { x: number; y: number; mode: "open" | "swipe" | "scroll" | "done"; timer: number };

export type Swipe = {
  /** The card is on its way out; its rating follows at once. */
  flying: () => boolean;
  /** Rate now a card that is still on its way out (the session is about to be left). */
  flush: () => void;
  /** Put the sheet back for the next card. */
  land: () => void;
};

/**
 * @param stack the element around the sheet, which carries the data attributes
 * @param sheet the card that moves
 * @param active there is a card (the elements are mounted)
 * @param canRate the answer is shown and rating is allowed
 * @param onSwipe the rating, called when the card has left
 */
export function useSwipe(
  stack: { current: HTMLElement | null },
  sheet: { current: HTMLElement | null },
  active: boolean,
  canRate: boolean,
  onSwipe: (direction: Direction) => void,
): Swipe {
  const latest = useRef({ canRate, onSwipe });
  latest.current = { canRate, onSwipe };
  const flight = useRef<{ direction: Direction; timer: number } | null>(null);
  const landing = useRef(false);

  const api = useRef<Swipe>({
    flying: () => flight.current !== null,
    flush() {
      const f = flight.current;
      if (!f) return;
      clearTimeout(f.timer);
      flight.current = null;
      landing.current = true;
      latest.current.onSwipe(f.direction);
    },
    land() {
      const el = sheet.current;
      if (el) el.style.transition = el.style.transform = el.style.opacity = "";
      if (stack.current) clearMarks(stack.current);
      if (landing.current && el && !reducedMotion()) {
        el.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: 140, easing: "ease-out" });
      }
      landing.current = false;
    },
  });

  useEffect(() => {
    const stackEl = stack.current;
    const el = sheet.current;
    if (!active || !stackEl || !el) return;
    let touch: Touching | null = null;
    let wheel: Wheeling | null = null;

    const threshold = () => Math.min(THRESHOLD_MAX, el.clientWidth * THRESHOLD_SHARE);

    function draw(x: number, limit: number) {
      const rates = latest.current.canRate;
      el!.style.transition = "none";
      el!.style.transform = `translateX(${rates ? x : x * 0.12}px)`;
      if (!rates || x === 0) return clearMarks(stackEl!);
      stackEl!.dataset.wisch = x < 0 ? "left" : "right";
      stackEl!.toggleAttribute("data-scharf", Math.abs(x) >= limit);
    }

    function springBack() {
      const moved = el!.style.transform !== "";
      const quiet = reducedMotion();
      el!.style.transition = moved && !quiet ? `transform ${BACK_MS}ms ease-out` : "";
      el!.style.transform = "";
      stackEl!.removeAttribute("data-scharf");
      // The colour stays below the card until the card covers it again.
      if (quiet) clearMarks(stackEl!);
      else window.setTimeout(() => !touch?.locked && wheel?.mode !== "swipe" && !flight.current && clearMarks(stackEl!), BACK_MS);
    }

    function flyOut(direction: Direction) {
      const quiet = reducedMotion();
      stackEl!.dataset.wisch = direction;
      stackEl!.setAttribute("data-scharf", "");
      if (!quiet) {
        const far = (window.innerWidth + el!.clientWidth) / 2;
        el!.style.transition = `transform ${FLY_MS}ms ease-in`;
        el!.style.transform = `translateX(${direction === "left" ? -far : far}px)`;
      }
      flight.current = {
        direction,
        timer: window.setTimeout(() => {
          el!.style.opacity = "0";
          api.current.flush();
        }, quiet ? 0 : FLY_MS),
      };
    }

    function onTouchStart(e: TouchEvent) {
      if (touch?.locked) springBack();
      touch = null;
      if (e.touches.length !== 1 || flight.current || scrollsSideways(e.target, el!)) return;
      const t = e.touches[0]!;
      touch = { x0: t.clientX, y0: t.clientY, x: 0, locked: false, trace: [[e.timeStamp, t.clientX]] };
    }

    function onTouchMove(e: TouchEvent) {
      if (!touch) return;
      if (e.touches.length !== 1) return onTouchCancel();
      const t = e.touches[0]!;
      const dx = t.clientX - touch.x0;
      const dy = t.clientY - touch.y0;
      if (!touch.locked) {
        if (Math.hypot(dx, dy) < LOCK_AT) return;
        if (Math.abs(dx) < Math.abs(dy) * 1.3) {
          touch = null; // scrolling
          return;
        }
        touch.locked = true;
      }
      if (e.cancelable) e.preventDefault();
      touch.trace.push([e.timeStamp, t.clientX]);
      touch.trace = touch.trace.filter(([time]) => e.timeStamp - time < 100);
      touch.x = dx;
      draw(dx, threshold());
    }

    function onTouchEnd(e: TouchEvent) {
      const t = touch;
      touch = null;
      if (!t?.locked) return;
      const [time0, x0] = t.trace[0]!;
      const [time1, x1] = t.trace[t.trace.length - 1]!;
      // Who stops before letting go has no speed left.
      const speed = time1 > time0 && e.timeStamp - time1 < 60 ? (x1 - x0) / (time1 - time0) : 0;
      const fast = Math.abs(speed) > FLICK_SPEED;
      const flick = fast && Math.abs(t.x) > FLICK_MIN && speed * t.x > 0;
      const takenBack = fast && speed * t.x < 0;
      if (latest.current.canRate && !takenBack && (flick || Math.abs(t.x) >= threshold())) {
        flyOut(t.x < 0 ? "left" : "right");
      } else springBack();
    }

    function onTouchCancel() {
      const locked = touch?.locked;
      touch = null;
      if (locked) springBack();
    }

    function onWheel(e: WheelEvent) {
      if (e.ctrlKey || e.shiftKey) return; // zoom, or a mouse wheel with shift
      if (!wheel) {
        if (flight.current || !latest.current.canRate || scrollsSideways(e.target, el!)) return;
        wheel = { x: 0, y: 0, mode: "open", timer: 0 };
      }
      const w = wheel;
      clearTimeout(w.timer);
      w.timer = window.setTimeout(() => {
        wheel = null;
        if (w.mode === "swipe") springBack();
      }, TRACKPAD_PAUSE);
      if (w.mode === "scroll") return;
      // Also keeps the browser from going back a page.
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY) || w.mode !== "open") e.preventDefault();
      if (w.mode === "done") return; // the trackpad's momentum
      // The card follows the fingers. Safari tells whether "natural scrolling" is on; Chrome does
      // not, there the Mac default (on) is assumed.
      const inverted = (e as WheelEvent & { webkitDirectionInvertedFromDevice?: boolean }).webkitDirectionInvertedFromDevice;
      w.x += inverted === false ? e.deltaX : -e.deltaX;
      w.y += e.deltaY;
      if (w.mode === "open") {
        if (Math.hypot(w.x, w.y) < LOCK_AT) return;
        w.mode = Math.abs(w.x) > Math.abs(w.y) * 1.3 ? "swipe" : "scroll";
        if (w.mode === "scroll") return;
      }
      if (!latest.current.canRate || flight.current) {
        // Rated by key or button in the middle of the swipe.
        w.mode = "done";
        if (!flight.current) springBack();
        return;
      }
      draw(w.x, TRACKPAD_DISTANCE);
      if (Math.abs(w.x) >= TRACKPAD_DISTANCE) {
        w.mode = "done";
        flyOut(w.x < 0 ? "left" : "right");
      }
    }

    // iOS stops timers in the background: a card already swiped away must still count.
    const onHide = () => document.visibilityState === "hidden" && api.current.flush();

    el.addEventListener("touchstart", onTouchStart, { passive: true });
    el.addEventListener("touchmove", onTouchMove, { passive: false });
    el.addEventListener("touchend", onTouchEnd);
    el.addEventListener("touchcancel", onTouchCancel);
    el.addEventListener("wheel", onWheel, { passive: false });
    document.addEventListener("visibilitychange", onHide);
    return () => {
      el.removeEventListener("touchstart", onTouchStart);
      el.removeEventListener("touchmove", onTouchMove);
      el.removeEventListener("touchend", onTouchEnd);
      el.removeEventListener("touchcancel", onTouchCancel);
      el.removeEventListener("wheel", onWheel);
      document.removeEventListener("visibilitychange", onHide);
      clearTimeout(wheel?.timer);
      api.current.flush();
    };
  }, [active]);

  return api.current;
}

function clearMarks(stack: HTMLElement) {
  stack.removeAttribute("data-wisch");
  stack.removeAttribute("data-scharf");
}
