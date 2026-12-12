/**
 * Pull to refresh, the gesture part. An app installed on the home screen gets no browser
 * pull-to-refresh, so the lists do it themselves: a downward drag that starts while the list is
 * at its very top pulls an indicator down; letting go far enough asks for a refresh.
 */

/** How far (after damping) the indicator must come down before letting go refreshes. */
export const PULL_TRIGGER = 64;
/** The indicator never comes further than this. */
export const PULL_MAX = 96;
/** Finger movement before deciding whether this is a pull or an ordinary scroll. */
const SLOP = 8;

/** Finger distance -> indicator distance: half speed, capped, so it feels elastic. */
export function damp(dy: number): number {
  return dy <= 0 ? 0 : Math.min(PULL_MAX, dy * 0.5);
}

export interface PullMove {
  /** Indicator distance, 0 when not pulling. */
  pull: number;
  /** This move belongs to the pull: stop the list from scrolling or bouncing. */
  capture: boolean;
}

export class PullTracker {
  private startX = 0;
  private startY = 0;
  /** null: undecided; true: pulling; false: an ordinary scroll (or swipe) for this touch. */
  private pulling: boolean | null = null;
  private armed = false;
  private distance = 0;

  /** A finger went down. Only a touch that starts at the very top can become a pull. */
  start(x: number, y: number, scrollTop: number): void {
    this.startX = x;
    this.startY = y;
    this.armed = scrollTop <= 0;
    this.pulling = this.armed ? null : false;
    this.distance = 0;
  }

  move(x: number, y: number, scrollTop: number): PullMove {
    if (!this.armed || this.pulling === false) return { pull: 0, capture: false };
    const dx = x - this.startX;
    const dy = y - this.startY;
    if (this.pulling === null) {
      if (Math.abs(dx) < SLOP && Math.abs(dy) < SLOP) return { pull: 0, capture: false };
      // Up, sideways, or the list has scrolled after all: leave this touch alone.
      this.pulling = dy > 0 && Math.abs(dy) > Math.abs(dx) && scrollTop <= 0;
      if (!this.pulling) return { pull: 0, capture: false };
    }
    this.distance = damp(dy - SLOP);
    return { pull: this.distance, capture: true };
  }

  /** The finger lifted (or the touch was cancelled): true when this should refresh. */
  end(cancelled = false): boolean {
    const fire = !cancelled && this.pulling === true && this.distance >= PULL_TRIGGER;
    this.pulling = null;
    this.armed = false;
    this.distance = 0;
    return fire;
  }
}
