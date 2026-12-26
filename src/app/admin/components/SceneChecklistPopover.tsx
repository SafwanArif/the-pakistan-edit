"use client";

import React, { useEffect, useState } from "react";
import { DEFAULT_OUTRO_CTA, type FadePresetMode, type TimelineScene, type VideoDraft, resolveSceneFade, isSharedReHookScene, getVideoHeadingPreset, getDefaultVideoFraming, timelineTimeToMediaTime } from "@/types/news";
import { resolveEffectiveSceneMedia } from "@/utils/sceneTimeline";
import { resolveSceneSubtitleOwner } from "@/utils/subtitleTimeline";
import { PowerIcon } from "@/components/icons/TPEIcons";
import { detectFaceInHookWindow, getCachedFaceScan } from "../utils/autoTrackSubject";
import { evaluateOcrCopyRules, evaluateOutroCopyRules, formatOutroTagBar, OCR_SUBTITLE_MAX_CHARS, OCR_SUBTITLE_MAX_LINES, OCR_TITLE_MAX_CHARS, OCR_TITLE_MAX_LINES, OUTRO_MAX_PARAGRAPHS, OUTRO_P1_RANGE, OUTRO_P2_RANGE, OUTRO_P3_RANGE, OUTRO_TAG_COUNT, replacePakistanWithFlag } from "../utils/textUtils";
import { ChecklistRow } from "./ChecklistRow";

interface FadePresetControlProps {
    sceneIdx: number;
    fadeInEnabled: boolean;
    fadeInPreset: FadePresetMode;
    fadeInDuration: number;
    fadeOutEnabled: boolean;
    fadeOutPreset: FadePresetMode;
    fadeOutDuration: number;
    defaultSide?: 'in' | 'out';
    inHint?: string;
    outHint?: string;
    isCardActive?: boolean;
    onUpdate: (sceneIdx: number, patch: Partial<TimelineScene>) => void;
}

const FADE_PRESETS: { id: FadePresetMode; label: string; title: string }[] = [
    { id: 'auto', label: 'AUTO', title: 'Boundary-aware default (Micro-Dip on Anchored Hook, Editorial Dip on Story/Angles)' },
    { id: 'micro', label: 'MICRO', title: '4–5 frame subliminal B-roll / pattern-interrupt dip (0.06s / 0.08s)' },
    { id: 'editorial', label: 'EDIT', title: 'Asymmetric 0.30s editorial act-break dip (0.12s / 0.18s)' },
];

