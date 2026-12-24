export interface LivePlaybackFrame {
    time: number;
    zoom?: number;
    posX?: number;
    posY?: number;
    panY?: number;
    isLetterbox?: boolean;
}

type LivePlaybackListener = (frame: Readonly<LivePlaybackFrame>) => void;

export interface LivePlaybackClock {
    emit: (time: number, zoom?: number, posX?: number, posY?: number, isLetterbox?: boolean, panY?: number) => void;
    /** Updates the latest playback timestamp without dispatching subscriber notifications. */
    setTime: (time: number) => void;
    subscribe: (listener: LivePlaybackListener) => () => void;
    getTime: () => number;
    getFrame: () => Readonly<LivePlaybackFrame>;
}

/**
 * Zero-allocation 120Hz/144Hz playback pub/sub channel bridging `useSmoothFramingLoop`
 * directly to scrubber playheads, timecode readouts, and framing telemetry without React re-renders.
 */
export const createLivePlaybackClock = (initialTime = 0): LivePlaybackClock => {
    const listeners = new Set<LivePlaybackListener>();
    const frame: LivePlaybackFrame = { time: Number.isFinite(initialTime) ? initialTime : 0 };

    return {
        emit(time, zoom, posX, posY, isLetterbox, panY) {
            if (!Number.isFinite(time)) return;
            frame.time = Math.max(0, time);
            frame.zoom = zoom;
            frame.posX = posX;
            frame.posY = posY;
            frame.panY = panY;
            frame.isLetterbox = isLetterbox;
            for (const fn of listeners) fn(frame);
        },
        setTime(time) {
            if (!Number.isFinite(time)) return;
            frame.time = Math.max(0, time);
            frame.zoom = undefined;
            frame.posX = undefined;
            frame.posY = undefined;
            frame.panY = undefined;
            frame.isLetterbox = undefined;
        },
        subscribe(listener) {
            listeners.add(listener);
            return () => { listeners.delete(listener); };
        },
        getTime() {
            return frame.time;
        },
        getFrame() {
            return frame;
        },
    };
};
