"use client";

import React from "react";
import {
    classifyVideoResolutionTier,
    getVideoGradePresetId,
    hasLowResVideoClip,
    resolveEffectiveSceneMedia,
    resolveVideoGrade,
    resolveVideoSharpen,
    VIDEO_GRADE_BOUNDS,
    VIDEO_GRADE_PRESETS,
    VIDEO_SHARPEN_BOUNDS,
    type VideoDraft,
} from "@/types/news";
import { ScrubPillSlider } from "./ScrubPillSlider";

interface MasterGradeDrawerProps {
    draft: VideoDraft;
    activeSceneIndex?: number;
    onUpdateDraft: (draft: VideoDraft) => void;
}

/** Broadcast master drawer controlling loudness (`-14 LUFS`), colour grade presets/sliders, and resolution-aware CAS sharpening. */
export const MasterGradeDrawer: React.FC<MasterGradeDrawerProps> = ({
    draft,
    activeSceneIndex = 0,
    onUpdateDraft,
}) => {
    const grade = resolveVideoGrade(draft);
    const activeGradePreset = getVideoGradePresetId(draft);
    const isHdrSource = Boolean(draft.sourceMediaInfo?.isHdr);
    const sharpenMode = draft.gradeSharpenMode === "auto" || draft.gradeSharpenMode === "custom" ? draft.gradeSharpenMode : "off";
    const activeScene = draft.scenes?.[activeSceneIndex];
    const effSceneMedia = resolveEffectiveSceneMedia(draft.scenes, activeScene);
    const activeClipDims = effSceneMedia.isCustomVideo
        ? (effSceneMedia.linkedScene
            ? { w: effSceneMedia.linkedScene.mediaWidth, h: effSceneMedia.linkedScene.mediaHeight }
            : { w: activeScene?.mediaWidth, h: activeScene?.mediaHeight })
        : { w: draft.sourceMediaInfo?.width, h: draft.sourceMediaInfo?.height };
    const activeTier = classifyVideoResolutionTier(activeClipDims.w, activeClipDims.h);
    const resolvedSharpen = resolveVideoSharpen(draft, activeClipDims.w, activeClipDims.h);
    const showSharpen = hasLowResVideoClip(draft) || sharpenMode !== "off";
    const tierBadge = activeTier === "4k" ? "4K" : activeTier === "1080p" ? "1080p" : activeTier === "720p" ? "720p" : activeTier === "sd" ? "≤480p" : "";
    const sharpenStatusText = sharpenMode === "off"
        ? (tierBadge ? `${tierBadge} · OFF` : "OFF")
        : resolvedSharpen.isActive
            ? `${tierBadge ? `${tierBadge} · ` : ""}+${resolvedSharpen.pct}%${resolvedSharpen.denoiseFilter ? " + DENOISE" : ""}`
            : `${tierBadge ? `${tierBadge} · ` : ""}SKIP`;

    return (
        <div role="group" aria-label="Master loudness and colour grade" className="tpe-deck-surface tpe-flex-col tpe-master-deck">
            <div className="tpe-row-between tpe-master-head">
                <div className="tpe-flex-row tpe-master-head-left">
                    <span className="tpe-kicker">BROADCAST MASTER</span>
                    <span
                        className="tpe-master-spec-badge"
                        data-hdr={isHdrSource || undefined}
                        title={isHdrSource ? "HLG/PQ HDR source detected — Hable tone-mapping to BT.709 SDR runs automatically on export" : "Broadcast Rec.709 TV-range yuv420p output standard"}
                    >
                        {isHdrSource ? "HDR → BT.709" : "BT.709 SDR"}
                    </span>
                </div>
                <button
                    type="button"
                    aria-pressed={draft.normalizeAudio !== false}
                    className="tpe-mode-btn tpe-framing-lufs-btn"
                    data-active={draft.normalizeAudio !== false}
                    onClick={() => onUpdateDraft({ ...draft, normalizeAudio: draft.normalizeAudio === false })}
                    title="Broadcast Loudness Mastering (-14 LUFS / -1.5 dBTP, 48kHz AAC) on MP4 export"
                >
                    -14 LUFS
                </button>
            </div>
            <div className="tpe-flex-col tpe-master-grade-section">
                <div className="tpe-row-between">
                    <span className="tpe-kicker">COLOUR GRADE</span>
                    {(!grade.isNeutral || sharpenMode !== "off") && (
                        <button
                            type="button"
                            className="tpe-master-reset-btn"
                            onClick={() => onUpdateDraft({ ...draft, gradeGamma: 100, gradeContrast: 100, gradeSaturation: 100, gradeSharpenMode: "off", gradeSharpen: 0 })}
                            title="Reset colour grade and sharpen to defaults"
                        >
                            RESET
                        </button>
                    )}
                </div>
                <div className="tpe-nested-action-row tpe-nested-capsule" role="group" aria-label="Colour grade presets">
                    {VIDEO_GRADE_PRESETS.map((p) => (
                        <button
                            key={p.id}
                            type="button"
                            aria-pressed={activeGradePreset === p.id}
                            data-active={activeGradePreset === p.id}
                            className="tpe-mode-btn"
                            title={p.title}
                            onClick={() => onUpdateDraft({ ...draft, gradeGamma: p.gradeGamma, gradeContrast: p.gradeContrast, gradeSaturation: p.gradeSaturation })}
                        >
                            {p.label}
                        </button>
                    ))}
                </div>
                <div className="tpe-master-sliders-grid">
                    <ScrubPillSlider
                        label="MIDTONES"
                        value={grade.gammaPct}
                        min={VIDEO_GRADE_BOUNDS.gamma.min}
                        max={VIDEO_GRADE_BOUNDS.gamma.max}
                        step={1}
                        unit="%"
                        defaultValue={VIDEO_GRADE_BOUNDS.gamma.default}
                        width="100%"
                        title="Midtones (Gamma): lifts or deepens shadows/midtones without washing blacks (Alt+Click resets to 100%)"
                        onChange={(v) => onUpdateDraft({ ...draft, gradeGamma: v })}
                    />
                    <ScrubPillSlider
                        label="CONTRAST"
                        value={grade.contrastPct}
                        min={VIDEO_GRADE_BOUNDS.contrast.min}
                        max={VIDEO_GRADE_BOUNDS.contrast.max}
                        step={1}
                        unit="%"
                        defaultValue={VIDEO_GRADE_BOUNDS.contrast.default}
                        width="100%"
                        title="Contrast: adjusts tonal separation around midpoint (Alt+Click resets to 100%)"
                        onChange={(v) => onUpdateDraft({ ...draft, gradeContrast: v })}
                    />
                    <ScrubPillSlider
                        label="SATURATION"
                        value={grade.saturationPct}
                        min={VIDEO_GRADE_BOUNDS.saturation.min}
                        max={VIDEO_GRADE_BOUNDS.saturation.max}
                        step={1}
                        unit="%"
                        defaultValue={VIDEO_GRADE_BOUNDS.saturation.default}
                        width="100%"
                        title="Saturation: adjusts colour vibrancy (0% = B&W, Alt+Click resets to 100%)"
                        onChange={(v) => onUpdateDraft({ ...draft, gradeSaturation: v })}
                    />
                </div>
                {showSharpen && (
                    <div className="tpe-flex-col tpe-master-sharpen-section">
                        <div className="tpe-row-between">
                            <span className="tpe-kicker">SHARPEN</span>
                            <span className="tpe-master-sharpen-badge" data-active={resolvedSharpen.isActive || undefined}>
                                {sharpenStatusText}
                            </span>
                        </div>
                        <div className="tpe-nested-action-row tpe-nested-capsule" role="group" aria-label="Resolution-aware sharpen mode">
                            <button
                                type="button"
                                aria-pressed={sharpenMode === "off"}
                                data-active={sharpenMode === "off"}
                                className="tpe-mode-btn"
                                title="Keep source sharpness untouched"
                                onClick={() => onUpdateDraft({ ...draft, gradeSharpenMode: "off", gradeSharpen: 0 })}
                            >
                                OFF
                            </button>
                            <button
                                type="button"
                                aria-pressed={sharpenMode === "auto"}
                                data-active={sharpenMode === "auto"}
                                className="tpe-mode-btn"
                                title="Per-clip CAS sharpening: 4K: 0% · 1080p: 22% · 720p: 35% + denoise · ≤480p: 45% + denoise"
                                onClick={() => onUpdateDraft({ ...draft, gradeSharpenMode: "auto" })}
                            >
                                AUTO
                            </button>
                        </div>
                        <ScrubPillSlider
                            label="DETAIL"
                            value={resolvedSharpen.pct}
                            min={VIDEO_SHARPEN_BOUNDS.min}
                            max={VIDEO_SHARPEN_BOUNDS.max}
                            step={1}
                            unit="%"
                            defaultValue={VIDEO_SHARPEN_BOUNDS.default}
                            width="100%"
                            title="Contrast Adaptive Sharpening (cas): safe 0–60% range with auto pre-denoise on ≤720p clips (Alt+Click resets to 0%)"
                            onChange={(v) => onUpdateDraft({ ...draft, gradeSharpenMode: v > 0 ? "custom" : "off", gradeSharpen: v })}
                        />
                    </div>
                )}
            </div>
        </div>
    );
};
