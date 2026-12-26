  type RequestFactory = () => Promise<unknown> | symbol;

  export class RateLimitedRequestScheduler {
    declare intervalMs: any;
    declare clock: any;
    declare schedule: Promise<void>;
    declare inFlight: Map<string, { result: Promise<unknown>; factories: RequestFactory[] }>;
    declare lastStart: any;

    constructor(intervalMs, clock) {
      this.intervalMs = intervalMs;
      this.clock = clock;
      this.schedule = Promise.resolve();
      this.inFlight = new Map();
    }
    run(key: string, requestFactory: RequestFactory, skipped?: symbol) {
      const existing = this.inFlight.get(key);
      if (existing) {
        existing.factories.push(requestFactory);
        return existing.result;
      }
      let resolveRequest;
      let rejectRequest;
      const result = new Promise<unknown>((resolve, reject) => {
        resolveRequest = resolve;
        rejectRequest = reject;
      });
      const factories = [requestFactory];
      this.inFlight.set(key, { result, factories });
      const clear = () => {
        if (this.inFlight.get(key)?.result === result) {
          this.inFlight.delete(key);
        }
      };
      result.then(clear, clear);
      this.schedule = this.schedule.catch(() => undefined).then(async () => {
        try {
          if (this.lastStart !== undefined) {
            const waitTime = Math.max(0, this.lastStart + this.intervalMs - this.clock.now());
            if (waitTime > 0) {
              await this.clock.delay(waitTime);
            }
          }
          // Several titles can share an alias. The first caller may have changed its
          // query while waiting, so start the request for the first remaining caller.
          for (const start of factories) {
            const request = start();
            if (request === skipped) continue;
            this.lastStart = this.clock.now();
            resolveRequest(request);
            return;
          }
          clear();
          resolveRequest(skipped);
        } catch (error) {
          rejectRequest(error);
        }
      });
      return result;
    }
  };

