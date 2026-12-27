"use client";

import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { set } from "idb-keyval";
import { generateShortId } from "@/utils/idUtils";

const writeIdbEntry = async <T,>(
    key: string,
    value: T,
    transform: ((val: T) => T) | undefined,
    channel: BroadcastChannel | null,
    senderId: string,
    onSaveError?: (err: unknown) => void
): Promise<void> => {
    try {
        const payload = transform ? transform(value) : value;
        await set(key, payload);
        channel?.postMessage({ type: "saved", key, senderId });
    } catch (err) {
        console.warn("IDB_SAVE_FAILED:", key, err);
        onSaveError?.(err);
    }
};

interface DebouncedIdbSaveOptions {
    delayMs?: number;
    onSaveError?: (err: unknown) => void;
    onRemoteSave?: () => void;
}

/**
 * Serialized, debounced IndexedDB persistence helper that flushes pending writes on
 * `pagehide`, mobile `visibilitychange` (`hidden`), and hook unmount, while guarding
 * stale background-tab overwrites via `BroadcastChannel("tpe-idb-sync")`.
 */
export const useDebouncedIdbSave = <T,>(
    key: string,
    transform?: (value: T) => T,
    delayOrOptions: number | DebouncedIdbSaveOptions = 400
) => {
    const opts: DebouncedIdbSaveOptions = typeof delayOrOptions === "number" ? { delayMs: delayOrOptions } : delayOrOptions;
    const [senderId] = useState(() => (
        typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
            ? crypto.randomUUID()
            : generateShortId()
    ));
    const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const pendingRef = useRef<T | null>(null);
    const hasPendingRef = useRef(false);
    const isSupersededByRemoteRef = useRef(false);
    const writeGenRef = useRef(0);
    const channelRef = useRef<BroadcastChannel | null>(null);
    const transformRef = useRef(transform);
    const onSaveErrorRef = useRef(opts.onSaveError);
    const writeQueueRef = useRef<Promise<void>>(Promise.resolve());
    const safeDelay = Number.isFinite(opts.delayMs) && (opts.delayMs ?? 400) >= 0 ? (opts.delayMs ?? 400) : 400;

    useLayoutEffect(() => {
        transformRef.current = transform;
        onSaveErrorRef.current = opts.onSaveError;
    }, [transform, opts.onSaveError]);

    const persist = (value: T): Promise<void> => {
        const gen = writeGenRef.current;
        const run = async () => {
            if (gen !== writeGenRef.current || isSupersededByRemoteRef.current) return;
            await writeIdbEntry(key, value, transformRef.current, channelRef.current, senderId, onSaveErrorRef.current);
        };
        const next = writeQueueRef.current.then(run, run);
        writeQueueRef.current = next;
        return next;
    };

    const cancel = () => {
        if (timerRef.current) {
            clearTimeout(timerRef.current);
            timerRef.current = null;
        }
        hasPendingRef.current = false;
        pendingRef.current = null;
    };

    const flush = () => {
        if (!hasPendingRef.current || isSupersededByRemoteRef.current) return;
        const latest = pendingRef.current as T;
        cancel();
        void persist(latest);
    };

    const scheduleSave = (value: T) => {
        isSupersededByRemoteRef.current = false;
        pendingRef.current = value;
        hasPendingRef.current = true;
        if (timerRef.current) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(flush, safeDelay);
    };

    const saveNow = async (value: T) => {
        isSupersededByRemoteRef.current = false;
        cancel();
        await persist(value);
    };

    const onFlush = useEffectEvent(flush);
    const onRemoteSync = useEffectEvent((remoteKey: string, remoteSender: string) => {
        if (remoteKey !== key || remoteSender === senderId) return;
        if (document.visibilityState === "hidden" || !hasPendingRef.current) {
            writeGenRef.current += 1;
            isSupersededByRemoteRef.current = true;
            cancel();
            opts.onRemoteSave?.();
        }
    });

    useEffect(() => {
        const ac = new AbortController();
        const channel = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel("tpe-idb-sync") : null;
        channelRef.current = channel;
        if (channel) {
            channel.addEventListener("message", (evt: MessageEvent<{ type?: string; key?: string; senderId?: string }>) => {
                if (evt.data?.type === "saved" && evt.data.key && evt.data.senderId) {
                    onRemoteSync(evt.data.key, evt.data.senderId);
                }
            }, { signal: ac.signal });
        }
        const onVisibility = () => {
            if (document.visibilityState === "hidden") onFlush();
        };
        window.addEventListener("pagehide", onFlush, { signal: ac.signal });
        document.addEventListener("visibilitychange", onVisibility, { signal: ac.signal });
        return () => {
            ac.abort();
            onFlush();
            void writeQueueRef.current.finally(() => {
                channel?.close();
                if (channelRef.current === channel) channelRef.current = null;
            });
        };
    }, [key]);

    return { scheduleSave, saveNow, cancel };
};
