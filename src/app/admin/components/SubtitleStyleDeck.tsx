"use client";

import React from "react";
import {
    clamp,
    downloadSourceSrtFile,
    downloadSrtFile,
    getDefaultSubtitleGrow,
    getSubtitleOffsetBounds,
    getSubtitleOffsetY,
    isUrduFontId,
    resolveSubtitleFontSize,
    SUBTITLE_BACKDROP_OPTIONS,
    SUBTITLE_COLOR_OPTIONS,
    SUBTITLE_FONT_OPTIONS,
    SUBTITLE_TRANSLATION_GAP_BOUNDS,
    type ResolvedSubtitleTrack,
    type SubtitleBackdropId,
    type SubtitleColorId,
    type SubtitleFontId,
    type SubtitleGrowDirection,
    type SubtitlePosition,
    type SubtitleSegment,
    type SubtitleTrackId,
    type SubtitleTranslationStyle,
    type VideoAspectRatio,
    type VideoDraft,
} from "@/types/news";
import { EyeIcon, EyeOffIcon } from "@/components/icons/TPEIcons";
import { stopEventPropagation } from "../utils/domUtils";
import { hidePopover } from "./EditorialTools";
import { ScrubPillSlider } from "./ScrubPillSlider";

const POSITION_OPTIONS: readonly [SubtitlePosition, string][] = [["high", "HIGH"], ["middle", "MID"], ["bottom", "LOW"]];
const SUBTITLE_FONT_ENTRIES = Object.entries(SUBTITLE_FONT_OPTIONS) as [SubtitleFontId, (typeof SUBTITLE_FONT_OPTIONS)[SubtitleFontId]][];
const SUBTITLE_BACKDROP_ENTRIES = Object.entries(SUBTITLE_BACKDROP_OPTIONS) as [SubtitleBackdropId, (typeof SUBTITLE_BACKDROP_OPTIONS)[SubtitleBackdropId]][];
const SUBTITLE_COLOR_ENTRIES = Object.entries(SUBTITLE_COLOR_OPTIONS) as [SubtitleColorId, (typeof SUBTITLE_COLOR_OPTIONS)[SubtitleColorId]][];

export type SubtitleStylePatch = {
    enabled?: boolean;
    position?: SubtitlePosition;
    offsetYByRatio?: Partial<Record<VideoAspectRatio, number>> | undefined;
    fontSize?: number;
    font?: SubtitleFontId;
    backdrop?: SubtitleBackdropId;
    color?: SubtitleColorId;
    bold?: boolean;
    grow?: SubtitleGrowDirection;
    speakerColor?: boolean;
    ignoreSafeZone?: boolean;
    translation?: SubtitleTranslationStyle;
};

interface TypographyControlsProps {
    labelPrefix: string;
    font: SubtitleFontId;
    backdrop: SubtitleBackdropId;
    fontSize: number;
    bold: boolean;
    color: SubtitleColorId;
    disableEnglishFonts?: boolean;
    onChangeFont: (font: SubtitleFontId) => void;
    onChangeBackdrop: (backdrop: SubtitleBackdropId) => void;
    onChangeSize: (size: number) => void;
    onToggleBold: () => void;
    onChangeColor: (color: SubtitleColorId) => void;
    extraControls?: React.ReactNode;
}

