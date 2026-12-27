import type { SourceFrameIndex, VideoDraft } from "@/types/news";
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

/** Hydrates server-cached `sourceFrameIndex` (which already includes `audioPeaks`) and self-heals 404 ingest URLs. */
export function runVideoDraftSidecarHydration(deps: SidecarHydrationDeps): void {
    const {
        draft, signal, getLiveDraft, fetchSourceFrameIndex,
        patchDraftAtomically, syncHistoryVideoClear, syncHistorySceneMediaClear,
    } = deps;

    if (draft.sourceFrameLogUrl && !draft.sourceFrameIndex) {
        const frameUrl = draft.sourceFrameLogUrl;
        void fetchSourceFrameIndex(frameUrl, signal).then((idx) => {
            if (signal.aborted || !idx) return;
            patchDraftAtomically((curr) => (curr.sourceFrameLogUrl === frameUrl ? { ...curr, sourceFrameIndex: idx } : curr));
        }).catch(() => {});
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
