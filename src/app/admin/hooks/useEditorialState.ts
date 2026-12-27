"use client";

import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import { createDefaultDraft, type Draft } from "@/types/carousel";
import { revokeBlobUrl } from "@/utils/idUtils";
import { get, set } from "idb-keyval";
import { useDebouncedIdbSave } from "./useDebouncedIdbSave";
import { useDraftHistory } from "./useDraftHistory";
import { STORAGE_KEYS } from "../utils/storageKeys";

/** Preserves full URLs (`<= 128` chars, including UUID `blob:` URLs on any domain) while bounding Base64 strings (`P99`). */
export const fingerprintImage = (img?: string): string =>
    !img ? "" : img.length <= 128 ? img : `${img.length}:${img.slice(0, 32)}:${img.slice(-32)}`;

/** Sanitizes a hydrated IndexedDB Carousel draft, stripping expired `blob:` URLs and corrupted fields (`P96`, `P119`). */
export const sanitizeHydratedDraft = (savedDraft: unknown, base: Draft = createDefaultDraft()): Draft => {
    if (!savedDraft || typeof savedDraft !== "object") return base;
    const draft: Draft = { ...base, ...(savedDraft as Partial<Draft>) };
    if (typeof draft.headline !== "string") draft.headline = base.headline;
    if (typeof draft.category !== "string") draft.category = base.category;
    if (draft.summary !== undefined && typeof draft.summary !== "string") draft.summary = base.summary;
    if (draft.sourceName !== undefined && typeof draft.sourceName !== "string") draft.sourceName = base.sourceName;
    if (draft.sourcePrefix !== undefined && typeof draft.sourcePrefix !== "string") draft.sourcePrefix = base.sourcePrefix;
    if (draft.image !== undefined && typeof draft.image !== "string") draft.image = base.image;
    draft.extraSlides = Array.isArray(draft.extraSlides)
        ? draft.extraSlides.filter((sl): sl is Draft["extraSlides"][number] => Boolean(sl && typeof sl === "object" && !Array.isArray(sl)))
        : [];
    if (draft.image?.startsWith("blob:")) {
        draft.image = "";
        draft.imageWidth = 0;
        draft.imageHeight = 0;
    }
    if (draft.slideAssets && typeof draft.slideAssets === "object") {
        const cleaned: NonNullable<Draft["slideAssets"]> = {};
        for (const [k, asset] of Object.entries(draft.slideAssets)) {
            if (!asset || typeof asset !== "object") continue;
            cleaned[Number(k)] = asset.image?.startsWith("blob:")
                ? { ...asset, image: "", imageWidth: 0, imageHeight: 0 }
                : asset;
        }
        draft.slideAssets = cleaned;
    } else {
        draft.slideAssets = undefined;
    }
    return draft;
};

/** Avoids serialising multi-megabyte Base64 images when comparing history snapshots. */
const getDraftFingerprint = (d: Draft): string =>
    JSON.stringify({
        ...d,
        image: fingerprintImage(d.image),
        slideAssets: d.slideAssets
            ? Object.fromEntries(
                  Object.entries(d.slideAssets)
                      .filter((entry): entry is [string, NonNullable<Draft["slideAssets"]>[number]] => Boolean(entry[1] && typeof entry[1] === "object"))
                      .map(([k, v]) => [k, { ...v, image: fingerprintImage(v.image) }])
              )
            : undefined,
    });

const collectCarouselBlobs = (drafts: Draft[]): Set<string> => {
    const seen = new Set<string>();
    for (const d of drafts) {
        if (d.image?.startsWith("blob:")) seen.add(d.image);
        if (d.slideAssets) {
            for (const asset of Object.values(d.slideAssets)) {
                if (asset?.image?.startsWith("blob:")) seen.add(asset.image);
            }
        }
    }
    return seen;
};

const loadInitialEditorialState = async (): Promise<{ draft: Draft; step: number }> => {
    let draft = createDefaultDraft();
    let step = 1;
    try {
        const [savedDraft, savedStep] = await Promise.all([
            get<Draft>(STORAGE_KEYS.ACTIVE_DRAFT),
            get<number>(STORAGE_KEYS.CURRENT_STEP),
        ]);
        draft = sanitizeHydratedDraft(savedDraft, draft);
        if (typeof savedStep === "number" && Number.isFinite(savedStep) && savedStep >= 1) {
            step = Math.trunc(savedStep);
        }
    } catch (err) {
        console.warn("EDITORIAL_HYDRATION_FAILED:", err);
    }
    return { draft, step };
};

