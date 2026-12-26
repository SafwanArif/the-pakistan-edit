"use client";

import React, { useId, useMemo, useRef, useState } from "react";
import { ChecklistRow } from "./ChecklistRow";
import {
    type VideoDraft,
    DEFAULT_OUTRO_CTA,
    applyScenesWithRipple,
    SUBTITLE_FONT_OPTIONS,
    SUBTITLE_BACKDROP_OPTIONS,
    getDefaultSubtitleFontSize,
    resolveSubtitleFontSize,
    getTotalVideoDuration,
    autoPadToMonetisationThreshold,
    resolveSceneFade,
    getTimelineStructure,
    switchVideoAspectRatio,
} from "@/types/news";
import { resolveEffectiveSceneMedia } from "@/utils/sceneTimeline";
import { resolveSceneSubtitleOwner } from "@/utils/subtitleTimeline";
import { evaluateOcrCopyRules, evaluateOutroCopyRules, OCR_SUBTITLE_MAX_CHARS, OCR_TITLE_MAX_CHARS, replacePakistanWithFlag } from "../utils/textUtils";

type MasterChecklistTab = "seo" | "rewards" | "psychology";

interface MasterCheckItem {
    id: string;
    category: MasterChecklistTab;
    label: string;
    detail: string;
    passed: boolean;
    tone?: "red" | "yellow" | "orange" | "green";
    fixLabel?: string;
    onFix?: (draft: VideoDraft) => VideoDraft;
}

const TAB_META: { id: MasterChecklistTab; label: string }[] = [
    { id: "seo", label: "SMO / SEO" },
    { id: "rewards", label: "CREATOR REWARDS" },
    { id: "psychology", label: "PSYCHOLOGY" },
];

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
        // 1. SMO / Social Search Optimisation
        {
            id: "whisper-cc",
            category: "seo",
            label: `Whisper Subtitles & Size (${subScore}/2)`,
            detail: `${hasSubs ? `${totalSubCues} CC` : "No CC"} • ${activeCcSize}px (${targetCcSize}px std) • ${activeFont} / ${SUBTITLE_BACKDROP_OPTIONS[activeBackdrop]?.label || activeBackdrop}`,
            passed: subScore === 2,
            tone: subTone,
            fixLabel: needsShowCcFix
                ? "Show CC"
                : !subSizeOk
                    ? "Optimise CC"
                    : undefined,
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
                    return {
                        ...d,
                        ...(hookIdx === 0 ? { subtitle: updatedSub } : {}),
                        scenes: nextScenes,
                    };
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

        // 2. TikTok Creator Rewards Eligibility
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

        // 3. Digital Marketing & Social Video Psychology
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
            label: "2026/2027 Kinetic Editorial Motion",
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

interface MasterChecklistBodyProps {
    draft: VideoDraft;
    items: MasterCheckItem[];
    popoverId: string;
    onChange: (draft: VideoDraft) => void;
}

const MasterChecklistBody: React.FC<MasterChecklistBodyProps> = React.memo(({
    draft,
    items,
    popoverId,
    onChange,
}) => {
    const uid = useId();
    const [activeTab, setActiveTab] = useState<MasterChecklistTab>("seo");
    const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

    const grouped = useMemo(() => {
        const byTab: Record<MasterChecklistTab, { items: MasterCheckItem[]; passed: number }> = {
            seo: { items: [], passed: 0 },
            rewards: { items: [], passed: 0 },
            psychology: { items: [], passed: 0 },
        };
        let totalPassed = 0;
        for (const item of items) {
            const bucket = byTab[item.category];
            bucket.items.push(item);
            if (item.passed) {
                bucket.passed++;
                totalPassed++;
            }
        }
        return { byTab, totalPassed };
    }, [items]);
    const tabItems = grouped.byTab[activeTab].items;

    const handleTabKeyDown = (e: React.KeyboardEvent, idx: number) => {
        let nextIdx = idx;
        if (e.key === "ArrowRight") nextIdx = (idx + 1) % TAB_META.length;
        else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + TAB_META.length) % TAB_META.length;
        else if (e.key === "Home") nextIdx = 0;
        else if (e.key === "End") nextIdx = TAB_META.length - 1;
        else return;
        e.preventDefault();
        const nextTab = TAB_META[nextIdx];
        if (!nextTab) return;
        setActiveTab(nextTab.id);
        tabRefs.current[nextIdx]?.focus();
    };

    return (
        <>
            <div className="tpe-row-between tpe-checklist-header">
                <span className="tpe-kicker tpe-tabular-nums" data-tone="accent">
                    VIDEO STANDARDS ({grouped.totalPassed}/{items.length})
                </span>
                <button
                    type="button"
                    aria-label="Close Standards Checklist"
                    popoverTarget={popoverId}
                    popoverTargetAction="hide"
                    className="tpe-ghost-btn tpe-checklist-close"
                    title="Close Standards Checklist"
                >
                    ✕
                </button>
            </div>

            <div className="tpe-mode-cluster tpe-checklist-tabs" role="tablist" aria-label="Master Video Standards categories">
                {TAB_META.map((tab, idx) => {
                    const bucket = grouped.byTab[tab.id];
                    const selected = activeTab === tab.id;
                    return (
                        <button
                            key={tab.id}
                            ref={(el) => { tabRefs.current[idx] = el; }}
                            id={`${uid}-tab-${tab.id}`}
                            type="button"
                            role="tab"
                            aria-selected={selected}
                            aria-controls={`${uid}-panel-${tab.id}`}
                            tabIndex={selected ? 0 : -1}
                            onClick={() => setActiveTab(tab.id)}
                            onKeyDown={(e) => handleTabKeyDown(e, idx)}
                            className="tpe-mode-btn tpe-checklist-tab tpe-tabular-nums"
                            data-active={selected}
                        >
                            {tab.label} ({bucket.passed}/{bucket.items.length})
                        </button>
                    );
                })}
            </div>

            <div
                id={`${uid}-panel-${activeTab}`}
                role="tabpanel"
                aria-labelledby={`${uid}-tab-${activeTab}`}
                className="tpe-flex-col tpe-checklist-list"
            >
                {tabItems.map((item) => {
                    const fix = item.onFix;
                    return (
                    <ChecklistRow
                        key={item.id}
                        label={item.label}
                        detail={item.detail}
                        passed={item.passed}
                        tone={item.tone}
                        fixLabel={item.fixLabel}
                        onFix={fix ? () => onChange(fix(draft)) : undefined}
                    />
                    );
                })}
            </div>
        </>
    );
});
MasterChecklistBody.displayName = "MasterChecklistBody";

