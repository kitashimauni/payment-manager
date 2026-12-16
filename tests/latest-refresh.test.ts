import { describe, expect, it, vi } from "vitest";
import { createLatestRefresh } from "../src/lib/latest-refresh";
import { resolveSelectedPaymentMethodId } from "../src/lib/payment-method-selection";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("latest home data refresh", () => {
  it("discards an older method list that finishes after a newer selection and refresh", async () => {
    const refresh = createLatestRefresh();
    const cash = { id: "cash" };
    const visa = { id: "visa" };
    const old = deferred<{ id: string }[]>();
    const latest = deferred<{ id: string }[]>();
    const onError = vi.fn();
    const onSettled = vi.fn();
    let current = "cash";
    let methods: { id: string }[] = [cash];
    const apply = (next: { id: string }[]) => {
      methods = next;
      current = resolveSelectedPaymentMethodId(current, "cash", next);
    };

    const pendingOld = refresh.run(() => old.promise, apply, onError, onSettled);
    const pendingLatest = refresh.run(() => latest.promise, apply, onError, onSettled);
    latest.resolve([cash, visa]);
    await pendingLatest;
    current = "visa";

    old.resolve([cash]);
    await pendingOld;
    expect(methods).toEqual([cash, visa]);
    expect(current).toBe("visa");
    expect(onError).not.toHaveBeenCalled();
    expect(onSettled).toHaveBeenCalledTimes(1);
  });

  it("reconciles with the selection at completion, not at the start of a read", async () => {
    const refresh = createLatestRefresh();
    let current = "cash";
    const pending = deferred<{ id: string }[]>();
    const result = refresh.run(
      () => pending.promise,
      (methods) => { current = resolveSelectedPaymentMethodId(current, "cash", methods); },
      vi.fn(),
      vi.fn(),
    );
    current = "visa";
    pending.resolve([{ id: "cash" }, { id: "visa" }]);
    await result;
    expect(current).toBe("visa");
  });

  it("ignores a stale error without marking the current refresh settled", async () => {
    const refresh = createLatestRefresh();
    const old = deferred<string>();
    const latest = deferred<string>();
    const apply = vi.fn();
    const onError = vi.fn();
    const onSettled = vi.fn();
    const pendingOld = refresh.run(() => old.promise, apply, onError, onSettled);
    const pendingLatest = refresh.run(() => latest.promise, apply, onError, onSettled);
    old.reject(new Error("stale"));
    await pendingOld;
    expect(onError).not.toHaveBeenCalled();
    expect(onSettled).not.toHaveBeenCalled();
    const error = new Error("current");
    latest.reject(error);
    await pendingLatest;
    expect(onError).toHaveBeenCalledWith(error);
    expect(onSettled).toHaveBeenCalledTimes(1);
    expect(apply).not.toHaveBeenCalled();
  });

  it("invalidates pending work on unmount and allows the next refresh to succeed", async () => {
    const refresh = createLatestRefresh();
    const old = deferred<string>();
    const apply = vi.fn();
    const onError = vi.fn();
    const onSettled = vi.fn();
    const pendingOld = refresh.run(() => old.promise, apply, onError, onSettled);
    refresh.invalidate();
    old.resolve("old");
    await pendingOld;
    expect(apply).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(onSettled).not.toHaveBeenCalled();
    await refresh.run(async () => "new", apply, onError, onSettled);
    expect(apply).toHaveBeenCalledWith("new");
    expect(onSettled).toHaveBeenCalledTimes(1);
  });
});
