import {
    CROP_DETECT_VERSION,
    LONG_GOP_PROXY_THRESHOLD_SEC,
    type SourceFrameIndex,
    type SourceMediaInfo,
    type VideoDraft,
} from "@/types/news";
import { extractIngestMediaId, revokeBlobUrl } from "@/utils/idUtils";
import { inspectVideoBlob, type LocatedIsoBmffMoov } from "./clientMediaInspector";
import { canUseServerIngest } from "./serverCapabilities";

export interface SidecarHydrationDeps {
    draft: VideoDraft;
    hydratedUrl: string;
    savedBlob: Blob | undefined;
    pendingMigrationBlob: Blob | undefined;
    signal: AbortSignal;
    isCancelled: () => boolean;
    hasUserMutated: () => boolean;
    getLiveDraft: () => VideoDraft;
    fetchSourceFrameIndex: (url: string, signal: AbortSignal) => Promise<SourceFrameIndex | undefined>;
    patchDraftAtomically: (updater: (curr: VideoDraft) => VideoDraft, skipHistory?: boolean) => void;
    createCompanionAudio: (blob: Blob, moov?: LocatedIsoBmffMoov | null) => Promise<string | undefined>;
    replaceCompanionAudio: (nextUrl: string | undefined) => void;
    syncHistoryVideoClear: (clearedUrl: string) => void;
    syncHistorySceneMediaClear: (sceneId: string, clearedUrl: string) => void;
    shouldStartMigration: () => boolean;
    markMigrationStarted: () => void;
    ingestVideoBlob: (blob: Blob, name: string | undefined, opts: { preserveScenes: boolean; isBackgroundMigration: boolean }) => Promise<unknown>;
}