interface MasterChecklistControlProps {
    draft: VideoDraft;
    onChange: (draft: VideoDraft) => void;
    variant: "mobile" | "desktop";
}

export const MasterChecklistControl: React.FC<MasterChecklistControlProps> = React.memo(({
    draft,
    onChange,
    variant,
}) => {
    const popoverId = useId();
    const [isOpen, setIsOpen] = useState(false);
    const items = useMemo(() => getMasterChecklistItems(draft), [draft]);
    const passed = items.filter((item) => item.passed).length;

    return (
        <div className="tpe-rel">
            <button
                type="button"
                popoverTarget={popoverId}
                aria-expanded={isOpen}
                aria-haspopup="dialog"
                aria-label={`Video standards checklist: ${passed} of ${items.length} checks passed`}
                className="tpe-mode-btn tpe-checklist-trigger"
                data-variant={variant}
                data-active={isOpen || passed === items.length}
                title={`Video standards checklist (${passed}/${items.length})`}
            >
                <span aria-hidden="true" className="tpe-checklist-trigger-icon">📋</span>
                <span className="tpe-tabular-nums">{passed}/{items.length}</span>
            </button>
            <div
                id={popoverId}
                popover="auto"
                role="dialog"
                aria-label="Video Standards Checklist"
                data-anchor-pos="bottom-start"
                className="tpe-popover-surface tpe-checklist-popover"
                onToggle={(e) => setIsOpen(e.newState === "open")}
            >
                {isOpen && <MasterChecklistBody draft={draft} items={items} popoverId={popoverId} onChange={onChange} />}
            </div>
        </div>
    );
});
MasterChecklistControl.displayName = "MasterChecklistControl";
