import {
    DEFAULT_OUTRO_CTA,
    SUBTITLE_BACKDROP_OPTIONS,
    SUBTITLE_FONT_OPTIONS,
    applyScenesWithRipple,
    autoPadToMonetisationThreshold,
    getDefaultSubtitleFontSize,
    getDefaultVideoFraming,
    getTimelineStructure,
    getTotalVideoDuration,
    getVideoHeadingPreset,
    isSharedReHookScene,
    resolveSceneFade,
    resolveSubtitleFontSize,
    switchVideoAspectRatio,
    timelineTimeToMediaTime,
    type TimelineScene,
    type VideoDraft,
} from "@/types/news";
import { isImageMediaUrl } from "@/utils/primitives";
import { resolveEffectiveSceneMedia } from "@/utils/sceneTimeline";
import { resolveSceneSubtitleOwner } from "@/utils/subtitleTimeline";
import {
    OCR_SUBTITLE_MAX_CHARS,
    OCR_SUBTITLE_MAX_LINES,
    OCR_TITLE_MAX_CHARS,
    OCR_TITLE_MAX_LINES,
    OUTRO_MAX_PARAGRAPHS,
    OUTRO_P1_RANGE,
    OUTRO_P2_RANGE,
    OUTRO_P3_RANGE,
    OUTRO_TAG_COUNT,
    evaluateOcrCopyRules,
    evaluateOutroCopyRules,
    formatOutroTagBar,
    replacePakistanWithFlag,
} from "./textUtils";

export type MasterChecklistTab = "seo" | "rewards" | "psychology";

export interface MasterCheckItem {
    id: string;
    category: MasterChecklistTab;
    label: string;
    detail: string;
    passed: boolean;
    tone?: "red" | "yellow" | "orange" | "green";
    fixLabel?: string;
    onFix?: (draft: VideoDraft) => VideoDraft;
}

export interface SceneCheckItem {
    id: string;
    ok: boolean;
    label: string;
    fix?: () => void;
    fixLabel?: string;
}