/** Local-first state hook with undo/redo history and IndexedDB persistence for Carousel drafts. */
export const useEditorialState = () => {
    const [isMounted, setIsMounted] = useState(false);
    const [currentStep, setCurrentStep] = useState(1);
    const [activeDraft, setActiveDraft] = useState<Draft>(createDefaultDraft);
    const activeDraftRef = useRef(activeDraft);
    const currentStepRef = useRef(currentStep);
    const trackedBlobsRef = useRef(new Set<string>());
    const hasUserMutatedRef = useRef(false);
    const hasStepMutatedRef = useRef(false);
    const { scheduleSave: scheduleDraftSave, saveNow: saveDraftNow } = useDebouncedIdbSave<Draft>(STORAGE_KEYS.ACTIVE_DRAFT);

    const trackBlobsFrom = useCallback((draft: Draft) => {
        for (const url of collectCarouselBlobs([draft])) trackedBlobsRef.current.add(url);
    }, []);

    const pruneUnreferencedBlobs = useCallback((liveDrafts: Draft[]) => {
        const live = collectCarouselBlobs(liveDrafts);
        for (const url of trackedBlobsRef.current.difference(live)) {
            revokeBlobUrl(url);
            trackedBlobsRef.current.delete(url);
        }
    }, []);

    const areEqualDrafts = useCallback((a: Draft, b: Draft) => getDraftFingerprint(a) === getDraftFingerprint(b), []);
    const handleSnapshotsChange = useCallback((snapshots: Draft[]) => {
        pruneUnreferencedBlobs([...snapshots, activeDraftRef.current]);
    }, [pruneUnreferencedBlobs]);

    const history = useDraftHistory<Draft>({
        initialDraft: activeDraft,
        limit: 15,
        debounceMs: 1000,
        areEqual: areEqualDrafts,
        onSnapshotsChange: handleSnapshotsChange,
    });
    const { snapshotsRef, clearTimer, resetHistory, scheduleSnapshot, stepHistory } = history;

    const applyHydratedState = useEffectEvent((draft: Draft, step: number) => {
        if (!hasUserMutatedRef.current) {
            trackBlobsFrom(draft);
            activeDraftRef.current = draft;
            setActiveDraft(draft);
            resetHistory(draft);
        }
        if (!hasStepMutatedRef.current) { currentStepRef.current = step; setCurrentStep(step); }
        setIsMounted(true);
    });

    useEffect(() => {
        let cancelled = false;
        void loadInitialEditorialState().then(({ draft, step }) => {
            if (!cancelled) applyHydratedState(draft, step);
        });
        return () => { cancelled = true; };
    }, []);

    const revokeAllTrackedBlobs = useCallback(() => {
        for (const url of collectCarouselBlobs([...snapshotsRef.current, activeDraftRef.current])) trackedBlobsRef.current.add(url);
        trackedBlobsRef.current.forEach((url) => revokeBlobUrl(url));
        trackedBlobsRef.current.clear();
    }, [snapshotsRef]);

    useEffect(() => () => {
        clearTimer();
        revokeAllTrackedBlobs();
    }, [clearTimer, revokeAllTrackedBlobs]);

    const updateDraft = (newDraft: Draft) => {
        hasUserMutatedRef.current = true;
        trackBlobsFrom(newDraft);
        activeDraftRef.current = newDraft;
        setActiveDraft(newDraft);
        scheduleDraftSave(newDraft);
        scheduleSnapshot(newDraft);
    };

    const runStepHistory = async (delta: -1 | 1) => {
        const targetDraft = stepHistory(delta, activeDraftRef.current);
        if (!targetDraft) return;
        hasUserMutatedRef.current = true;
        activeDraftRef.current = targetDraft;
        setActiveDraft(targetDraft);
        pruneUnreferencedBlobs([...snapshotsRef.current, targetDraft]);
        await saveDraftNow(targetDraft);
    };

    const undo = () => runStepHistory(-1);
    const redo = () => runStepHistory(1);

    const updateStep = async (step: number) => {
        const safeStep = Number.isFinite(step) ? Math.max(1, Math.trunc(step)) : 1;
        hasStepMutatedRef.current = true;
        if (safeStep === currentStepRef.current) return;
        currentStepRef.current = safeStep;
        setCurrentStep(safeStep);
        try { await set(STORAGE_KEYS.CURRENT_STEP, safeStep); }
        catch (err) { console.warn("IDB_STEP_SAVE_FAILED:", err); }
    };

    const resetState = async () => {
        hasUserMutatedRef.current = true;
        hasStepMutatedRef.current = true;
        revokeAllTrackedBlobs();
        const defaultDraft = createDefaultDraft();
        activeDraftRef.current = defaultDraft;
        setActiveDraft(defaultDraft);
        resetHistory(defaultDraft);
        await saveDraftNow(defaultDraft);
        await updateStep(1);
    };

    return {
        isMounted,
        currentStep,
        setCurrentStep: updateStep,
        activeDraft,
        updateDraft,
        resetState,
        undo,
        redo,
        canUndo: history.canUndo,
        canRedo: history.canRedo,
    };
};
