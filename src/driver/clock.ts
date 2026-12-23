/** A clock for application timers. Rendering and driver deadlines use real time. */
export function installClock(initial: number | null) {
  const root = globalThis as typeof globalThis & {
    __play0Clock?: (duration: number, skip: boolean, freeze: boolean) => Promise<void>;
  };
  if (root.__play0Clock) return;
  const NativeDate = Date;
  const wall = performance.now.bind(performance);
  const initialWall = wall();
  const start = initial ?? NativeDate.now();
  const browserWindow: Window = window;
  const schedule = browserWindow.setTimeout.bind(browserWindow);
  const cancel = browserWindow.clearTimeout.bind(browserWindow);
  let offset = start - initialWall;
  let executing: number | null = null;
  let frozen: number | null = null;
  const now = () => executing ?? frozen ?? Math.floor(wall() + offset);
  let nextId = 1_000_000_000;
  const timers = new Map<
    number,
    {
      callback: () => void;
      due: number;
      interval: number;
      handle: number;
    }
  >();
  const FakeDate = function (this: Date, ...args: unknown[]) {
    if (!new.target) return new NativeDate(now()).toString();
    return Reflect.construct(NativeDate, args.length ? args : [now()], new.target);
  } as unknown as DateConstructor;
  Object.setPrototypeOf(FakeDate, NativeDate);
  Object.defineProperty(FakeDate, "prototype", { value: NativeDate.prototype });
  Object.defineProperty(FakeDate, "now", { value: now });
  window.Date = FakeDate;
  Object.defineProperty(performance, "now", { value: () => initialWall + now() - start });
  function fire(id: number, time: number) {
    const timer = timers.get(id);
    if (!timer) return;
    cancel(timer.handle);
    if (timer.interval) {
      timer.due = time + timer.interval;
      if (executing === null) timer.handle = schedule(() => fire(id, now()), timer.interval);
    } else timers.delete(id);
    timer.callback();
  }
  function timer(
    callback: TimerHandler,
    duration: number | undefined,
    interval: boolean,
    args: unknown[],
  ) {
    if (typeof callback !== "function") throw TypeError("The test clock accepts timer functions");
    const id = nextId++,
      delay = Math.max(interval ? 1 : 0, Number(duration) || 0);
    timers.set(id, {
      callback: () => callback(...args),
      due: now() + delay,
      interval: interval ? delay : 0,
      handle: executing === null && frozen === null ? schedule(() => fire(id, now()), delay) : 0,
    });
    return id;
  }
  browserWindow.setTimeout = (callback, duration, ...args) =>
    timer(callback, duration, false, args);
  browserWindow.setInterval = (callback, duration, ...args) =>
    timer(callback, duration, true, args);
  const clear = (id?: number) => {
    const entry = id === undefined ? undefined : timers.get(id);
    if (entry && id !== undefined) {
      cancel(entry.handle);
      timers.delete(id);
    } else cancel(id);
  };
  browserWindow.clearTimeout = browserWindow.clearInterval = clear;
  root.__play0Clock = async (duration, skip, freeze) => {
    const end = now() + duration;
    const pending = skip ? new Set(timers.keys()) : null;
    let channel: MessageChannel | undefined;
    executing = now();
    try {
      for (const entry of timers.values()) cancel(entry.handle);
      for (let count = 0; ; count++) {
        let id = 0,
          due = Infinity;
        for (const [candidate, entry] of timers) {
          if (entry.due < due && (!pending || pending.has(candidate))) {
            id = candidate;
            due = entry.due;
          }
        }
        if (due > end) break;
        if (count === 10_000) throw Error("Too many timers scheduled during clock advance");
        executing = skip ? end : Math.max(due, executing);
        pending?.delete(id);
        fire(id, executing);
        channel ??= new MessageChannel();
        const ports = channel;
        await new Promise<void>((resolve) => {
          ports.port1.onmessage = () => resolve();
          ports.port2.postMessage(null);
        });
      }
    } finally {
      channel?.port1.close();
      channel?.port2.close();
      executing = null;
      if (freeze || frozen !== null) frozen = end;
      else {
        offset = end - wall();
        for (const [id, entry] of timers)
          entry.handle = schedule(() => fire(id, now()), Math.max(0, entry.due - end));
      }
    }
    await new Promise<void>((resolve) => schedule(resolve, 0));
  };
}
