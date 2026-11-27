/**
 * Tiny typed, synchronous event emitter.
 *
 * ```ts
 * type Events = { push: (code: number) => void; error: (err: unknown) => void };
 * class Radio extends EventEmitter<Events> {}
 * const off = radio.on('push', (code) => ...);
 * ```
 *
 * Error handling: if a listener throws, the error is emitted as `'error'`
 * (args: `error, eventName`) when an `'error'` listener exists; otherwise it is
 * rethrown from `emit` (after the remaining listeners for that event have run).
 * Errors thrown by `'error'` listeners themselves are rethrown. Explicitly emitting
 * `'error'` with no listeners is a no-op (returns false).
 */
// biome-ignore lint/suspicious/noExplicitAny: listener parameter lists are arbitrary
export type EventMap = Record<string, (...args: any[]) => void>;

/** Call to remove the listener. Idempotent. */
export type Unsubscribe = () => void;

interface Entry {
  // biome-ignore lint/suspicious/noExplicitAny: stored untyped, typed at the API surface
  fn: (...args: any[]) => void;
  once: boolean;
}

export class EventEmitter<Events extends EventMap> {
  private readonly listeners = new Map<PropertyKey, Entry[]>();

  on<K extends keyof Events>(event: K, fn: Events[K]): Unsubscribe {
    return this.add(event, fn, false);
  }

  once<K extends keyof Events>(event: K, fn: Events[K]): Unsubscribe {
    return this.add(event, fn, true);
  }

  /** Remove one registration of `fn` for `event` (the earliest). */
  off<K extends keyof Events>(event: K, fn: Events[K]): void {
    const list = this.listeners.get(event);
    if (!list) return;
    const i = list.findIndex((e) => e.fn === fn);
    if (i >= 0) this.removeEntry(event, list[i] as Entry);
  }

  /**
   * Call every listener for `event` synchronously, in registration order. Listeners
   * added during emit are not called for this emit; ones removed during it are skipped.
   * Returns whether any listener was registered.
   */
  emit<K extends keyof Events>(event: K, ...args: Parameters<Events[K]>): boolean {
    const list = this.listeners.get(event);
    if (!list || list.length === 0) return false;
    let failure: { err: unknown } | undefined;
    for (const entry of [...list]) {
      if (!list.includes(entry)) continue;
      if (entry.once) this.removeEntry(event, entry);
      try {
        entry.fn(...args);
      } catch (err) {
        if (event === 'error' || !this.hasErrorListener()) {
          failure ??= { err };
        } else {
          this.emitError(err, event);
        }
      }
    }
    if (failure) throw failure.err;
    return true;
  }

  listenerCount<K extends keyof Events>(event: K): number {
    return this.listeners.get(event)?.length ?? 0;
  }

  /** Remove all listeners for `event`, or for every event when omitted. */
  removeAllListeners<K extends keyof Events>(event?: K): void {
    if (event === undefined) this.listeners.clear();
    else this.listeners.delete(event);
  }

  private add(event: PropertyKey, fn: Entry['fn'], once: boolean): Unsubscribe {
    const entry: Entry = { fn, once };
    let list = this.listeners.get(event);
    if (!list) {
      list = [];
      this.listeners.set(event, list);
    }
    list.push(entry);
    return () => this.removeEntry(event, entry);
  }

  private removeEntry(event: PropertyKey, entry: Entry): void {
    const list = this.listeners.get(event);
    if (!list) return;
    const i = list.indexOf(entry);
    if (i < 0) return;
    list.splice(i, 1);
    if (list.length === 0) this.listeners.delete(event);
  }

  private hasErrorListener(): boolean {
    return (this.listeners.get('error')?.length ?? 0) > 0;
  }

  private emitError(err: unknown, event: PropertyKey): void {
    // `'error'` may not be declared in Events; go through the untyped path.
    (this.emit as (this: this, e: PropertyKey, ...a: unknown[]) => boolean).call(this, 'error', err, event);
  }
}