/** Pure selector evaluating SMO/SEO, Creator Rewards, and Psychology standards across a Video draft. */
export function getMasterChecklistItems(draft: VideoDraft): MasterCheckItem[] {
    const scenes = draft.scenes || [];
    const visibleScenes = scenes.filter((s) => !s.hidden);
    const totalSec = getTotalVideoDuration(draft);
    const { hasReHook } = getTimelineStructure(scenes);
    const rawHook = scenes[0];
    const hook = visibleScenes[0];
    const hookIdx = hook ? scenes.indexOf(hook) : -1;
    const rawRehook = hasReHook ? scenes[1] : undefined;
    const rehook = rawRehook && !rawRehook.hidden ? rawRehook : undefined;
    const hookFades = hookIdx >= 0 ? resolveSceneFade(scenes, hookIdx) : { inDur: 0, outDur: 0 };

    const targetCcSize = getDefaultSubtitleFontSize(draft.aspectRatio);
    const activeCcSize = resolveSubtitleFontSize(draft);
    const seenOwnerIds = new Set<string>();
    const usesMaster = visibleScenes.some((sc) => !resolveEffectiveSceneMedia(scenes, sc).mediaUrl);
    let totalSubCues = usesMaster
        ? (draft.subtitles?.length ?? 0) + (draft.secondarySubtitles?.hideOnMaster !== true ? (draft.secondarySubtitles?.subtitles?.length ?? 0) : 0)
        : 0;
    let hasActiveCustomCc1 = false;
    let hasActiveCustomCc2 = false;
    for (const sc of visibleScenes) {
        const owner = resolveSceneSubtitleOwner(scenes, sc);
        if (!owner) continue;
        if (!seenOwnerIds.has(owner.id)) {
            seenOwnerIds.add(owner.id);
            totalSubCues += (owner.subtitles?.length ?? 0) + (owner.secondarySubtitles?.length ?? 0);
        }
        const localCcAllowed = sc.showSubtitles !== undefined ? sc.showSubtitles : draft.showSubtitles !== false;
        if (localCcAllowed && owner.subtitles?.length) hasActiveCustomCc1 = true;
        if (draft.secondarySubtitles?.enabled !== false && owner.secondarySubtitles?.length) hasActiveCustomCc2 = true;
    }
    const hasCc1 = hasActiveCustomCc1 || Boolean(usesMaster && draft.subtitles?.length && draft.showSubtitles !== false);
    const hasCc2 = hasActiveCustomCc2 || Boolean(usesMaster && draft.secondarySubtitles?.subtitles?.length && draft.secondarySubtitles?.enabled !== false && draft.secondarySubtitles?.hideOnMaster !== true);
    const hasSubs = hasCc1 || hasCc2;
    const activeFont = SUBTITLE_FONT_OPTIONS[draft.subtitleFont || "plus-jakarta"]?.label || "Plus Jakarta Sans";
    const activeBackdrop = draft.subtitleBackdrop || "none";
    const hasCustomMedia = visibleScenes.some((s) => Boolean(resolveEffectiveSceneMedia(scenes, s).mediaUrl));
    const hasKeyframes = (draft.keyframes?.length ?? 0) > 1;
    const isTransformed = visibleScenes.length >= 3 || hasCustomMedia || hasKeyframes;

    const subSizeOk = activeCcSize === targetCcSize;
    const subScore = (hasSubs ? 1 : 0) + (subSizeOk ? 1 : 0);
    const subTone: MasterCheckItem["tone"] = subScore === 0 ? "red" : subScore === 1 ? "yellow" : "green";

    const ocr = evaluateOcrCopyRules(hook?.title, hook?.subtitle);
    const ocrTone: MasterCheckItem["tone"] = ocr.score === 0 ? "red" : ocr.score === 1 ? "yellow" : ocr.score < 4 ? "orange" : "green";
    const ocrIssues: string[] = [];
    if (!ocr.titleStructureOk) ocrIssues.push(ocr.titleStructureHint);
    if (ocr.titleChars > OCR_TITLE_MAX_CHARS) ocrIssues.push(`Title > ${OCR_TITLE_MAX_CHARS}c`);
    if (ocr.titleLineCount > 2) ocrIssues.push(`Title ${ocr.titleLineCount}L`);
    if (ocr.subChars === 0) ocrIssues.push("Add subheading");
    else if (ocr.subChars > OCR_SUBTITLE_MAX_CHARS) ocrIssues.push(`Sub > ${OCR_SUBTITLE_MAX_CHARS}c`);
    if (ocr.hasLongPakistanWord) ocrIssues.push("Use 🇵🇰 for Pakistan(i)");
    const ocrDetail = ocr.score === 4
        ? `Title ${ocr.titleChars}/${OCR_TITLE_MAX_CHARS}c (${ocr.titleLineCount}L) • Sub ${ocr.subChars}/${OCR_SUBTITLE_MAX_CHARS}c${ocr.titleHasAnchor ? " • Anchor ✓" : ""}`
        : `Title ${ocr.titleChars}/${OCR_TITLE_MAX_CHARS}c • Sub ${ocr.subChars}/${OCR_SUBTITLE_MAX_CHARS}c • ${ocrIssues.join(" • ")}`;

    const outroEval = evaluateOutroCopyRules(draft.outroCta, draft.outroFiledUnder, DEFAULT_OUTRO_CTA);
    const hasAnyHiddenCustomCc = visibleScenes.some((sc) => {
        const owner = resolveSceneSubtitleOwner(scenes, sc);
        const localCcAllowed = sc.showSubtitles !== undefined ? sc.showSubtitles : draft.showSubtitles !== false;
        return Boolean(owner?.subtitles?.length && !localCcAllowed);
    });
    const needsShowCcFix = Boolean((draft.subtitles?.length && draft.showSubtitles === false) || hasAnyHiddenCustomCc);

    return [
        {
            id: "whisper-cc",
            category: "seo",
            label: `Whisper Subtitles & Size (${subScore}/2)`,
            detail: `${hasSubs ? `${totalSubCues} CC` : "No CC"} • ${activeCcSize}px (${targetCcSize}px std) • ${activeFont} / ${SUBTITLE_BACKDROP_OPTIONS[activeBackdrop]?.label || activeBackdrop}`,
            passed: subScore === 2,
            tone: subTone,
            fixLabel: needsShowCcFix ? "Show CC" : !subSizeOk ? "Optimise CC" : undefined,
            onFix: needsShowCcFix
                ? (d) => ({
                    ...d,
                    showSubtitles: true,
                    scenes: (d.scenes || []).map((sc) => (sc.showSubtitles === false ? { ...sc, showSubtitles: true } : sc)),
                })
                : !subSizeOk
                    ? (d) => ({ ...d, subtitleFontSize: undefined })
                    : undefined,
        },
        {
            id: "ocr-keywords",
            category: "seo",
            label: `OCR Title & Subheading S-SEO (${ocr.score}/4)`,
            detail: ocrDetail,
            passed: ocr.score === 4,
            tone: ocrTone,
            fixLabel: ocr.hasLongPakistanWord && hook && hookIdx >= 0 ? "Use 🇵🇰" : undefined,
            onFix: ocr.hasLongPakistanWord && hook && hookIdx >= 0
                ? (d) => {
                    const nextScenes = [...(d.scenes || [])];
                    const curHook = nextScenes[hookIdx];
                    if (!curHook) return d;
                    const updatedSub = replacePakistanWithFlag(curHook.subtitle || "");
                    nextScenes[hookIdx] = { ...curHook, subtitle: updatedSub };
                    return { ...d, ...(hookIdx === 0 ? { subtitle: updatedSub } : {}), scenes: nextScenes };
                }
                : undefined,
        },
        {
            id: "seo-watchtime",
            category: "seo",
            label: "60s+ Search & Watch-Time Depth",
            detail: `${totalSec.toFixed(1)}s total • Longer spoken context boosts search ranking`,
            passed: totalSec >= 60,
            fixLabel: "Pad 60s",
            onFix: (d) => autoPadToMonetisationThreshold(d),
        },
        {
            id: "rewards-60s",
            category: "rewards",
            label: "60s+ Minimum Payout Runtime",
            detail: `${totalSec.toFixed(1)}s total (Creator Rewards requires >= 60s)`,
            passed: totalSec >= 60,
            fixLabel: "Pad 60s",
            onFix: (d) => autoPadToMonetisationThreshold(d),
        },
        {
            id: "rewards-916",
            category: "rewards",
            label: "9:16 Vertical Native Format",
            detail: `Current aspect: ${draft.aspectRatio} (Creator Rewards requires vertical 9:16)`,
            passed: draft.aspectRatio === "9:16",
            fixLabel: "Set 9:16",
            onFix: (d) => switchVideoAspectRatio(d, "9:16"),
        },
        {
            id: "rewards-transform",
            category: "rewards",
            label: "Original / Transformative Structure",
            detail: isTransformed
                ? `${visibleScenes.length} acts${hasCustomMedia ? " + custom B-roll" : ""}${hasKeyframes ? " + camera motion" : ""} (add VO for max RPM safety)`
                : "Add Re-Hook, custom B-roll, or voiceover to avoid unoriginality flags",
            passed: isTransformed,
        },
        {
            id: "lufs-audio",
            category: "rewards",
            label: "Clean Audio & -14 LUFS Mix",
            detail: !(!draft.isMuted && (draft.volume ?? 1) > 0)
                ? "Muted — unmute or raise volume above 0% for Creator Rewards"
                : draft.normalizeAudio !== false
                    ? "FFmpeg loudnorm (-14 LUFS) active"
                    : "Normalisation OFF",
            passed: !draft.isMuted && (draft.volume ?? 1) > 0 && draft.normalizeAudio !== false,
            fixLabel: "Enable",
            onFix: (d) => ({ ...d, isMuted: false, volume: (d.volume ?? 1) > 0 ? d.volume : 1, normalizeAudio: true }),
        },
        {
            id: "rewards-credit",
            category: "rewards",
            label: "Source & Footage Attribution",
            detail: draft.sourceName?.trim() || draft.creditName?.trim() ? "Source/footage credit set" : "Add SOURCE or FOOTAGE credit for editorial protection",
            passed: Boolean(draft.sourceName?.trim() || draft.creditName?.trim()),
        },
        {
            id: "hook-window",
            category: "psychology",
            label: "3–5s Scroll-Stop Hook (01.)",
            detail: hook ? `${hook.duration}s • ${hook.title?.trim() ? "Headline set" : "Missing headline"}` : "No Hook scene",
            passed: Boolean(rawHook && !rawHook.hidden && rawHook.duration >= 3 && rawHook.duration <= 5 && rawHook.title?.trim()) || Boolean(hook && hook.duration >= 3 && hook.duration <= 5 && hook.title?.trim()),
            fixLabel: hook && (hook.duration < 3 || hook.duration > 5) ? "Set 4s" : undefined,
            onFix: hook ? (d) => applyScenesWithRipple(d, d.scenes.map((s, idx) => (idx === hookIdx ? { ...s, duration: 4 } : s))) : undefined,
        },
        {
            id: "rehook-anchor",
            category: "psychology",
            label: "02. Re-Hook & Anchor Continuity",
            detail: rehook ? (rehook.shareHookText !== false ? `Anchored (${rehook.duration}s pattern interrupt)` : "Anchor Hook disabled on 02") : "No 02. Re-Hook scene",
            passed: Boolean(rehook && rehook.shareHookText !== false),
            fixLabel: "Anchor",
            onFix: rehook ? (d) => ({ ...d, scenes: d.scenes.map((s, idx) => (idx === 1 ? { ...s, shareHookText: true } : s)) }) : undefined,
        },
        {
            id: "fade-pacing",
            category: "psychology",
            label: "Micro / Editorial Fade Pacing",
            detail: rehook
                ? `01 out ${hookFades.outDur.toFixed(2)}s • 02 in ${resolveSceneFade(scenes, 1).inDur.toFixed(2)}s`
                : `01 out ${hookFades.outDur.toFixed(2)}s`,
            passed: Boolean(hook && hookFades.outDur > 0 && (!rehook || resolveSceneFade(scenes, 1).inDur > 0)),
            fixLabel: "Auto Fade",
            onFix: (d) => ({
                ...d,
                scenes: d.scenes.map((s, idx) =>
                    idx === (hookIdx >= 0 ? hookIdx : 0)
                        ? { ...s, fadeOut: true, fadeOutPreset: "auto" }
                        : (rawRehook && !rawRehook.hidden && idx === 1 ? { ...s, fadeIn: true, fadeInPreset: "auto" } : s)
                ),
            }),
        },
        {
            id: "kinetic-motion",
            category: "psychology",
            label: "Kinetic Editorial Motion",
            detail: draft.enableMotion !== false && (draft.motionWordmark !== false || draft.motionText !== false)
                ? "Wordmark, headline & slash motion active"
                : "Static motion disabled",
            passed: draft.enableMotion !== false && (draft.motionWordmark !== false || draft.motionText !== false),
            fixLabel: "Enable",
            onFix: (d) => ({ ...d, enableMotion: true, motionWordmark: true, motionText: true }),
        },
        {
            id: "branded-outro",
            category: "psychology",
            label: "04. Branded Outro & Sponsor/CTA",
            detail: draft.enableOutro
                ? `${draft.outroDuration || 5}s CTA end card • ${outroEval.paragraphCount}/3P • Tag Bar ${outroEval.tagCount}/4`
                : "Outro disabled",
            passed: Boolean(draft.enableOutro),
            fixLabel: "Enable",
            onFix: (d) => ({ ...d, enableOutro: true }),
        },
    ];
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
        const isImageHook = (!effMedia.linkedScene && scene.mediaType === 'image') || isImageMediaUrl(hookSrc);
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