/** Shared font / backdrop / size / bold / colour swatches block used by both main captions and attached translations. */
const SubtitleTypographyControls: React.FC<TypographyControlsProps> = ({
    labelPrefix, font, backdrop, fontSize, bold, color, disableEnglishFonts = false,
    onChangeFont, onChangeBackdrop, onChangeSize, onToggleBold, onChangeColor, extraControls,
}) => (
    <>
        <div className="tpe-flex-row tpe-sub-band">
            <select
                aria-label={`${labelPrefix} font family`}
                title={disableEnglishFonts ? "Urdu track — English fonts disabled (switch between Noto Nastaliq Urdu & Noto Sans Arabic)" : `${labelPrefix} font family`}
                value={disableEnglishFonts ? (isUrduFontId(font) ? font : "noto-nastaliq") : font}
                onChange={(e) => onChangeFont(e.target.value as SubtitleFontId)}
                className="tpe-select tpe-sub-select"
            >
                {SUBTITLE_FONT_ENTRIES.map(([id, opt]) => (
                    <option key={id} value={id} disabled={disableEnglishFonts && !isUrduFontId(id)} className="tpe-sub-select-opt">
                        {opt.label}
                    </option>
                ))}
            </select>
            <select
                aria-label={`${labelPrefix} backdrop style`}
                title={`${labelPrefix} backdrop style`}
                value={backdrop}
                onChange={(e) => onChangeBackdrop(e.target.value as SubtitleBackdropId)}
                className="tpe-select tpe-sub-select"
            >
                {SUBTITLE_BACKDROP_ENTRIES.map(([id, opt]) => (
                    <option key={id} value={id} className="tpe-sub-select-opt">{opt.label}</option>
                ))}
            </select>
            <ScrubPillSlider
                label="SIZE"
                value={fontSize}
                min={18}
                max={56}
                unit="px"
                accentColor="var(--ui-accent)"
                width="90px"
                height="24px"
                title={`Drag or click to set ${labelPrefix.toLowerCase()} font size (18–56px)`}
                onChange={(v) => { if (v !== fontSize) onChangeSize(v); }}
            />
        </div>
        <div className="tpe-flex-row tpe-sub-band">
            <div className="tpe-flex-row tpe-sub-format-group">
                <button
                    type="button"
                    aria-pressed={bold}
                    aria-label={`Toggle bold ${labelPrefix.toLowerCase()}`}
                    onClick={onToggleBold}
                    className="tpe-sub-bold-btn"
                    data-active={bold}
                    title={bold ? "Bold: ON (click for regular weight)" : "Bold: OFF (click for bold weight)"}
                >
                    B
                </button>
                <div role="group" aria-label={`${labelPrefix} text colour`} className="tpe-flex-row tpe-sub-swatches" title={`${labelPrefix} text colour`}>
                    {SUBTITLE_COLOR_ENTRIES.map(([colorId, opt]) => {
                        const active = color === colorId;
                        return (
                            <button
                                key={colorId}
                                type="button"
                                aria-pressed={active}
                                aria-label={`${opt.label} ${labelPrefix.toLowerCase()}`}
                                onClick={() => { if (!active) onChangeColor(colorId); }}
                                className="tpe-sub-swatch-btn"
                                data-active={active}
                                title={`${opt.label} ${labelPrefix.toLowerCase()} text`}
                            >
                                <span aria-hidden="true" className="tpe-sub-swatch-dot" style={{ backgroundColor: opt.cssColor }} />
                            </button>
                        );
                    })}
                </div>
            </div>
            {extraControls}
        </div>
    </>
);

interface SubtitleStyleDeckProps {
    draft: VideoDraft;
    ratio: VideoAspectRatio;
    activeTrack: SubtitleTrackId;
    activeCustomSceneId: string | null;
    trackData: ResolvedSubtitleTrack;
    subtitles: SubtitleSegment[];
    scopedIsUrdu: boolean;
    scopedHasTranslations: boolean;
    isTranscribing: boolean;
    copiedTranscript: boolean;
    srtPop: {
        popoverId: string;
        open: boolean;
        triggerStyle: React.CSSProperties;
        popoverStyle: React.CSSProperties;
        onToggle: (e: React.ToggleEvent<HTMLDivElement>) => void;
    };
    srtMenuRef: React.RefObject<HTMLDivElement | null>;
    srtInputRef: React.RefObject<HTMLInputElement | null>;
    onCopyText: (text: string) => void;
    onPatchStyle: (patch: SubtitleStylePatch) => void;
}

