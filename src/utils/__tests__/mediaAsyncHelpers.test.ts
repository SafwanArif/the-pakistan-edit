import { describe, expect, it } from "vitest";
import {
    seekMediaElement,
    waitForMediaEvent,
    waitForNextVideoFrame,
} from "../../components/templates/VideoCard/mediaAsyncHelpers";

describe("mediaAsyncHelpers — AbortSignal-scoped media synchronization", () => {
    it("resolves waitForMediaEvent immediately when predicate already holds or on matching event", async () => {
        const target = new EventTarget();
        const ac = new AbortController();

        expect(await waitForMediaEvent(target, ["canplay"], { signal: ac.signal, timeoutMs: 200, predicate: () => true })).toBe(true);

        const p = waitForMediaEvent(target, ["canplay"], { signal: ac.signal, timeoutMs: 200 });
        target.dispatchEvent(new Event("canplay"));
        expect(await p).toBe(true);
    });

    it("aborts waitForMediaEvent cleanly and detaches all listeners", async () => {
        const target = new EventTarget();
        let predicateCalls = 0;
        const ac = new AbortController();

        const p = waitForMediaEvent(target, ["seeked", "canplay"], {
            signal: ac.signal,
            timeoutMs: 5000,
            predicate: () => {
                predicateCalls += 1;
                return false;
            },
        });
        expect(predicateCalls).toBe(1);
        ac.abort();
        expect(await p).toBe(false);
        // Dispatching events after abort must not invoke our detached listener
        target.dispatchEvent(new Event("seeked"));
        target.dispatchEvent(new Event("canplay"));
        expect(predicateCalls).toBe(1);
    });

    it("skips seekMediaElement when within 45ms tolerance and awaits seeked otherwise", async () => {
        const target = new EventTarget();
        let currentTime = 12.02;
        let seeking = false;
        Object.defineProperties(target, {
            readyState: { value: 4 },
            currentTime: {
                get() { return currentTime; },
                set(val: number) {
                    currentTime = val;
                    seeking = true;
                    queueMicrotask(() => {
                        seeking = false;
                        target.dispatchEvent(new Event("seeked"));
                    });
                },
            },
            seeking: { get() { return seeking; } },
        });
        const fakeEl = target as unknown as HTMLMediaElement;

        const ac = new AbortController();
        // Within 45ms -> instant no-op
        expect(await seekMediaElement(fakeEl, 12.04, { signal: ac.signal })).toBe(true);
        expect(currentTime).toBe(12.02);

        // Outside 45ms -> seeks and awaits seeked
        expect(await seekMediaElement(fakeEl, 37.5, { signal: ac.signal })).toBe(true);
        expect(currentTime).toBe(37.5);

        // Non-finite seek target returns false without mutating currentTime (P175)
        expect(await seekMediaElement(fakeEl, Number.NaN, { signal: ac.signal })).toBe(false);
        expect(await seekMediaElement(fakeEl, Number.POSITIVE_INFINITY, { signal: ac.signal })).toBe(false);
        expect(currentTime).toBe(37.5);
    });

    it("settles an in-flight seek immediately on seeked and re-seeks to the latest target without timing out", async () => {
        const target = new EventTarget();
        let currentTime = 10.0;
        let seeking = true;
        const writes: number[] = [];
        Object.defineProperties(target, {
            readyState: { value: 4 },
            currentTime: {
                get() { return currentTime; },
                set(val: number) {
                    writes.push(val);
                    currentTime = val;
                    seeking = true;
                    queueMicrotask(() => {
                        seeking = false;
                        target.dispatchEvent(new Event("seeked"));
                    });
                },
            },
            seeking: { get() { return seeking; } },
        });
        const fakeEl = target as unknown as HTMLMediaElement;
        const ac = new AbortController();

        const p = seekMediaElement(fakeEl, 24.5, { signal: ac.signal, timeoutMs: 2500 });
        // Finish the old in-flight seek at 10.0s on the next microtask
        queueMicrotask(() => {
            seeking = false;
            target.dispatchEvent(new Event("seeked"));
        });
        expect(await p).toBe(true);
        expect(writes).toEqual([24.5]);
        expect(currentTime).toBe(24.5);
    });

    it("settles clamped EOF seeks cleanly and returns false on error or missed timeout", async () => {
        const clampedEl = new EventTarget();
        let cTime = 0;
        let seeking = false;
        Object.defineProperties(clampedEl, {
            readyState: { value: 4 },
            duration: { value: 10 },
            error: { value: null },
            currentTime: {
                get() { return cTime; },
                set() {
                    cTime = 10;
                    seeking = true;
                    queueMicrotask(() => { seeking = false; clampedEl.dispatchEvent(new Event("seeked")); });
                },
            },
            seeking: { get() { return seeking; } },
        });
        expect(await seekMediaElement(clampedEl as unknown as HTMLMediaElement, 10.02, { signal: new AbortController().signal, toleranceSec: 0.045, timeoutMs: 250 })).toBe(true);

        const errEl = new EventTarget();
        Object.defineProperties(errEl, {
            readyState: { value: 4 },
            duration: { value: 10 },
            error: { value: { code: 4 } },
            currentTime: { get() { return 0; }, set() { queueMicrotask(() => errEl.dispatchEvent(new Event("error"))); } },
            seeking: { get() { return false; } },
        });
        expect(await seekMediaElement(errEl as unknown as HTMLMediaElement, 5, { signal: new AbortController().signal, timeoutMs: 250 })).toBe(false);
    });

    it("falls back to video.currentTime when rVFC reports a non-finite mediaTime (P175)", async () => {
        const target = new EventTarget();
        const fakeVideo = Object.assign(target, {
            paused: false,
            seeking: false,
            readyState: 4,
            currentTime: 14.25,
            requestVideoFrameCallback: (cb: VideoFrameRequestCallback) => {
                queueMicrotask(() => cb(0, { mediaTime: Number.NaN } as VideoFrameCallbackMetadata));
                return 7;
            },
            cancelVideoFrameCallback: () => {},
        }) as unknown as HTMLVideoElement;

        const ac = new AbortController();
        expect(await waitForNextVideoFrame(fakeVideo, { signal: ac.signal, timeoutMs: 200 })).toBe(14.25);
    });

    it("cancels requestVideoFrameCallback on AbortSignal abort and refuses blind launch when readyState < 3", async () => {
        const cancelledIds: number[] = [];
        const target = new EventTarget();
        const fakeVideo = Object.assign(target, {
            paused: false,
            seeking: false,
            readyState: 2,
            currentTime: 10.5,
            requestVideoFrameCallback: () => 42,
            cancelVideoFrameCallback: (id: number) => { cancelledIds.push(id); },
        }) as unknown as HTMLVideoElement;

        // Abort cancels rVFC handle 42 cleanly (eliminates ghost rVFC bug A3)
        const ac = new AbortController();
        const pAbort = waitForNextVideoFrame(fakeVideo, { signal: ac.signal, timeoutMs: 500 });
        ac.abort();
        expect(await pAbort).toBeNull();
        expect(cancelledIds).toEqual([42]);

        // Timeout with readyState < 3 returns null instead of blindly launching audio (eliminates bug A11)
        const ac2 = new AbortController();
        expect(await waitForNextVideoFrame(fakeVideo, { signal: ac2.signal, timeoutMs: 20 })).toBeNull();
    });

    it("aborts seekMediaElement cleanly and stops listening to subsequent seeked events", async () => {
        const target = new EventTarget();
        let currentTime = 0;
        let seeking = false;
        Object.defineProperties(target, {
            readyState: { value: 4 },
            duration: { value: 60 },
            currentTime: {
                get() { return currentTime; },
                set(v: number) { currentTime = v; seeking = true; },
            },
            seeking: { get() { return seeking; } },
        });
        const ac = new AbortController();
        const p = seekMediaElement(target as unknown as HTMLMediaElement, 25, { signal: ac.signal, timeoutMs: 5000 });
        ac.abort();
        expect(await p).toBe(false);
        seeking = false;
        target.dispatchEvent(new Event("seeked"));
        expect(currentTime).toBe(25);
    });

    it("R2-0: waits for async seeked event on idle seek AND coalesced re-seek without short-circuiting", async () => {
        const target = new EventTarget();
        let currentTime = 0;
        let seeking = false;
        const writes: number[] = [];
        let seekedListenersAtWrite = 0;
        const origAdd = target.addEventListener.bind(target);
        let activeSeekedCount = 0;
        target.addEventListener = (type, listener, options) => {
            if (type === "seeked") activeSeekedCount += 1;
            return origAdd(type, listener, options);
        };
        Object.defineProperties(target, {
            readyState: { value: 4 },
            duration: { value: 120 },
            currentTime: {
                get() { return currentTime; },
                set(v: number) {
                    writes.push(v);
                    seekedListenersAtWrite = activeSeekedCount;
                    currentTime = v;
                    seeking = true;
                    // Async macrotask mimics real browser decode completing AFTER microtasks
                    setTimeout(() => {
                        seeking = false;
                        target.dispatchEvent(new Event("seeked"));
                    }, 5);
                },
            },
            seeking: { get() { return seeking; } },
        });
        const ac = new AbortController();
        const ok = await seekMediaElement(target as unknown as HTMLMediaElement, 42, { signal: ac.signal, timeoutMs: 2000 });
        expect(ok).toBe(true);
        expect(writes).toEqual([42]);
        expect(seekedListenersAtWrite).toBeGreaterThan(0);

        // Coalesced re-seek: already seeking on attempt 0, must wait for attempt 1's async seeked too
        seeking = true;
        setTimeout(() => {
            seeking = false;
            target.dispatchEvent(new Event("seeked"));
        }, 5);
        const ok2 = await seekMediaElement(target as unknown as HTMLMediaElement, 88, { signal: ac.signal, timeoutMs: 2000 });
        expect(ok2).toBe(true);
        expect(writes).toEqual([42, 88]);
    });
});