const IMAGE_URL_RE = /^data:image\/|\.(?:png|jpe?g|webp|avif|gif)(?:[?#]|$)/i;

export const FadePresetControl: React.FC<FadePresetControlProps> = ({
    sceneIdx, fadeInEnabled, fadeInPreset, fadeInDuration, fadeOutEnabled, fadeOutPreset, fadeOutDuration, defaultSide = 'out', inHint, outHint, isCardActive = false, onUpdate,
}) => {
    const [side, setSide] = useState<'in' | 'out'>(defaultSide);
    const isIn = side === 'in';
    const enabled = isIn ? fadeInEnabled : fadeOutEnabled;
    const activePreset = isIn ? fadeInPreset : fadeOutPreset;
    const duration = isIn ? fadeInDuration : fadeOutDuration;
    const activeHint = isIn ? inHint : outHint;

    const sideOptions = [
        { id: 'in' as const, label: 'IN', selected: isIn, on: fadeInEnabled, title: `Fade In from black (${fadeInEnabled ? 'ON' : 'OFF'})` },
        { id: 'out' as const, label: 'OUT', selected: !isIn, on: fadeOutEnabled, title: `Fade Out to black (${fadeOutEnabled ? 'ON' : 'OFF'})` },
    ];

    return (
        <div
            title="2026–2027 Fade Presets (or OFF for 0.00s hard cut)"
            className="tpe-dashed-card"
            data-elevated={enabled}
            data-active={isCardActive}
        >
            <div className="tpe-row-between tpe-fade-header">
                <div className="tpe-flex-row tpe-fade-head-left">
                    <span className="tpe-kicker tpe-fade-title" data-tone="accent">🌑 FADE</span>
                    <div className="tpe-mode-cluster tpe-fade-side-cluster" role="group" aria-label="Fade side">
                        {sideOptions.map((opt) => (
                            <button
                                key={opt.id}
                                type="button"
                                aria-pressed={opt.selected}
                                onClick={() => setSide(opt.id)}
                                className="tpe-mode-btn tpe-fade-side-btn"
                                data-active={opt.selected}
                                title={opt.title}
                            >
                                {opt.label}
                                <span aria-hidden="true" className="tpe-fade-dot" data-on={opt.on} data-selected={opt.selected} />
                            </button>
                        ))}
                    </div>
                </div>
                <button
                    type="button"
                    aria-pressed={enabled}
                    aria-label={enabled ? "Fade Active (click to Hard Cut 0.00s)" : "Hard Cut 0.00s (click to enable Fade)"}
                    className="tpe-asset-btn tpe-icon-btn"
                    data-size="xs"
                    data-active={enabled}
                    onClick={() => onUpdate(sceneIdx, isIn ? { fadeIn: !fadeInEnabled } : { fadeOut: !fadeOutEnabled })}
                    title={enabled ? "Fade Active (click to Hard Cut 0.00s)" : "Hard Cut 0.00s (click to enable Fade)"}
                >
                    <PowerIcon />
                </button>
            </div>
            {enabled ? (
                <div className="tpe-mode-cluster tpe-fade-presets">
                    {FADE_PRESETS.map((p) => (
                        <button
                            key={p.id}
                            type="button"
                            aria-pressed={activePreset === p.id}
                            onClick={() => {
                                if (activePreset !== p.id) onUpdate(sceneIdx, isIn ? { fadeInPreset: p.id } : { fadeOutPreset: p.id });
                            }}
                            className="tpe-mode-btn tpe-fade-preset-btn"
                            data-active={activePreset === p.id}
                            title={p.title}
                        >
                            {p.label}
                        </button>
                    ))}
                </div>
            ) : (
                <span className="tpe-hint" data-italic="true">Hard cut (0.00s)</span>
            )}
            <div className="tpe-flex-row tpe-hint tpe-fade-footer">
                {activeHint ? <span>{activeHint}:</span> : <span>Duration:</span>}
                <strong className="tpe-tabular-nums">{enabled ? `${duration.toFixed(2)}s` : '0.00s'}</strong>
            </div>
        </div>
    );
};

interface SceneChecklistPopoverProps {
    sceneMode: 'hook' | 'rehook' | 'setup';
    scene: TimelineScene;
    draft: VideoDraft;
    sceneBounds?: { start: number; end: number };
    onUpdateScene: (patch: Partial<TimelineScene>) => void;
}

interface SceneCheckItem {
    id: string;
    ok: boolean;
    label: string;
    fix?: () => void;
    fixLabel?: string;
}

/** Pure selector computing retention checklist items for Hook, Re-Hook, or Story scenes. */
export function getSceneCheckItems(
    sceneMode: 'hook' | 'rehook' | 'setup',
    scene: TimelineScene,
    draft: VideoDraft,
    options?: {
        sceneBounds?: { start: number; end: number };
        faceDetected?: boolean | null;
        onUpdateScene?: (patch: Partial<TimelineScene>) => void;
    }
): SceneCheckItem[] {
    if (scene.hidden) return [];
    const titleStr = (scene.title || '').trim();
    const subStr = (scene.subtitle || '').trim();
    const titleWords = titleStr.split(/\s+/).filter(Boolean).length;
    const subWords = subStr.split(/\s+/).filter(Boolean).length;
    const effMedia = resolveEffectiveSceneMedia(draft.scenes, scene);
    const subOwner = resolveSceneSubtitleOwner(draft.scenes, scene);
    const hookSrc = effMedia.mediaUrl || draft.videoUrl || '';
    const hookStart = scene.clipStartOffset ?? 0;
    const update = options?.onUpdateScene;

    if (sceneMode === 'hook') {
        const hasAnchorReHook = isSharedReHookScene(draft.scenes, 1);
        const hasMotionOrCut = hasAnchorReHook || (draft.keyframes || []).some(k => k.time <= 5) || getDefaultVideoFraming(draft, draft.aspectRatio).zoom !== (draft.aspectRatio === '4:5' ? 0 : 100);
        const isImageHook = (!effMedia.linkedScene && scene.mediaType === 'image') || IMAGE_URL_RE.test(hookSrc);
        const faceDone = typeof options?.faceDetected === 'boolean';
        const faceLabel = !hookSrc
            ? '0.5s face / eye-contact trigger (no video)'
            : isImageHook
                ? '0.5s face / eye-contact trigger (photo hook — verify visually)'
                : faceDone
                    ? (options?.faceDetected ? '0.5s face / eye-contact trigger detected' : 'No face in first 0.5s (higher scroll-past risk)')
                    : 'Scanning first 0.5s for face...';
        const ocr = evaluateOcrCopyRules(titleStr, subStr);
        const titleLead = ocr.titleVisible.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, '').split(/\s+/).slice(0, 3).join(' ');
        const subLead = ocr.subVisible.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, '').split(/\s+/).slice(0, 3).join(' ');
        const nonRedundant = Boolean(titleLead && subLead && titleLead !== subLead);
        const resolvedHookFade = resolveSceneFade(draft.scenes || [], 0);
        const highlightTokens = (titleStr.match(/(==|~~|\^\^|&&|\*\*)[\s\S]+?\1/g) || []).length;
        const cleanEmphasis = highlightTokens >= 1 && highlightTokens <= 3;

        return [
            { id: "hook-dur", ok: scene.duration >= 3 && scene.duration <= 5, label: `3–5s scroll-stop gate (${scene.duration}s)`, fix: update ? () => update({ duration: 4 }) : undefined, fixLabel: 'Set 4s' },
            { id: "hook-face", ok: faceDone ? Boolean(options?.faceDetected) : false, label: faceLabel },
            { id: "hook-title-chars", ok: ocr.titleLengthOk, label: `Title OCR length (${ocr.titleChars}/${OCR_TITLE_MAX_CHARS} chars · ${ocr.titleLineCount}/${OCR_TITLE_MAX_LINES} lines)` },
            { id: "hook-title-structure", ok: ocr.titleStructureOk, label: ocr.titleStructureHint },
            { id: "hook-title-anchor", ok: ocr.titleHasAnchor, label: ocr.titleHasAnchor ? 'Concrete number/anchor in Title' : 'Add concrete number/anchor ($500, $13B, 72)' },
            { id: "hook-sub-chars", ok: ocr.subLengthOk, label: `Subheading OCR length (${ocr.subChars}/${OCR_SUBTITLE_MAX_CHARS} chars · ${ocr.subLineCount}/${OCR_SUBTITLE_MAX_LINES} lines)` },
            ...(ocr.hasLongPakistanWord ? [{
                id: "hook-sub-flag",
                ok: false,
                label: 'Replace "Pakistan(i)" with 🇵🇰 in subheading',
                fix: update ? () => update({ subtitle: replacePakistanWithFlag(scene.subtitle || '') }) : undefined,
                fixLabel: 'Use 🇵🇰',
            }] : []),
            { id: "hook-non-redundant", ok: nonRedundant, label: 'Headline (hook) & deck (context) are non-redundant' },
            { id: "hook-emphasis", ok: cleanEmphasis, label: highlightTokens > 3 ? `Over-highlighted (${highlightTokens} spans — keep ≤ 3)` : 'Selective focal emphasis (1–3 highlighted spans)' },
            { id: "hook-pattern-interrupt", ok: hasMotionOrCut, label: 'Pattern interrupt in 5s (Re-Hook cut or camera beat)' },
            { id: "hook-audio", ok: !draft.isMuted && (draft.volume ?? 1) > 0, label: 'Native voice / room audio active (> 0%)' },
            { id: "hook-fade-out", ok: resolvedHookFade.outEnabled && (hasAnchorReHook ? resolvedHookFade.outMode === 'micro' : resolvedHookFade.outMode === 'editorial'), label: hasAnchorReHook ? `Micro-dip exit (${resolvedHookFade.rawOutDur.toFixed(2)}s — Anchored Hook)` : `Editorial exit dip (${resolvedHookFade.rawOutDur.toFixed(2)}s)`, fix: update ? () => update({ fadeOut: true, fadeOutPreset: 'auto' }) : undefined, fixLabel: 'Set Auto' },
            { id: "hook-heading-preset", ok: draft.aspectRatio !== '9:16' || getVideoHeadingPreset(draft, '9:16') !== 'center', label: draft.aspectRatio === '9:16' && getVideoHeadingPreset(draft, '9:16') === 'center' ? 'Optical Center: verify headline clears speaker eyes' : 'Headline placement clears TikTok native UI' },
        ];
    }

    if (sceneMode === 'rehook') {
        const isAnchored = scene.shareHookText !== false;
        const hook0 = draft.scenes?.[0];
        const hook0Media = resolveEffectiveSceneMedia(draft.scenes, hook0);
        const hook1Offset = hook0?.clipStartOffset ?? 0;
        const rehookMediaStart = subOwner ? hookStart : timelineTimeToMediaTime(draft, hook0?.hidden ? 0 : (hook0?.duration ?? 0));
        const hasVisualShift = (effMedia.mediaUrl ?? "") !== (hook0Media.mediaUrl ?? "") || rehookMediaStart !== hook1Offset;
        const resolved = resolveSceneFade(draft.scenes || [], 1);

        return [
            { id: "rehook-dur", ok: scene.duration >= 2 && scene.duration <= 5, label: `2–5s pattern-interrupt beat (${scene.duration}s)`, fix: update ? () => update({ duration: 4 }) : undefined, fixLabel: 'Set 4s' },
            { id: "rehook-shift", ok: hasVisualShift, label: hasVisualShift ? 'Visual cut / angle shift from Hook 01' : 'Set Re-Hook in-point or custom clip (mirrors Hook 01)' },
            { id: "rehook-anchor", ok: isAnchored || (titleWords > 0 && titleWords <= 8), label: isAnchored ? 'Anchor Hook locked (zero headline flash)' : `Un-anchored headline concise (${titleWords}/8 words)`, fix: isAnchored || !update ? undefined : () => update({ shareHookText: true }), fixLabel: 'Lock' },
            { id: "rehook-fade-in", ok: resolved.inEnabled && (isAnchored ? resolved.inMode === 'micro' : resolved.inMode === 'editorial'), label: isAnchored ? `Micro-dip entry (${resolved.rawInDur.toFixed(2)}s — Anchored)` : `Editorial entry dip (${resolved.rawInDur.toFixed(2)}s)`, fix: update ? () => update({ fadeIn: true, fadeInPreset: 'auto' }) : undefined, fixLabel: 'Set Auto' },
            { id: "rehook-fade-out", ok: resolved.outEnabled && resolved.outMode === 'editorial', label: `Editorial exit to Story (${resolved.rawOutDur.toFixed(2)}s)`, fix: update ? () => update({ fadeOut: true, fadeOutPreset: 'auto' }) : undefined, fixLabel: 'Set Auto' },
        ];
    }

    const sceneBounds = options?.sceneBounds;
    const hasStoryBeat = Boolean(scene.mediaUrl) || Boolean(sceneBounds && (draft.keyframes || []).some(k => k.time > sceneBounds.start && k.time < sceneBounds.end));
    return [
        { id: "story-title-words", ok: titleWords > 0 && titleWords <= 10, label: `Concise Story headline (${titleWords}/10 words)` },
        { id: "story-sub-words", ok: subWords >= 8 && subWords <= 24, label: `Context subheading depth (${subWords}/8–24 words)` },
        { id: "story-dur", ok: scene.duration >= 12 && scene.duration <= 30, label: `Golden attention pacing (${scene.duration}s / 12–30s)`, fix: update ? () => update({ duration: 24 }) : undefined, fixLabel: 'Set 24s' },
        { id: "story-fade-in", ok: scene.fadeIn !== false, label: 'Story fade-in from Hook enabled', fix: update ? () => update({ fadeIn: true }) : undefined, fixLabel: 'Enable' },
        { id: "story-trim", ok: Boolean((scene.clipStartOffset !== undefined && scene.clipStartOffset > 0) || scene.mediaUrl), label: 'Story clip start trimmed / custom media' },
        { id: "story-beat", ok: hasStoryBeat, label: 'Visual refresh / camera beat inside Story' },
    ];
}

