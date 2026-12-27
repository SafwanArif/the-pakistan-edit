import {
    CROP_DETECT_VERSION,
    LONG_GOP_PROXY_THRESHOLD_SEC,
    type SourceFrameIndex,
    type SourceMediaInfo,
    type VideoDraft,
} from "@/types/news";
import { extractIngestMediaId } from "@/utils/idUtils";
import { clearMasterMediaFields, stripSceneMediaUrl } from "./videoIngestHelpers";

interface SidecarHydrationDeps {
    draft: VideoDraft;
    hydratedUrl: string;
    signal: AbortSignal;
    getLiveDraft: () => VideoDraft;
    fetchSourceFrameIndex: (url: string, signal: AbortSignal) => Promise<SourceFrameIndex | undefined>;
    patchDraftAtomically: (updater: (curr: VideoDraft) => VideoDraft, persist?: boolean) => void;
    syncHistoryVideoClear: (clearedUrl: string) => void;
    syncHistorySceneMediaClear: (sceneId: string, clearedUrl: string) => void;
}

/** Lazily backfills server-cached frame index, waveform, cropdetect, preview proxy, and self-heals 404 ingest URLs. */
export function runVideoDraftSidecarHydration(deps: SidecarHydrationDeps): void {
    const {
        draft, hydratedUrl, signal, getLiveDraft, fetchSourceFrameIndex,
        patchDraftAtomically, syncHistoryVideoClear, syncHistorySceneMediaClear,
    } = deps;

    if (draft.sourceFrameLogUrl && !draft.sourceFrameIndex) {
        const frameUrl = draft.sourceFrameLogUrl;
        void fetchSourceFrameIndex(frameUrl, signal).then(async (idx) => {
            if (signal.aborted || !idx) return;
            patchDraftAtomically((curr) => (curr.sourceFrameLogUrl === frameUrl ? { ...curr, sourceFrameIndex: idx } : curr));
            if (!idx.audioPeaks?.length && draft.videoUrl?.startsWith("/api/video/ingest")) {
                const mediaId = extractIngestMediaId(draft.videoUrl);
                if (!mediaId) return;
                try {
                    const res = await fetch(`/api/video/ingest?waveform=${encodeURIComponent(mediaId)}`, { signal });
                    if (!res.ok || signal.aborted) return;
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
                    if (!res.ok || signal.aborted) return;
                    const body = await res.json() as { detectedCrop?: SourceMediaInfo["detectedCrop"] | null };
                    if (signal.aborted) return;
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
                    if (!res.ok || signal.aborted) return;
                    const body = await res.json() as { hasPreviewProxy?: boolean };
                    if (signal.aborted || !body.hasPreviewProxy) return;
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
            if (signal.aborted || res.status !== 404 || getLiveDraft().videoUrl !== cachedUrl) return;
            patchDraftAtomically((curr) => (
                curr.videoUrl !== cachedUrl ? curr : clearMasterMediaFields(curr, { clearName: true })
            ), true);
            syncHistoryVideoClear(cachedUrl);
        }).catch(() => {});
    }

    for (const sc of draft.scenes || []) {
        if (!sc.mediaUrl?.startsWith("/api/video/ingest")) continue;
        const scId = sc.id;
        const scUrl = sc.mediaUrl;
        void fetch(scUrl, { method: "HEAD", signal }).then((res) => {
            if (signal.aborted || res.status !== 404) return;
            patchDraftAtomically((curr) => {
                const scenes = curr.scenes || [];
                if (!scenes.some((s) => s.id === scId && s.mediaUrl === scUrl)) return curr;
                return {
                    ...curr,
                    scenes: scenes.map((s) => (s.id !== scId || s.mediaUrl !== scUrl ? s : stripSceneMediaUrl(s))),
                };
            }, true);
            syncHistorySceneMediaClear(scId, scUrl);
        }).catch(() => {});
    }
}