/** Style, positioning, SRT menu, and attached translation typography controls for `SubtitleEditorTray`. */
export const SubtitleStyleDeck: React.FC<SubtitleStyleDeckProps> = ({
    draft, ratio, activeTrack, activeCustomSceneId, trackData, subtitles,
    scopedIsUrdu, scopedHasTranslations, isTranscribing, copiedTranscript,
    srtPop, srtMenuRef, srtInputRef, onCopyText, onPatchStyle,
}) => {
    const showSubtitles = trackData.enabled;
    const speakerColorOn = trackData.speakerColor;
    const safeZoneOn = !trackData.ignoreSafeZone;
    const activeGrow: SubtitleGrowDirection = trackData.grow ?? getDefaultSubtitleGrow(ratio);
    const subOffsetBounds = getSubtitleOffsetBounds(ratio, trackData.position);
    const subOffsetY = getSubtitleOffsetY(trackData.offsetYByRatio, ratio, trackData.position);
    const ccSize = resolveSubtitleFontSize({ aspectRatio: ratio, subtitleFontSize: trackData.fontSize });

    const setSubOffsetY = (nextOffset: number) => {
        const clamped = Math.round(clamp(nextOffset, subOffsetBounds.min, subOffsetBounds.max));
        const nextMap = { ...trackData.offsetYByRatio };
        if (clamped === 0) delete nextMap[ratio];
        else nextMap[ratio] = clamped;
        onPatchStyle({ offsetYByRatio: Object.keys(nextMap).length ? nextMap : undefined });
    };

    const trStyle = trackData.translation;
    const trSize = resolveSubtitleFontSize({ aspectRatio: ratio, subtitleFontSize: trStyle.fontSize });
    const rawTrOverrides: SubtitleTranslationStyle = (activeTrack === "secondary" ? draft.secondarySubtitles?.translation : draft.subtitleTranslation) ?? {};
    const patchTranslationStyle = (next: Partial<SubtitleTranslationStyle>) => {
        onPatchStyle({ translation: { ...rawTrOverrides, ...next } });
    };
    const setTrGap = (nextGap: number) => {
        const clamped = Math.round(clamp(nextGap, SUBTITLE_TRANSLATION_GAP_BOUNDS.min, SUBTITLE_TRANSLATION_GAP_BOUNDS.max));
        const next: SubtitleTranslationStyle = { ...rawTrOverrides };
        if (clamped === 0) delete next.gapPx;
        else next.gapPx = clamped;
        onPatchStyle({ translation: Object.keys(next).length ? next : undefined });
    };

    return (
        <div className="tpe-deck-surface tpe-flex-col tpe-sub-style-deck" role="region" aria-label="Subtitle style options">
            <div className="tpe-flex-row tpe-sub-band">
                <div role="group" aria-label="Subtitle vertical position" className="tpe-mode-cluster tpe-sub-cluster tpe-sub-pos-cluster" title="Vertical anchor placement">
                    {POSITION_OPTIONS.map(([pos, lbl]) => {
                        const active = trackData.position === pos;
                        return (
                            <button
                                key={pos}
                                type="button"
                                aria-pressed={active}
                                onClick={() => {
                                    if (!active) {
                                        const nextMap = { ...trackData.offsetYByRatio };
                                        delete nextMap[ratio];
                                        onPatchStyle({ position: pos, offsetYByRatio: Object.keys(nextMap).length ? nextMap : undefined });
                                    }
                                }}
                                className="tpe-mode-btn tpe-sub-pos-btn"
                                data-active={active}
                            >
                                {lbl}
                            </button>
                        );
                    })}
                </div>
                <span aria-hidden="true" className="tpe-sub-vdiv" />
                <div className="tpe-flex-row tpe-sub-shift-group" role="group" aria-label={`Vertical caption offset for ${ratio}`}>
                    <button type="button" className="tpe-crop-trim-step tpe-sub-step-btn" disabled={subOffsetY <= subOffsetBounds.min} aria-label="Move captions down" title="Move captions down 1px (Shift+Click: 10px)" onClick={(e) => setSubOffsetY(subOffsetY - (e.shiftKey ? 10 : 1))}>↓</button>
                    <ScrubPillSlider label="Y SHIFT" value={subOffsetY} min={subOffsetBounds.min} max={subOffsetBounds.max} step={1} unit="px" defaultValue={0} width="114px" height="24px" title={`Vertical offset from ${trackData.position.toUpperCase()} anchor for ${ratio} (+ up / - down, Alt+Click resets to 0px)`} onChange={setSubOffsetY} />
                    <button type="button" className="tpe-crop-trim-step tpe-sub-step-btn" disabled={subOffsetY >= subOffsetBounds.max} aria-label="Move captions up" title="Move captions up 1px (Shift+Click: 10px)" onClick={(e) => setSubOffsetY(subOffsetY + (e.shiftKey ? 10 : 1))}>↑</button>
                    {subOffsetY !== 0 && (
                        <button type="button" className="tpe-sub-reset-btn" aria-label="Reset caption vertical shift to 0px" title="Reset caption vertical shift to 0px" onClick={() => setSubOffsetY(0)}>↺</button>
                    )}
                </div>
            </div>

            <SubtitleTypographyControls
                labelPrefix="Caption"
                font={trackData.font}
                backdrop={trackData.backdrop}
                fontSize={ccSize}
                bold={trackData.bold}
                color={trackData.color}
                disableEnglishFonts={scopedIsUrdu}
                onChangeFont={(font) => onPatchStyle({ font })}
                onChangeBackdrop={(backdrop) => onPatchStyle({ backdrop })}
                onChangeSize={(fontSize) => onPatchStyle({ fontSize })}
                onToggleBold={() => onPatchStyle({ bold: !trackData.bold })}
                onChangeColor={(color) => onPatchStyle({ color })}
                extraControls={(
                    <>
                        <span aria-hidden="true" className="tpe-sub-vdiv" />
                        <div className="tpe-flex-row tpe-sub-chip-group">
                            <button type="button" aria-pressed={safeZoneOn} onClick={() => onPatchStyle({ ignoreSafeZone: safeZoneOn ? true : undefined })} className="tpe-sub-chip" data-active={safeZoneOn} title="Respect platform right-rail safe zone (turn OFF for truly centered full-width captions in preview & export)">SAFE</button>
                            <button type="button" aria-pressed={activeGrow === "up"} onClick={() => onPatchStyle({ grow: activeGrow === "up" ? "down" : "up" })} className="tpe-sub-chip" data-active={activeGrow === "up"} title={activeGrow === "up" ? "Multi-line growth: UP (bottom line stays fixed, extra lines push upward)" : "Multi-line growth: DOWN (top line stays fixed, extra lines drop downward)"}>{activeGrow === "up" ? "↑ UP" : "↓ DOWN"}</button>
                            <button type="button" aria-pressed={speakerColorOn} onClick={() => onPatchStyle({ speakerColor: !speakerColorOn })} className="tpe-sub-chip" data-active={speakerColorOn} title="Toggle Speaker 2 contrast accent colour">
                                S2
                                {speakerColorOn && <span aria-hidden="true" className="tpe-sub-s2-dot" style={{ backgroundColor: trackData.color === "gold" ? SUBTITLE_COLOR_OPTIONS.white.cssColor : SUBTITLE_COLOR_OPTIONS.gold.cssColor }} />}
                            </button>
                        </div>
                        <span aria-hidden="true" className="tpe-sub-vdiv" />
                        <div className="tpe-flex-row tpe-sub-chip-group">
                            <button type="button" aria-pressed={showSubtitles} onClick={() => onPatchStyle({ enabled: !showSubtitles })} className="tpe-sub-chip tpe-sub-vis-btn" data-active={showSubtitles} title={`Toggle ${activeTrack === "secondary" ? "CC 2" : "CC 1"} captions on/off`}>
                                {showSubtitles ? <EyeIcon width={10} height={10} /> : <EyeOffIcon width={10} height={10} />}
                                CC
                            </button>
                            <button type="button" popoverTarget={srtPop.popoverId} aria-expanded={srtPop.open} aria-haspopup="menu" style={srtPop.triggerStyle} className="tpe-sub-chip" data-active={srtPop.open || copiedTranscript || undefined} title="Copy transcript or export/import .SRT files">
                                {copiedTranscript ? "COPIED ✓" : "SRT ▾"}
                            </button>
                            <div ref={srtMenuRef} id={srtPop.popoverId} popover="auto" data-anchor-pos="top-end" role="menu" aria-label="Subtitle transcript and .SRT actions" style={srtPop.popoverStyle} onToggle={srtPop.onToggle} onClick={stopEventPropagation} className="tpe-popover-surface tpe-flex-col tpe-sub-srt-menu">
                                <button type="button" role="menuitem" className="tpe-mode-btn tpe-sub-srt-item" onClick={() => onCopyText(subtitles.map((s) => s.text).join(" "))}>Copy Transcript</button>
                                {scopedHasTranslations && <button type="button" role="menuitem" className="tpe-mode-btn tpe-sub-srt-item" onClick={() => onCopyText(subtitles.map((s) => s.translation?.trim()).filter(Boolean).join(" "))}>Copy Translation</button>}
                                <button type="button" role="menuitem" className="tpe-mode-btn tpe-sub-srt-item" onClick={() => { downloadSrtFile(draft, activeTrack); hidePopover(srtMenuRef.current); }}>Export Timeline .SRT</button>
                                {scopedHasTranslations && <button type="button" role="menuitem" className="tpe-mode-btn tpe-sub-srt-item" onClick={() => { downloadSrtFile(draft, activeTrack, { translationOnly: true }); hidePopover(srtMenuRef.current); }}>Export Translation .SRT</button>}
                                <button type="button" role="menuitem" className="tpe-mode-btn tpe-sub-srt-item" onClick={() => { downloadSourceSrtFile(draft, activeTrack, activeCustomSceneId); hidePopover(srtMenuRef.current); }}>Export Source .SRT</button>
                                {scopedHasTranslations && <button type="button" role="menuitem" className="tpe-mode-btn tpe-sub-srt-item" onClick={() => { downloadSourceSrtFile(draft, activeTrack, activeCustomSceneId, { translationOnly: true }); hidePopover(srtMenuRef.current); }}>Export Translation Source .SRT</button>}
                                <button type="button" role="menuitem" disabled={isTranscribing} className="tpe-mode-btn tpe-sub-srt-item" onClick={() => { hidePopover(srtMenuRef.current); srtInputRef.current?.click(); }}>Replace from .SRT…</button>
                            </div>
                        </div>
                    </>
                )}
            />

            {scopedHasTranslations && (
                <div className="tpe-flex-col tpe-sub-tr-section" role="group" aria-label="Attached translation style">
                    <div className="tpe-flex-row tpe-sub-band">
                        <span className="tpe-kicker">TRANSLATION</span>
                        <span aria-hidden="true" className="tpe-sub-vdiv" />
                        <div className="tpe-flex-row tpe-sub-shift-group">
                            <button type="button" className="tpe-crop-trim-step tpe-sub-step-btn" disabled={trStyle.gapPx <= SUBTITLE_TRANSLATION_GAP_BOUNDS.min} aria-label="Move translation closer to line above" title="Move translation up 1px (Shift+Click: 10px)" onClick={(e) => setTrGap(trStyle.gapPx - (e.shiftKey ? 10 : 1))}>↑</button>
                            <ScrubPillSlider label="GAP" value={trStyle.gapPx} min={SUBTITLE_TRANSLATION_GAP_BOUNDS.min} max={SUBTITLE_TRANSLATION_GAP_BOUNDS.max} step={1} unit="px" defaultValue={0} width="108px" height="24px" title="Vertical gap between main line and translation below (- tighter / + lower, Alt+Click resets to 0px)" onChange={setTrGap} />
                            <button type="button" className="tpe-crop-trim-step tpe-sub-step-btn" disabled={trStyle.gapPx >= SUBTITLE_TRANSLATION_GAP_BOUNDS.max} aria-label="Move translation further below line" title="Move translation down 1px (Shift+Click: 10px)" onClick={(e) => setTrGap(trStyle.gapPx + (e.shiftKey ? 10 : 1))}>↓</button>
                            {trStyle.gapPx !== 0 && (
                                <button type="button" className="tpe-sub-reset-btn" aria-label="Reset translation gap to 0px" title="Reset translation gap to 0px" onClick={() => setTrGap(0)}>↺</button>
                            )}
                        </div>
                    </div>
                    <SubtitleTypographyControls
                        labelPrefix="Translation"
                        font={trStyle.font}
                        backdrop={trStyle.backdrop}
                        fontSize={trSize}
                        bold={trStyle.bold}
                        color={trStyle.color}
                        onChangeFont={(font) => patchTranslationStyle({ font })}
                        onChangeBackdrop={(backdrop) => patchTranslationStyle({ backdrop })}
                        onChangeSize={(fontSize) => patchTranslationStyle({ fontSize })}
                        onToggleBold={() => patchTranslationStyle({ bold: !trStyle.bold })}
                        onChangeColor={(color) => patchTranslationStyle({ color })}
                    />
                </div>
            )}
        </div>
    );
};