/** Pure selector computing editorial payoff & OCR S-SEO Tag Bar checks for the Outro card. */
export function getOutroCheckItems(
    draft: VideoDraft,
    options?: {
        onUpdateOutro?: (patch: Partial<Pick<VideoDraft, "outroFiledUnder" | "outroCta">>) => void;
    }
): SceneCheckItem[] {
    const ev = evaluateOutroCopyRules(draft.outroCta, draft.outroFiledUnder, DEFAULT_OUTRO_CTA);
    const hasCreditedSource = Boolean(draft.sourceName?.trim() || draft.creditName?.trim() || draft.outroKicker?.trim());
    const update = options?.onUpdateOutro;
    const formattedTagBar = ev.tagCount > 0 ? formatOutroTagBar(draft.outroFiledUnder || "") : "";

    return [
        {
            id: "outro-para-count",
            ok: ev.paragraphCountOk,
            label: ev.isDefaultPlaceholder
                ? "Write custom 3-paragraph Outro statement"
                : ev.paragraphCount > OUTRO_MAX_PARAGRAPHS
                    ? `Too many paragraphs (${ev.paragraphCount}/${OUTRO_MAX_PARAGRAPHS} max)`
                    : `Editorial statement (${ev.paragraphCount}/${OUTRO_MAX_PARAGRAPHS} centred paragraphs)`,
        },
        {
            id: "outro-p1",
            ok: ev.p1Ok,
            label: ev.p1Chars > 0
                ? `P1 Anchor: ${ev.p1Chars}c (target ${OUTRO_P1_RANGE.min}–${OUTRO_P1_RANGE.max}c)`
                : `P1 Anchor: missing (${OUTRO_P1_RANGE.min}–${OUTRO_P1_RANGE.max}c · subject & milestone)`,
        },
        {
            id: "outro-p2",
            ok: ev.p2Ok,
            label: ev.p2Chars > 0
                ? `P2 Breakthrough: ${ev.p2Chars}c (target ${OUTRO_P2_RANGE.min}–${OUTRO_P2_RANGE.max}c)`
                : `P2 Breakthrough: missing (${OUTRO_P2_RANGE.min}–${OUTRO_P2_RANGE.max}c · turning point)`,
        },
        {
            id: "outro-p3",
            ok: ev.p3Ok,
            label: ev.p3Chars > 0
                ? `P3 Scale / Legacy: ${ev.p3Chars}c (target ${OUTRO_P3_RANGE.min}–${OUTRO_P3_RANGE.max}c)`
                : `P3 Scale / Legacy: missing (${OUTRO_P3_RANGE.min}–${OUTRO_P3_RANGE.max}c · global impact)`,
        },
        {
            id: "outro-source-grounded",
            ok: hasCreditedSource,
            label: hasCreditedSource
                ? "Credited source set (keep 100% source-grounded · angle-only)"
                : "Add credited SOURCE / KICKER (100% source-grounded · no outside trivia)",
        },
        {
            id: "outro-tag-count",
            ok: ev.tagCountOk && !ev.tagNeedsBulletSpacingFix,
            label: `Tag Bar: 4 entities via " • " (${ev.tagCount}/${OUTRO_TAG_COUNT})`,
            fix: ev.tagCount === OUTRO_TAG_COUNT && ev.tagNeedsBulletSpacingFix && update
                ? () => update({ outroFiledUnder: formattedTagBar })
                : undefined,
            fixLabel: "Format",
        },
        {
            id: "outro-tag-caps",
            ok: ev.tagAllCapsOk,
            label: ev.tagAllCapsOk ? "Tag Bar: ALL CAPS format" : "Tag Bar must be ALL CAPS",
            fix: ev.tagCount > 0 && !ev.tagAllCapsOk && update
                ? () => update({ outroFiledUnder: formattedTagBar })
                : undefined,
            fixLabel: "ALL CAPS",
        },
        {
            id: "outro-tag-no-pk",
            ok: ev.tagNoPakistanOk,
            label: ev.tagHasPakistanWord
                ? 'Remove "PAKISTAN(I)" from Tag Bar (logo + handle index it)'
                : ev.tagCount > 0
                    ? 'Tag Bar: No wasted "PAKISTAN(I)" slot'
                    : 'Tag Bar: 4 Western/Tier-1 entities (no PAKISTAN)',
        },
    ];
}