/** Lazily rehydrates IDB blob inspection, companion audio, frame index, waveform, cropdetect, proxy, and missing-cache self-healing. */
export function runVideoDraftSidecarHydration(deps: SidecarHydrationDeps): void {
    const {
        draft, hydratedUrl, savedBlob, pendingMigrationBlob, signal, isCancelled,
        hasUserMutated, getLiveDraft, fetchSourceFrameIndex, patchDraftAtomically, createCompanionAudio,
        replaceCompanionAudio, syncHistoryVideoClear, syncHistorySceneMediaClear,
        shouldStartMigration, markMigrationStarted, ingestVideoBlob,
    } = deps;

    const needsAudioRail = Boolean(savedBlob && hydratedUrl?.startsWith("blob:"));
    const needsInspection = Boolean(savedBlob && (!draft.sourceKeyframeTimes?.length || !draft.sourceMediaInfo));
    if (savedBlob && (needsAudioRail || needsInspection)) {
        void (async () => {
            const inspected = await inspectVideoBlob(savedBlob).catch(() => null);
            if (isCancelled()) return;
            if (needsInspection && inspected) {
                patchDraftAtomically((curr) => {
                    if (curr.videoUrl !== hydratedUrl) return curr;
                    return {
                        ...curr,
                        sourceFps: curr.sourceFps ?? inspected.mediaInfo.exactFps,
                        sourceKeyframeTimes: curr.sourceKeyframeTimes?.length
                            ? curr.sourceKeyframeTimes
                            : (inspected.keyframeTimes.length ? inspected.keyframeTimes : undefined),
                        sourceMediaInfo: curr.sourceMediaInfo ? { ...inspected.mediaInfo, ...curr.sourceMediaInfo } : inspected.mediaInfo,
                    };
                });
            }
            if (needsAudioRail && inspected?.mediaInfo.hasAudio !== false) {
                const audioUrl = await createCompanionAudio(savedBlob, inspected?.locatedMoov).catch(() => undefined);
                if (!audioUrl) return;
                if (isCancelled() || getLiveDraft().videoUrl !== hydratedUrl) { revokeBlobUrl(audioUrl); return; }
                replaceCompanionAudio(audioUrl);
            }
        })();
    }

    if (draft.sourceFrameLogUrl && !draft.sourceFrameIndex) {
        const frameUrl = draft.sourceFrameLogUrl;
        void fetchSourceFrameIndex(frameUrl, signal).then(async (idx) => {
            if (isCancelled() || !idx) return;
            patchDraftAtomically((curr) => (curr.sourceFrameLogUrl === frameUrl ? { ...curr, sourceFrameIndex: idx } : curr));
            if (!idx.audioPeaks?.length && draft.videoUrl?.startsWith("/api/video/ingest")) {
                const mediaId = extractIngestMediaId(draft.videoUrl);
                if (!mediaId) return;
                try {
                    const res = await fetch(`/api/video/ingest?waveform=${encodeURIComponent(mediaId)}`, { signal });
                    if (!res.ok || isCancelled()) return;
                    const body = await res.json() as { peaks?: number[] };
                    const peaks = Array.isArray(body.peaks) && body.peaks.length ? body.peaks : undefined;
                    if (!peaks) return;
                    patchDraftAtomically((curr) => (
                        curr.sourceFrameLogUrl === frameUrl && curr.sourceFrameIndex
                            ? { ...curr, sourceFrameIndex: { ...curr.sourceFrameIndex, audioPeaks: peaks } }
                            : curr
                    ));
                } catch { /* non-fatal waveform backfill */ }
            }
        }).catch(() => {});
    }

    if (draft.videoUrl?.startsWith("/api/video/ingest") && draft.sourceMediaInfo && draft.sourceMediaInfo.cropDetectVersion !== CROP_DETECT_VERSION && !draft.sourceMediaInfo.detectedCrop) {
        const mediaId = extractIngestMediaId(draft.videoUrl);
        if (mediaId) {
            void (async () => {
                try {
                    const res = await fetch(`/api/video/ingest?cropdetect=${encodeURIComponent(mediaId)}&v=${CROP_DETECT_VERSION}`, { signal });
                    if (!res.ok || isCancelled()) return;
                    const body = await res.json() as { detectedCrop?: SourceMediaInfo["detectedCrop"] | null };
                    if (isCancelled()) return;
                    patchDraftAtomically((curr) => {
                        if (curr.videoUrl !== hydratedUrl || !curr.sourceMediaInfo || curr.sourceMediaInfo.cropDetectVersion === CROP_DETECT_VERSION) return curr;
                        return {
                            ...curr,
                            sourceMediaInfo: {
                                ...curr.sourceMediaInfo,
                                cropDetectVersion: CROP_DETECT_VERSION,
                                detectedCrop: body.detectedCrop ?? undefined,
                            },
                        };
                    }, true);
                } catch { /* non-fatal lazy black-bar probe */ }
            })();
        }
    }

    if (draft.videoUrl?.startsWith("/api/video/ingest") && draft.sourceMediaInfo && (draft.sourceMediaInfo.maxGopSec ?? 0) > LONG_GOP_PROXY_THRESHOLD_SEC && !draft.sourceMediaInfo.hasPreviewProxy) {
        const mediaId = extractIngestMediaId(draft.videoUrl);
        if (mediaId) {
            void (async () => {
                try {
                    const res = await fetch(`/api/video/ingest?proxy=${encodeURIComponent(mediaId)}`, { signal });
                    if (!res.ok || isCancelled()) return;
                    const body = await res.json() as { hasPreviewProxy?: boolean };
                    if (isCancelled() || !body.hasPreviewProxy) return;
                    patchDraftAtomically((curr) => {
                        if (curr.videoUrl !== hydratedUrl || !curr.sourceMediaInfo || curr.sourceMediaInfo.hasPreviewProxy) return curr;
                        return {
                            ...curr,
                            sourceMediaInfo: { ...curr.sourceMediaInfo, hasPreviewProxy: true },
                        };
                    }, true);
                } catch { /* non-fatal lazy preview proxy backfill */ }
            })();
        }
    }

    if (draft.videoUrl?.startsWith("/api/video/ingest")) {
        const cachedUrl = draft.videoUrl;
        void fetch(cachedUrl, { method: "HEAD", signal }).then((res) => {
            if (isCancelled() || res.status !== 404 || getLiveDraft().videoUrl !== cachedUrl) return;
            patchDraftAtomically((curr) => (
                curr.videoUrl !== cachedUrl
                    ? curr
                    : {
                        ...curr, videoUrl: "", videoName: "",
                        sourceFrameLogUrl: undefined, sourceFrameIndex: undefined,
                        sourceMediaInfo: undefined, sourceFps: undefined, sourceKeyframeTimes: undefined,
                    }
            ), true);
            syncHistoryVideoClear(cachedUrl);
        }).catch(() => {});
    }

    for (const sc of draft.scenes || []) {
        if (!sc.mediaUrl?.startsWith("/api/video/ingest")) continue;
        const scId = sc.id;
        const scUrl = sc.mediaUrl;
        void fetch(scUrl, { method: "HEAD", signal }).then((res) => {
            if (isCancelled() || res.status !== 404) return;
            patchDraftAtomically((curr) => {
                const scenes = curr.scenes || [];
                if (!scenes.some((s) => s.id === scId && s.mediaUrl === scUrl)) return curr;
                return {
                    ...curr,
                    scenes: scenes.map((s) => {
                        if (s.id !== scId || s.mediaUrl !== scUrl) return s;
                        const copy = { ...s };
                        delete copy.mediaUrl;
                        return copy;
                    }),
                };
            }, true);
            syncHistorySceneMediaClear(scId, scUrl);
        }).catch(() => {});
    }

    if (pendingMigrationBlob && shouldStartMigration()) {
        void canUseServerIngest().then((canIngest) => {
            if (isCancelled() || hasUserMutated() || !canIngest || getLiveDraft().videoUrl !== hydratedUrl) return;
            markMigrationStarted();
            void ingestVideoBlob(pendingMigrationBlob, draft.videoName, { preserveScenes: true, isBackgroundMigration: true });
        });
    }
}
