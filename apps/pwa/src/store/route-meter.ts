// No inference from speed or from a second HTTP connection. The deployed relay
// selects the first offer; only the local gateway selects the second. This is
// a display hint, never part of identity, trust or pairing decisions.
export const routeProtocols = ["agy-public-v1", "agy-lan-v1"];
export type RouteSample = { route: "lan" | "public" | "unknown"; ms: number | null };
export class RouteMeter {
  private sample: RouteSample | null = null;
  private pending: number[] = [];
  private listeners = new Set<() => void>();
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  };
  read = () => this.sample;
  private publish(sample: RouteSample | null) {
    this.sample = sample;
    for (const fn of this.listeners) fn();
  }
  open(protocol: string) {
    this.pending = [];
    const route = protocol === routeProtocols[1] ? "lan" : protocol === routeProtocols[0] ? "public" : "unknown";
    this.publish({ route, ms: null });
  }
  close() {
    this.pending = [];
    this.publish(null);
  }
  ping(now: number) {
    if (!this.sample) return;
    // Control pongs here have a server timestamp, not a nonce. Relay processing
    // and WS delivery are ordered. Never mix probes across socket generations.
    if (this.pending.length >= 8) {
      this.pending = [];
      this.publish({ ...this.sample, ms: null });
    }
    if (this.pending.length && now - this.pending[0] > 15000 && this.sample.ms !== null) {
      this.publish({ ...this.sample, ms: null });
    }
    this.pending.push(now);
  }
  pong(now: number) {
    const start = this.pending.shift();
    if (!this.sample || start == null) return;
    const delta = now - start;
    this.publish({ ...this.sample, ms: delta >= 0 && delta < 15000 ? Math.max(1, Math.round(delta)) : null });
  }
}