/** Editorial payoff & Tag Bar OCR S-SEO checklist popover for the Outro card. */
export const OutroChecklistPopover: React.FC<{
    draft: VideoDraft;
    onUpdateOutro?: (patch: Partial<Pick<VideoDraft, "outroFiledUnder" | "outroCta">>) => void;
}> = ({ draft, onUpdateOutro }) => {
    const checks = getOutroCheckItems(draft, { onUpdateOutro });
    return (
        <>
            <div className="tpe-scene-checklist-title tpe-tabular-nums">
                OUTRO EDITORIAL &amp; OCR CHECKLIST ({checks.filter((c) => c.ok).length}/{checks.length})
            </div>
            {checks.map((c) => (
                <ChecklistRow
                    key={c.id}
                    compact
                    label={c.label}
                    passed={c.ok}
                    fixLabel={c.fixLabel}
                    onFix={c.fix}
                />
            ))}
        </>
    );
};

/** Card-specific social retention checklist popover for 01. The Hook, 02. Re-Hook, and 03. The Story. */
export const SceneChecklistPopover: React.FC<SceneChecklistPopoverProps> = ({
    sceneMode, scene, draft, sceneBounds, onUpdateScene,
}) => {
    const [faceScan, setFaceScan] = useState<{ key: string; detected: boolean } | null>(null);
    const effMedia = resolveEffectiveSceneMedia(draft.scenes, scene);
    const hookSrc = effMedia.mediaUrl || draft.videoUrl || '';
    const hookStart = scene.clipStartOffset ?? 0;
    const isVideoHook = !scene.hidden && sceneMode === 'hook' && Boolean(hookSrc) && (effMedia.linkedScene ? true : scene.mediaType !== 'image') && !IMAGE_URL_RE.test(hookSrc);
    const scanKey = `${hookSrc}@${hookStart}`;
    const cachedScan = isVideoHook ? getCachedFaceScan(hookSrc, hookStart) : undefined;

    useEffect(() => {
        if (!isVideoHook || cachedScan !== undefined) return;
        const controller = new AbortController();
        const timer = setTimeout(() => {
            void detectFaceInHookWindow(hookSrc, hookStart, controller.signal)
                .then((detected) => {
                    if (!controller.signal.aborted) setFaceScan({ key: scanKey, detected });
                })
                .catch(() => { /* aborted or unsupported codec */ });
        }, 350);
        return () => {
            clearTimeout(timer);
            controller.abort();
        };
    }, [isVideoHook, hookSrc, hookStart, scanKey, cachedScan]);

    const checks = getSceneCheckItems(sceneMode, scene, draft, {
        sceneBounds,
        faceDetected: cachedScan ?? (faceScan?.key === scanKey ? faceScan.detected : null),
        onUpdateScene,
    });

    const checklistTitle = sceneMode === 'hook'
        ? '01. THE HOOK RETENTION CHECKLIST'
        : sceneMode === 'rehook'
            ? '02. RE-HOOK RETENTION CHECKLIST'
            : '03. THE STORY RETENTION CHECKLIST';

    return (
        <>
            <div className="tpe-scene-checklist-title tpe-tabular-nums">
                {checklistTitle} ({checks.filter((c) => c.ok).length}/{checks.length})
            </div>
            {checks.map((c) => (
                <ChecklistRow
                    key={c.id}
                    compact
                    label={c.label}
                    passed={c.ok}
                    fixLabel={c.fixLabel}
                    onFix={c.fix}
                />
            ))}
        </>
    );
};
