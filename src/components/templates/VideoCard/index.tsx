"use client";

import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import Image from "next/image";
import {
    type VideoDraft,
    type ResolvedSubtitleTrack,
    SUBTITLE_FONT_OPTIONS,
    SUBTITLE_COLOR_OPTIONS,
    clamp,
    canCarryOutroAudio,
    evaluateHeadingPresence,
    getActiveSceneAtTime,
    getActiveSourceCrop,
    getLastVisibleScene,
    getMasterClipDuration,
    getSceneBoundaries,
    getTotalVideoDuration,
    getHookTransitionFade,
    getSceneLocalMediaTime,
    isCustomVideoScene,
    resolveEffectiveSceneMedia,
    resolveHookLinkedScene,
    resolveSceneHeadingTiming,
    wrapMediaTime,
    resolveSubtitleFontSize,
    getSubtitleHorizontalMargins,
    getSubtitleOffsetY,
    getSubtitleTranslationVerticalLayout,
    getSubtitleVerticalLayout,
    getPrimarySubtitleTrack,
    getSecondarySubtitleTrack,
    isUrduFontId,
    shouldShowSceneSubtitles,
    findSubtitleAtMediaTime,
    getDualSpeakerLines,
    SPEAKER_2_HEX,
    getOutroSheenTime,
    interpolateKeyframe,
    isSharedReHookScene,
    getVideoHeadingPreset,
    getVideoHeadingOffsetY,
    getVideoHeadingScrim,
    getDefaultVideoFraming,
    has45LetterboxFraming,
    is45LetterboxZoom,
    resolveVideoGrade,
    resolveVideoSharpen,
    type TimelineScene,
} from "@/types/news";
import { VIDEO_FORMAT_CONFIGS } from "@/config/omnichannel";
import { TPEVectorLogo, type LogoExportMask, type LogoMotionConfig } from "../TPEVectorLogo";
import { HighlightedText } from "../NewsCard/HighlightedText";
import { PlayIcon } from "../../icons/TPEIcons";
import { VideoOutroCard } from "./VideoOutroCard";
import { AmbientBlurStack } from "./AmbientBlurStack";
import { useVideoElementSync } from "./useVideoElementSync";
import { useSmoothFramingLoop } from "./useSmoothFramingLoop";
import { shouldUseStandbyDeck } from "./dualDeckHelpers";
import {
    PROGRESS_BAR_HEIGHT_PX,
    compute45FrameLayout,
    computeActiveCropMediaBox,
    computeAmbientCropInto,
    computeFullBleedLayout,
    computeKenBurnsMul,
    computeProgressBarY,
    getInitialMediaAspect,
    resolvePresetLayout,
    sanitizeAspect,
    shouldHide45HeadingScrim,
} from "./videoCardGeometry";
import { useMediaQuery } from "@/app/admin/hooks/useMediaQuery";
import { classifyPlaybackProfile, extractKeyframeTimesFromFrameIndex } from "@/app/admin/utils/clientMediaInspector";
import type { LivePlaybackClock } from "@/app/admin/utils/livePlaybackClock";

const IMAGE_URL_RE = /\.(png|jpe?g|webp|gif|svg|avif)(\?.*)?$/i;
const INGEST_PCT_RE = /(\d{1,3})%/;
const URDU_SCRIPT_RE = /[\u0600-\u06FF]/;
const BG_BLUR_FILTER = 'blur(25px) brightness(0.38) saturate(1.18)';

const appendIngestQuery = (url: string, param: string): string => `${url}${url.includes('?') ? '&' : '?'}${param}`;

const resolveVideoCardSceneCopy = (
    draft: VideoDraft,
    sceneIndex: number,
    activeScene: TimelineScene | null | undefined,
    isOutro: boolean
) => {
    if (isOutro) return { headlineText: "", subtitleText: "" };
    const textScene = isSharedReHookScene(draft.scenes, sceneIndex) ? (draft.scenes?.[0] ?? activeScene) : activeScene;
    return {
        headlineText: textScene ? (textScene.title ?? "") : (draft.headline ?? ""),
        subtitleText: textScene ? (textScene.subtitle ?? "") : (draft.subtitle ?? ""),
    };
};

export interface VideoExportMotionMask extends LogoExportMask {
    hideSlashes?: boolean;
    hideHeading?: boolean;
    headingOnly?: boolean;
}

interface VideoCardProps {
    draft: VideoDraft;
    isPlaying?: boolean;
    isScrubbing?: boolean;
    exactScrub?: boolean;
    playbackMode?: 'play-all' | 'loop-angle';
    currentTime?: number;
    seekNonce?: number;
    isMuted?: boolean;
    isLoadingStream?: boolean;
    ingestStatus?: string | null;
    onTimeUpdate?: (current: number, duration: number) => void;
    onTogglePlay?: () => void;
    onRegisterAudioUnlock?: (unlock: (() => void) | null) => void;
    onMediaAspectChange?: (aspect: number) => void;
    companionAudioUrl?: string;
    overlayOnly?: boolean;
    overlaySceneIndex?: number;
    exportMotionMask?: VideoExportMotionMask;
    showSafeZones?: boolean;
    pausedFramingOverride?: { zoom: number; posX: number; posY: number; panY?: number };
    starPreviewNonce?: number;
    sheenPreviewNonce?: number;
    liveClock?: LivePlaybackClock;
}

interface OverlayLayersProps {
    draft: VideoDraft;
    activeScene: TimelineScene | null | undefined;
    isOutro: boolean;
    is45: boolean;
    is916: boolean;
    currentTime: number;
    headlineText: string;
    subtitleText: string;
    topScrimHidden: boolean;
    topScrimRef?: React.RefObject<HTMLDivElement | null>;
    headingScrimHidden: boolean;
    headingScrimRef?: React.RefObject<HTMLDivElement | null>;
    liveMediaLoop?: boolean;
    animateWordmark: boolean;
    wordmarkStartTime: number;
    logoMotionConfig: LogoMotionConfig;
    logoWordmarkDriveRef?: React.RefObject<((elapsedSec: number) => void) | null>;
    headingLayerRef?: React.RefObject<HTMLDivElement | null>;
    headingLayerStyle?: React.CSSProperties;
    headingTimed?: boolean;
    exportMotionMask?: VideoExportMotionMask;
    hideSubtitles?: boolean;
}

interface VideoSubtitleOverlayProps {
    draft: VideoDraft;
    activeScene: TimelineScene | null | undefined;
    isOutro: boolean;
    currentTime: number;
    hideSubtitles: boolean;
}

const SubtitleTrackLayer: React.FC<{
    draft: VideoDraft;
    track: ResolvedSubtitleTrack;
    mediaTime: number;
    hasTrackTranslations: boolean;
}> = ({ draft, track, mediaTime, hasTrackTranslations }) => {
    const activeSubtitle = track.subtitles.length
        ? findSubtitleAtMediaTime(track.subtitles, mediaTime)
        : undefined;
    if (!activeSubtitle) return null;

    const ccMargins = getSubtitleHorizontalMargins(draft.aspectRatio, track.ignoreSafeZone);
    const offsetY = getSubtitleOffsetY(track.offsetYByRatio, draft.aspectRatio, track.position);
    const ccFontSize = resolveSubtitleFontSize({ aspectRatio: draft.aspectRatio, subtitleFontSize: track.fontSize });
    const ccFontOpt = SUBTITLE_FONT_OPTIONS[track.font] || SUBTITLE_FONT_OPTIONS["plus-jakarta"];
    const ccFontFamily = ccFontOpt.cssFamily;
    const usesDedicatedUrduFont = isUrduFontId(track.font);
    const baseLineHeight = ccFontOpt.assScale;
    const urduLineHeight = usesDedicatedUrduFont ? baseLineHeight : SUBTITLE_FONT_OPTIONS["noto-nastaliq"].assScale;
    const urduFontFamily = usesDedicatedUrduFont ? ccFontFamily : SUBTITLE_FONT_OPTIONS["noto-nastaliq"].cssFamily;
    const baseColor = SUBTITLE_COLOR_OPTIONS[track.color]?.cssColor || '#FFFFFF';
    const altSpeakerColor = track.color === 'gold' ? '#FFFFFF' : SPEAKER_2_HEX;
    const dualLines = getDualSpeakerLines(activeSubtitle.text);
    const hasUrduCaption = URDU_SCRIPT_RE.test(activeSubtitle.text);
    const effectiveParentLineHeight = track.isUrduTrack || hasUrduCaption ? urduLineHeight : baseLineHeight;

    const seamLayout = hasTrackTranslations
        ? getSubtitleTranslationVerticalLayout(draft.aspectRatio, track.position, offsetY, ccFontSize, effectiveParentLineHeight, track.translation.gapPx)
        : null;
    const ccVertical = seamLayout
        ? seamLayout.parent
        : getSubtitleVerticalLayout(draft.aspectRatio, track.position, offsetY, track.grow);

    const translationText = activeSubtitle.translation?.trim() ?? "";
    const trStyle = track.translation;
    const trFontOpt = SUBTITLE_FONT_OPTIONS[trStyle.font] || SUBTITLE_FONT_OPTIONS["plus-jakarta"];
    const trFontSize = resolveSubtitleFontSize({ aspectRatio: draft.aspectRatio, subtitleFontSize: trStyle.fontSize });
    const trHasUrdu = translationText.length > 0 && URDU_SCRIPT_RE.test(translationText);
    const trColor = SUBTITLE_COLOR_OPTIONS[trStyle.color]?.cssColor || '#FFFFFF';
    const trFontFamily = trHasUrdu && !isUrduFontId(trStyle.font)
        ? SUBTITLE_FONT_OPTIONS["noto-nastaliq"].cssFamily
        : trFontOpt.cssFamily;
    const trLineHeight = trHasUrdu && !isUrduFontId(trStyle.font)
        ? SUBTITLE_FONT_OPTIONS["noto-nastaliq"].assScale
        : trFontOpt.assScale;

    return (
        <>
            <div className="tpe-video-subtitle-wrap" style={{ insetInlineStart: `${ccMargins.left}px`, insetInlineEnd: `${ccMargins.right}px`, [ccVertical.anchor]: `${ccVertical.marginPx}px` }}>
                <span
                    dir="auto"
                    className="tpe-video-caption"
                    data-backdrop={track.backdrop}
                    style={{
                        color: track.speakerColor && !dualLines && activeSubtitle.speaker === 2 ? altSpeakerColor : baseColor,
                        fontFamily: !dualLines && hasUrduCaption ? urduFontFamily : ccFontFamily, fontSize: `${ccFontSize}px`, fontWeight: track.bold ? 700 : 400,
                        lineHeight: !dualLines && hasUrduCaption ? urduLineHeight : baseLineHeight,
                        ...(hasUrduCaption ? { letterSpacing: '0px' } : {}),
                    }}
                >
                    {dualLines
                        ? dualLines.map((line, idx) => {
                            const lineIsUrdu = URDU_SCRIPT_RE.test(line);
                            return (
                                <span key={idx} dir="auto" className="tpe-video-caption-dual" style={{ color: track.speakerColor && idx > 0 ? altSpeakerColor : baseColor, fontFamily: lineIsUrdu ? urduFontFamily : ccFontFamily, lineHeight: lineIsUrdu ? urduLineHeight : baseLineHeight, ...(lineIsUrdu ? { letterSpacing: '0px' } : {}) }}>{line}</span>
                            );
                        })
                        : activeSubtitle.text.trim()}
                </span>
            </div>
            {seamLayout && translationText && (
                <div className="tpe-video-subtitle-wrap" style={{ insetInlineStart: `${ccMargins.left}px`, insetInlineEnd: `${ccMargins.right}px`, [seamLayout.translation.anchor]: `${seamLayout.translation.marginPx}px` }}>
                    <span
                        dir="auto"
                        className="tpe-video-caption"
                        data-backdrop={trStyle.backdrop}
                        style={{
                            color: trColor,
                            fontFamily: trFontFamily,
                            fontSize: `${trFontSize}px`,
                            fontWeight: trStyle.bold ? 700 : 400,
                            lineHeight: trLineHeight,
                            ...(trHasUrdu ? { letterSpacing: '0px' } : {}),
                        }}
                    >
                        {translationText}
                    </span>
                </div>
            )}
        </>
    );
};

const VideoSubtitleOverlay: React.FC<VideoSubtitleOverlayProps> = ({
    draft, activeScene, isOutro, currentTime, hideSubtitles,
}) => {
    if (hideSubtitles || isOutro) return null;
    const track1 = getPrimarySubtitleTrack(draft);
    const track2 = getSecondarySubtitleTrack(draft);
    const customSubSource = isCustomVideoScene(activeScene)
        ? activeScene
        : resolveHookLinkedScene(draft.scenes, activeScene);
    const track1ForScene = customSubSource ? { ...track1, subtitles: customSubSource.subtitles || [] } : track1;
    const track2ForScene = track2 ? (customSubSource ? { ...track2, subtitles: customSubSource.secondarySubtitles || [] } : track2) : null;
    const show1 = track1ForScene.subtitles.length > 0 && shouldShowSceneSubtitles(activeScene, track1.enabled, draft.scenes);
    const show2 = Boolean(track2ForScene && track2ForScene.subtitles.length > 0 && shouldShowSceneSubtitles(activeScene, track2ForScene.enabled, draft.scenes));
    if (!show1 && !show2) return null;
    const hasTr1 = show1 && track1ForScene.subtitles.some((s) => Boolean(s.translation?.trim()));
    const hasTr2 = Boolean(show2 && track2ForScene && track2ForScene.subtitles.some((s) => Boolean(s.translation?.trim())));

    let mediaTime: number;
    if (customSubSource && activeScene) {
        const scenes = draft.scenes || [];
        const scIdx = scenes.findIndex((s) => s.id === activeScene.id);
        const sceneStart = scIdx >= 0 ? (getSceneBoundaries(scenes)[scIdx]?.start ?? 0) : 0;
        mediaTime = getSceneLocalMediaTime({ ...activeScene, mediaDuration: customSubSource.mediaDuration }, currentTime, sceneStart);
    } else {
        mediaTime = wrapMediaTime(draft, currentTime, getMasterClipDuration(draft));
    }
    return (
        <>
            {show1 && <SubtitleTrackLayer draft={draft} track={track1ForScene} mediaTime={mediaTime} hasTrackTranslations={hasTr1} />}
            {show2 && track2ForScene && <SubtitleTrackLayer draft={draft} track={track2ForScene} mediaTime={mediaTime} hasTrackTranslations={hasTr2} />}
        </>
    );
};

/** Shared broadcast graphics layer rendered identically in live preview and off-screen FFmpeg overlay PNG exports. */
const VideoCardOverlayLayers: React.FC<OverlayLayersProps> = ({
    draft, activeScene, isOutro, is45, is916, currentTime, headlineText, subtitleText,
    topScrimHidden, topScrimRef, headingScrimHidden, headingScrimRef, liveMediaLoop = false, animateWordmark, wordmarkStartTime, logoMotionConfig, logoWordmarkDriveRef, headingLayerRef, headingLayerStyle, headingTimed = false, exportMotionMask, hideSubtitles = false,
}) => {
    const textKey = `${headlineText}::${subtitleText}`;
    const creditText = activeScene?.creditName || draft.creditName;
    const sourceText = activeScene?.sourceName || draft.sourceName;
    const preset = getVideoHeadingPreset(draft, draft.aspectRatio);
    const headingOffsetY = getVideoHeadingOffsetY(draft, draft.aspectRatio);
    const scrimMode = getVideoHeadingScrim(draft);
    const showHeadingScrim = scrimMode !== "off";
    const presetLayout = resolvePresetLayout(is45, is916, preset, headingOffsetY);
    const showChrome = !exportMotionMask?.headingOnly;
    const showHeading = !exportMotionMask?.hideHeading;
    const skipKineticEntry = Boolean(headingTimed && resolveSceneHeadingTiming(activeScene).hasCustomStart);

    const narrativeBlocks = (
        <>
            {headlineText && (
                <div key={`headline-${is45 ? '45' : 'full'}-${textKey}`} dir="auto" className={skipKineticEntry ? "tpe-news-h1 tpe-video-headline" : "tpe-news-h1 tpe-kinetic-in tpe-video-headline"} style={URDU_SCRIPT_RE.test(headlineText) ? { letterSpacing: '0em' } : undefined}>
                    <HighlightedText text={headlineText} />
                </div>
            )}
            {subtitleText && (
                <div key={`subtitle-${is45 ? '45' : 'full'}-${textKey}`} dir="auto" className={skipKineticEntry ? "tpe-video-subtitle" : "tpe-kinetic-in-delayed tpe-video-subtitle"}>
                    <HighlightedText text={subtitleText} />
                </div>
            )}
        </>
    );

    return (
        <>
            {/* Subtle Top Safe-Zone Scrim (kept mounted and hidden via visibility when 4:5 top blur is active) */}
            {showChrome && <div ref={topScrimRef} aria-hidden="true" className="tpe-video-top-scrim" style={liveMediaLoop ? undefined : { visibility: topScrimHidden ? 'hidden' : 'visible' }} />}

            {/* Branding Overlay */}
            {showChrome && (
                <div className="tpe-branding-overlay tpe-flex-row">
                    <div className="tpe-brand-left" translate="no">
                        <TPEVectorLogo scale={1.8} showWordmark={true} animateWordmark={animateWordmark} wordmarkStartTime={wordmarkStartTime} externalDriveRef={logoWordmarkDriveRef} motionConfig={logoMotionConfig} exportMask={exportMotionMask} />
                    </div>
                    <div className="tpe-brand-right tpe-flex-col">
                        <div className="tpe-category-tag" dir="auto"><span className="tpe-slash" aria-hidden="true" style={exportMotionMask?.hideSlashes ? { visibility: 'hidden' } : undefined}><span className="tpe-slash-1">/</span><span className="tpe-slash-2">/</span></span> {draft.category || "ANALYSIS"}</div>
                        <div className="tpe-watermark" translate="no"><span className="tpe-at-glyph">@</span>thePakistanEdit</div>
                    </div>
                </div>
            )}

            {/* Narrative Layer (wraps scrim + headline + subheading for unified per-scene IN/OUT timing) */}
            {showHeading && (
                <div
                    ref={headingLayerRef}
                    className="tpe-full-absolute tpe-video-heading-layer"
                    data-heading-timed={headingTimed || undefined}
                    data-scrim-active={showHeadingScrim && !headingScrimHidden ? "true" : undefined}
                    style={headingLayerStyle}
                >
                    {(headlineText || subtitleText) && (
                        is45 ? (
                            <>
                                {showHeadingScrim && (
                                    <div
                                        ref={headingScrimRef}
                                        aria-hidden="true"
                                        className="tpe-video-scrim"
                                        data-preset={preset}
                                        data-scrim={scrimMode}
                                        style={liveMediaLoop ? undefined : { visibility: headingScrimHidden ? 'hidden' : 'visible' }}
                                    />
                                )}
                                <div className="tpe-video-narrative-45" style={{ top: presetLayout.top, bottom: presetLayout.bottom, justifyContent: presetLayout.justify }}>
                                    {narrativeBlocks}
                                </div>
                            </>
                        ) : (
                            <>
                                {showHeadingScrim && <div aria-hidden="true" className="tpe-video-scrim" data-preset={preset} data-scrim={scrimMode} />}
                                <div className="tpe-news-inner tpe-flex-col tpe-full-absolute tpe-video-bulletin-inner" style={{ justifyContent: presetLayout.justify, paddingBlockStart: presetLayout.top, paddingBlockEnd: presetLayout.bottom }}>
                                    <div className="tpe-video-bulletin-group">{narrativeBlocks}</div>
                                </div>
                            </>
                        )
                    )}
                </div>
            )}

            {/* Live Voice-Detected Caption Overlay */}
            {showChrome && <VideoSubtitleOverlay draft={draft} activeScene={activeScene} isOutro={isOutro} currentTime={currentTime} hideSubtitles={hideSubtitles} />}

            {/* Footer: Footage & Source */}
            {showChrome && (creditText || sourceText) && (
                <div className="tpe-news-footer tpe-video-footer tpe-flex-row">
                    <div className="tpe-metadata-cluster tpe-flex-row">
                        {sourceText && <span dir="auto"><span className="tpe-meta-label">{draft.sourcePrefix || "SOURCE:"}</span> <HighlightedText text={sourceText} /></span>}
                    </div>
                    <div className="tpe-metadata-cluster tpe-flex-row tpe-video-footer-end">
                        {creditText && <span dir="auto"><span className="tpe-meta-label">{draft.creditPrefix || "CREDIT:"}</span> <HighlightedText text={creditText} /></span>}
                    </div>
                </div>
            )}
        </>
    );
};

const buildLogoMotionConfigs = (
    draft: Pick<
        VideoDraft,
        "enableMotion" | "enableLogo" | "motionWordmark" | "starCues" | "sheenCues" | "sheenDirection" |
        "outroSheen" | "outroSheenDirection" | "starMorphDuration" | "starHoldDuration" |
        "starScale" | "starSpinMode" | "starSequence" | "starHoldFeel"
    >,
    previewNonce: number,
    sheenPreviewNonce: number
): { logoMotionConfig: LogoMotionConfig; outroMotionConfig: LogoMotionConfig } => {
    const motionEnabled = draft.enableMotion !== false;
    const logoMotionConfig: LogoMotionConfig = {
        enableLogo: motionEnabled && draft.enableLogo !== false, enableWordmark: motionEnabled && draft.motionWordmark !== false,
        starCues: draft.starCues, sheenCues: draft.sheenCues, morphDuration: draft.starMorphDuration, holdDuration: draft.starHoldDuration,
        starScale: draft.starScale, spinMode: draft.starSpinMode, sequence: draft.starSequence,
        holdFeel: draft.starHoldFeel, sheenDirection: draft.sheenDirection, previewNonce, sheenPreviewNonce,
    };
    const outroSheenDir = draft.outroSheenDirection ?? draft.sheenDirection ?? "ltr";
    const outroMotionConfig: LogoMotionConfig = {
        ...logoMotionConfig,
        sheenDirection: outroSheenDir,
        starCues: [{ id: "outro-star", time: 0 }],
        sheenCues: draft.enableMotion !== false && draft.outroSheen !== false
            ? [{ id: "outro-sheen", time: getOutroSheenTime(logoMotionConfig), direction: outroSheenDir }]
            : undefined,
    };
    return { logoMotionConfig, outroMotionConfig };
};

/** Zero-playback-hook export surface for `<VideoCard overlayOnly />` (avoids ~135 media/rAF/canvas hooks per PNG capture). */
const VideoCardOverlayOnly: React.FC<VideoCardProps> = ({ draft, isPlaying = false, currentTime = 0, overlaySceneIndex, pausedFramingOverride, starPreviewNonce = 0, sheenPreviewNonce = 0, exportMotionMask }) => {
    const dimensions = VIDEO_FORMAT_CONFIGS[draft.aspectRatio] ?? VIDEO_FORMAT_CONFIGS['9:16'];
    const is916 = draft.aspectRatio === '9:16';
    const is45 = draft.aspectRatio === '4:5';
    const explicitScene = overlaySceneIndex !== undefined && overlaySceneIndex >= 0 ? draft.scenes?.[overlaySceneIndex] : undefined;
    const { scene: activeScene, isOutro, sceneIndex } = explicitScene
        ? { scene: explicitScene, isOutro: false, sceneIndex: overlaySceneIndex! }
        : getActiveSceneAtTime(draft, currentTime);
    const defaultFraming = getDefaultVideoFraming(draft, draft.aspectRatio);
    const cardFraming = pausedFramingOverride ?? (draft.keyframes?.length ? interpolateKeyframe(draft.keyframes, currentTime, defaultFraming) : defaultFraming);
    const resolvedSceneMedia = resolveEffectiveSceneMedia(draft.scenes, activeScene);
    const useMasterCrop = !resolvedSceneMedia.mediaUrl || resolvedSceneMedia.mediaUrl === draft.videoUrl;
    const layout45 = is45 ? compute45FrameLayout(dimensions, getInitialMediaAspect(useMasterCrop ? draft : { sourceMediaInfo: draft.sourceMediaInfo, cropBlackBars: false }), cardFraming) : null;
    const topOffsetY = layout45?.topY ?? 0;
    const headingScrimHidden = shouldHide45HeadingScrim(
        is45,
        getVideoHeadingScrim(draft),
        getVideoHeadingPreset(draft, draft.aspectRatio),
        getVideoHeadingOffsetY(draft, draft.aspectRatio),
        topOffsetY,
        layout45?.botInset ?? 0
    );
    const { headlineText, subtitleText } = resolveVideoCardSceneCopy(draft, sceneIndex, activeScene, isOutro);
    const { logoMotionConfig, outroMotionConfig } = buildLogoMotionConfigs(draft, starPreviewNonce, sheenPreviewNonce);

    return (
        <div
            className="tpe-news-card" data-slide-type="bulletin" data-platform="tiktok" data-ratio={draft.aspectRatio} data-motion="off"
            data-playing={isPlaying ? 'true' : 'false'} data-overlay-only="true" data-step={1}
            style={{ '--card-w': `${dimensions.width}px`, '--card-h': `${dimensions.height}px` } as React.CSSProperties}
        >
            {isOutro && <VideoOutroCard outroCta={draft.outroCta} outroPrompt={draft.outroPrompt} outroKicker={draft.outroKicker} outroFiledUnder={draft.outroFiledUnder} aspectRatio={draft.aspectRatio} enableMotion={false} motionConfig={outroMotionConfig} exportMask={exportMotionMask} />}
            <div className="tpe-full-absolute tpe-flex-col tpe-video-stage" data-transparent={!isOutro || undefined} data-hidden={isOutro || undefined}>
                <VideoCardOverlayLayers
                    draft={draft} activeScene={activeScene} isOutro={isOutro} is45={is45} is916={is916} currentTime={currentTime}
                    headlineText={headlineText} subtitleText={subtitleText}
                    topScrimHidden={is45 && draft.enableAmbientBlur !== false && topOffsetY > 2}
                    headingScrimHidden={headingScrimHidden}
                    animateWordmark={false} wordmarkStartTime={0} logoMotionConfig={logoMotionConfig} exportMotionMask={exportMotionMask} hideSubtitles={true}
                />
            </div>
        </div>
    );
};

/** Interactive broadcast video monitor supporting 4:5 Contain, 9:16 Full-Bleed, and 16:9 Landscape formats. */
const VideoCardInteractive: React.FC<VideoCardProps> = ({
    draft, isPlaying = false, isScrubbing = false, exactScrub = false, playbackMode = 'play-all', currentTime = 0, seekNonce = 0,
    isMuted = false, isLoadingStream = false, ingestStatus = null, onTimeUpdate, onTogglePlay,
    onRegisterAudioUnlock, onMediaAspectChange, companionAudioUrl, showSafeZones = false, pausedFramingOverride, starPreviewNonce = 0, sheenPreviewNonce = 0, liveClock,
}) => {
    const dimensions = VIDEO_FORMAT_CONFIGS[draft.aspectRatio] ?? VIDEO_FORMAT_CONFIGS['9:16'];
    const is916 = draft.aspectRatio === '9:16';
    const is45 = draft.aspectRatio === '4:5';
    const grade = resolveVideoGrade(draft);
    const rawGradeId = useId();
    const gradeFilterId = `tpe-grade-${rawGradeId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
    const gradeFilterCss = grade.isNeutral ? undefined : `url(#${gradeFilterId})`;
    const [mediaNaturalAspect, setMediaNaturalAspect] = useState<number>(() => getInitialMediaAspect(draft));
    const handleAspectDetected = (aspect: number) => {
        if (!Number.isFinite(aspect) || aspect <= 0) return;
        setMediaNaturalAspect(aspect);
        onMediaAspectChange?.(aspect);
    };
    const safeAspect = sanitizeAspect(mediaNaturalAspect);

    const { scene: activeScene, isOutro, sceneIndex } = getActiveSceneAtTime(draft, currentTime);
    const outroAudioCarryActive = isOutro && canCarryOutroAudio(draft);
    const lastScene = getLastVisibleScene(draft.scenes)?.scene ?? null;
    const effectiveMediaScene = outroAudioCarryActive ? lastScene : activeScene;
    const resolvedEffectiveMedia = resolveEffectiveSceneMedia(draft.scenes, effectiveMediaScene);
    const hasMedia = Boolean(resolvedEffectiveMedia.mediaUrl || draft.videoUrl);
    const videoSrc = resolvedEffectiveMedia.mediaUrl || draft.videoUrl || "";
    const effectiveMuted = draft.isMuted ?? isMuted;

    const sceneStart = isOutro ? 0 : (getSceneBoundaries(draft.scenes)[sceneIndex]?.start ?? 0);
    const sceneDuration = activeScene?.duration || 10;
    const isLiveLoopActive = isPlaying && !isScrubbing;
    const isLiveMediaLoop = isLiveLoopActive && !isOutro;
    const staticFramingTime = isLiveLoopActive ? sceneStart : currentTime;

    const isImage = effectiveMediaScene?.mediaType === 'image' || (Boolean(videoSrc) && (videoSrc.startsWith('data:image') || IMAGE_URL_RE.test(videoSrc)));
    const hasVideoElement = !isImage && hasMedia;
    const isMasterMedia = !resolvedEffectiveMedia.mediaUrl || resolvedEffectiveMedia.mediaUrl === draft.videoUrl;
    const activeCrop = isMasterMedia && !isImage ? getActiveSourceCrop(draft) : undefined;
    const activeSrcW = isMasterMedia ? draft.sourceMediaInfo?.width : (resolvedEffectiveMedia.linkedScene?.mediaWidth ?? effectiveMediaScene?.mediaWidth);
    const activeSrcH = isMasterMedia ? draft.sourceMediaInfo?.height : (resolvedEffectiveMedia.linkedScene?.mediaHeight ?? effectiveMediaScene?.mediaHeight);
    const sharpen = isImage
        ? { mode: "off" as const, tier: "unknown" as const, pct: 0, casStrength: 0, denoiseFilter: null, isActive: false }
        : resolveVideoSharpen(draft, activeSrcW, activeSrcH);
    const mediaFilterId = `tpe-media-${rawGradeId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
    const mediaFilterCss = sharpen.isActive ? `url(#${mediaFilterId})` : gradeFilterCss;
    const sharpK = sharpen.isActive ? sharpen.casStrength * 0.55 : 0;
    const effectiveAspect = activeCrop ? sanitizeAspect(activeCrop.width / activeCrop.height) : safeAspect;
    const kenBurnsMul = computeKenBurnsMul(isImage, staticFramingTime, sceneStart, sceneDuration);

    const defaultFraming = getDefaultVideoFraming(draft, draft.aspectRatio);
    const cardFraming = pausedFramingOverride ?? (draft.keyframes?.length ? interpolateKeyframe(draft.keyframes, staticFramingTime, defaultFraming) : defaultFraming);
    const layout45 = is45 ? compute45FrameLayout(dimensions, effectiveAspect, cardFraming, kenBurnsMul) : null;
    const layoutFull = is45 ? null : computeFullBleedLayout(dimensions, effectiveAspect, cardFraming, kenBurnsMul);

    const effectiveScale = layout45 ? layout45.effScale : (layoutFull?.finalScale ?? 1);
    const containerHeightPx = layout45 ? layout45.containerH : dimensions.height;
    const H_contain = layout45 ? layout45.H_cont : dimensions.height;
    const panXShift = layout45 ? layout45.panX : 0;
    const topOffsetY = layout45 ? layout45.topY : 0;
    const mediaOffsetY45 = layout45 ? layout45.mediaY : 0;

    const has45Letterbox = is45 && has45LetterboxFraming(draft);
    const ambientBlurActive = has45Letterbox && draft.enableAmbientBlur !== false;
    const needsTopAmbient = ambientBlurActive && (
        (is45LetterboxZoom("4:5", defaultFraming.zoom) && defaultFraming.posY < 99.5)
        || Boolean(draft.keyframes?.some((kf) =>
            (is45LetterboxZoom("4:5", kf.zoom) && (kf.posY ?? defaultFraming.posY) < 99.5)
            || (kf.easing === "snap" && kf.pre !== undefined && is45LetterboxZoom("4:5", kf.pre.zoom) && (kf.pre.posY ?? defaultFraming.posY) < 99.5)
        ))
    );
    const ambientVisibility = {
        topVisible: ambientBlurActive && topOffsetY > 2,
        botVisible: ambientBlurActive && topOffsetY + containerHeightPx < dimensions.height - 2,
    };
    const ambientCrop = ambientBlurActive
        ? computeAmbientCropInto(dimensions, H_contain, containerHeightPx, effectiveScale, panXShift, { xFrac: 0, wFrac: 1, yFrac: 0, hFrac: 1 }, cardFraming.panY)
        : { xFrac: 0, wFrac: 1, yFrac: 0, hFrac: 1 };

    const clipWrapperRef = useRef<HTMLDivElement>(null);
    const imageRef = useRef<HTMLImageElement>(null);
    const bgBlurImgRef = useRef<HTMLImageElement>(null);
    const progressWrapRef = useRef<HTMLDivElement>(null);
    const progressBarRef = useRef<HTMLDivElement>(null);
    const fadeOverlayRef = useRef<HTMLDivElement>(null);
    const topAmbientWrapRef = useRef<HTMLDivElement>(null);
    const botAmbientWrapRef = useRef<HTMLDivElement>(null);
    const topScrimRef = useRef<HTMLDivElement>(null);
    const headingScrimRef = useRef<HTMLDivElement>(null);
    const headingLayerRef = useRef<HTMLDivElement>(null);
    const logoWordmarkDriveRef = useRef<((elapsedSec: number) => void) | null>(null);

    const isCompactOrTouch = useMediaQuery("(max-width: 900px), (pointer: coarse)");
    const activeMediaInfo = isMasterMedia ? draft.sourceMediaInfo : undefined;
    const playbackProfile = classifyPlaybackProfile(activeMediaInfo, isCompactOrTouch, videoSrc.startsWith('blob:'));
    const useDecoupledAudioLock = hasVideoElement && playbackProfile === 'decoupled-audio-lock';
    const isServerIngest = videoSrc.startsWith('/api/video/ingest');
    const previewVideoSrc = isMasterMedia && isServerIngest && Boolean(draft.sourceMediaInfo?.hasPreviewProxy)
        ? appendIngestQuery(videoSrc, 'track=preview')
        : videoSrc;
    const companionAudioSrc = isServerIngest ? appendIngestQuery(videoSrc, 'track=audio') : (isMasterMedia && companionAudioUrl ? companionAudioUrl : videoSrc);
    const standbyVideoSrc = isServerIngest ? appendIngestQuery(previewVideoSrc, 'deck=standby') : previewVideoSrc;
    const keyframeTimes = useMemo(() => (
        isMasterMedia
            ? (draft.sourceKeyframeTimes ?? extractKeyframeTimesFromFrameIndex(draft.sourceFrameIndex))
            : undefined
    ), [isMasterMedia, draft.sourceKeyframeTimes, draft.sourceFrameIndex]);
    const useStandbyDeck = hasVideoElement && shouldUseStandbyDeck(draft, isCompactOrTouch);

    const {
        videoRef, standbyVideoRef, companionAudioRef, activeVideoRef, audioOutputRef, engineStateRef,
        currentTimeRef, ambientCropRef, ambientVisibilityRef, isCameraGlidingRef, ambientCanvases,
        isCompanionFallback, unlockCompanionAudio, handleCompanionAudioError, handleCompanionAudioEnded,
        handleCompanionAudioLoadedMetadata, refreshAmbientGlow, paintAmbientOnGlide, handleLoadedMetadata,
        handleStandbyLoadedMetadata, handleTimeUpdate, handleEnded, handleMediaError,
    } = useVideoElementSync({
        draft, videoSrc: previewVideoSrc, hasVideoElement, isMasterMedia, isPlaying, isScrubbing, exactScrub, isOutro, outroAudioCarry: outroAudioCarryActive, playbackMode, playbackProfile,
        keyframeTimes, currentTime, seekNonce, useStandbyDeck, effectiveMuted, ambientBlurActive,
        activeCrop, ambientCrop, ambientVisibility, onTimeUpdate, onAspectDetected: handleAspectDetected,
    });

    useEffect(() => {
        if (!onRegisterAudioUnlock) return;
        onRegisterAudioUnlock(unlockCompanionAudio);
        return () => onRegisterAudioUnlock(null);
    }, [onRegisterAudioUnlock, unlockCompanionAudio]);

    useSmoothFramingLoop({
        draft, activeSceneId: activeScene?.id, is45, is916, isImage, hasActiveCrop: Boolean(activeCrop), isPlaying, isScrubbing, isOutro, currentTime, sceneStart, sceneDuration,
        mediaNaturalAspect: effectiveAspect, dimensions, liveTimelineTimeRef: currentTimeRef, ambientCropRef, ambientVisibilityRef, isCameraGlidingRef,
        videoRef: activeVideoRef, audioOutputRef, engineStateRef, imageRef, bgBlurImgRef, clipWrapperRef, progressWrapRef, progressBarRef, fadeOverlayRef, topAmbientWrapRef, botAmbientWrapRef, topScrimRef, headingScrimRef, headingLayerRef, logoWordmarkDriveRef, liveClock, onAmbientGlideFrame: paintAmbientOnGlide,
    });

    const { logoMotionConfig, outroMotionConfig } = buildLogoMotionConfigs(draft, starPreviewNonce, sheenPreviewNonce);

    const { headlineText, subtitleText } = resolveVideoCardSceneCopy(draft, sceneIndex, activeScene, isOutro);
    const headingTiming = resolveSceneHeadingTiming(activeScene);
    const pausedHeading = !isLiveMediaLoop && headingTiming.isTimed
        ? evaluateHeadingPresence(activeScene, currentTime - sceneStart)
        : null;
    const headingLayerStyle: React.CSSProperties = isOutro
        ? { opacity: 0, visibility: 'hidden' }
        : isLiveMediaLoop
            ? (headingTiming.isTimed ? { willChange: 'transform, opacity' } : {})
            : pausedHeading
                ? {
                    opacity: pausedHeading.opacity,
                    transform: `translate3d(0, ${pausedHeading.translateY}px, 0)`,
                    visibility: pausedHeading.visible ? 'visible' : 'hidden',
                }
                : { opacity: 1, transform: 'translate3d(0, 0, 0)', visibility: 'visible' };
    const progressPercent = clamp((currentTime / (getTotalVideoDuration(draft) || 1)) * 100, 0, 100);
    const pinProgressToCanvas = draft.progressBarAnchor === 'canvas';
    const progressBarY = computeProgressBarY(is916, is45, isOutro, dimensions.height, topOffsetY, containerHeightPx, pinProgressToCanvas);
    const hookFade = isLiveMediaLoop ? 0 : getHookTransitionFade(draft, currentTime);

    const coverW = layoutFull?.coverW ?? dimensions.width;
    const coverH = layoutFull?.coverH ?? dimensions.height;
    const srcW = draft.sourceMediaInfo?.width ?? 0;
    const srcH = draft.sourceMediaInfo?.height ?? 0;
    const cropBox45 = is45
        ? (() => {
            const targetCoverH = Math.max(H_contain, dimensions.width / effectiveAspect);
            return computeActiveCropMediaBox(0, 0, dimensions.width, targetCoverH, dimensions.width / 2, 0, srcW, srcH, activeCrop);
        })()
        : null;
    const cropBoxFull = is45
        ? null
        : computeActiveCropMediaBox((dimensions.width - coverW) / 2, (dimensions.height - coverH) / 2, coverW, coverH, dimensions.width / 2, dimensions.height / 2, srcW, srcH, activeCrop);
    const activeBox = is45 ? cropBox45! : cropBoxFull!;
    const mediaBoxStyle: React.CSSProperties = {
        position: 'absolute',
        left: `${activeBox.left}px`,
        top: `${activeBox.top}px`,
        width: `${activeBox.width}px`,
        height: `${activeBox.height}px`,
        objectFit: activeCrop ? 'fill' : 'cover',
        objectPosition: 'center center',
        transformOrigin: `${activeBox.originX}px ${activeBox.originY}px`,
        transition: 'none',
    };
    const isMotionActive = isPlaying || isScrubbing;
    const needsLiveClipPath = has45Letterbox && (isImage || Boolean(activeCrop));
    const needsStaticClipPath = is45 && (isImage || Boolean(activeCrop)) && (topOffsetY > 0.5 || (layout45?.botInset ?? 0) > 0.5);
    const staticTransform = isLiveMediaLoop ? undefined : is45
        ? `translate3d(${panXShift}px, ${mediaOffsetY45}px, 0) scale(${effectiveScale})`
        : `translate3d(${layoutFull?.panX ?? 0}px, ${layoutFull?.panY ?? 0}px, 0) scale(${layoutFull?.finalScale ?? 1})`;
    const activeMediaStyle: React.CSSProperties = { ...mediaBoxStyle, ...(staticTransform ? { transform: staticTransform } : {}), ...(mediaFilterCss ? { filter: mediaFilterCss } : {}), ...(isMotionActive ? { willChange: 'transform' } : {}) };
    const standbyMediaStyle: React.CSSProperties = { ...mediaBoxStyle, ...(staticTransform ? { transform: staticTransform } : {}), ...(mediaFilterCss ? { filter: mediaFilterCss } : {}), pointerEvents: 'none' };
    const sharedVideoProps = {
        width: dimensions.width, height: dimensions.height, crossOrigin: "anonymous" as const, playsInline: true,
        preload: "auto" as const, disablePictureInPicture: true, disableRemotePlayback: true,
        onLoadedData: refreshAmbientGlow, onSeeked: refreshAmbientGlow, onTimeUpdate: handleTimeUpdate, onEnded: handleEnded, onError: handleMediaError,
    };

    const pctMatch = !hasMedia && isLoadingStream && ingestStatus ? INGEST_PCT_RE.exec(ingestStatus) : null;
    const ingestPct = pctMatch ? clamp(Number(pctMatch[1]), 0, 100) : null;

    return (
        <div
            className="tpe-news-card" data-slide-type="bulletin" data-platform="tiktok" data-ratio={draft.aspectRatio}
            data-interactive="true"
            data-motion={draft.enableMotion === false || draft.motionText === false || isScrubbing ? 'off' : 'on'}
            data-playing={isPlaying ? 'true' : 'false'} data-step={1}
            style={{ '--card-w': `${dimensions.width}px`, '--card-h': `${dimensions.height}px` } as React.CSSProperties}
            onClick={() => { if (!onRegisterAudioUnlock) unlockCompanionAudio(); onTogglePlay?.(); }}
        >
            {/* Minimalist 4px Ratio-Aware Progress Line (top on 9:16, directly below 4:5 footage auto-docking at bottom, bottom on 16:9/Outro) */}
            {draft.showProgressBar !== false && (
                <div
                    ref={progressWrapRef}
                    className="tpe-video-progress-wrap"
                    style={{
                        blockSize: `${PROGRESS_BAR_HEIGHT_PX}px`,
                        ...(isLiveLoopActive ? {} : { transform: `translate3d(0, ${progressBarY}px, 0)` }),
                        ...(isMotionActive && is45 ? { willChange: 'transform' } : {}),
                    }}
                >
                    <div
                        ref={progressBarRef}
                        className="tpe-video-progress-bar"
                        data-live={isMotionActive || undefined}
                        style={{
                            ...(isLiveLoopActive ? {} : { transform: `scaleX(${progressPercent / 100})` }),
                            ...(isMotionActive ? { willChange: 'transform' } : {}),
                        }}
                    />
                </div>
            )}

            {isOutro && <VideoOutroCard outroCta={draft.outroCta} outroPrompt={draft.outroPrompt} outroKicker={draft.outroKicker} outroFiledUnder={draft.outroFiledUnder} aspectRatio={draft.aspectRatio} enableMotion={!isScrubbing && draft.enableMotion !== false} motionConfig={outroMotionConfig} />}
            <div className="tpe-full-absolute tpe-flex-col tpe-video-stage" data-hidden={isOutro || undefined}>
                {(!grade.isNeutral || sharpen.isActive) && (
                    <svg aria-hidden="true" width="0" height="0" style={{ position: 'absolute', width: 0, height: 0, pointerEvents: 'none' }}>
                        <defs>
                            {!grade.isNeutral && (
                                <filter id={gradeFilterId} x="0%" y="0%" width="100%" height="100%" colorInterpolationFilters="sRGB">
                                    {grade.contrastPct !== 100 && (
                                        <feComponentTransfer>
                                            <feFuncR type="linear" slope={grade.contrast} intercept={0.5 * (1 - grade.contrast)} />
                                            <feFuncG type="linear" slope={grade.contrast} intercept={0.5 * (1 - grade.contrast)} />
                                            <feFuncB type="linear" slope={grade.contrast} intercept={0.5 * (1 - grade.contrast)} />
                                        </feComponentTransfer>
                                    )}
                                    {grade.gammaPct !== 100 && (
                                        <feComponentTransfer>
                                            <feFuncR type="gamma" amplitude={1} exponent={1 / grade.gamma} offset={0} />
                                            <feFuncG type="gamma" amplitude={1} exponent={1 / grade.gamma} offset={0} />
                                            <feFuncB type="gamma" amplitude={1} exponent={1 / grade.gamma} offset={0} />
                                        </feComponentTransfer>
                                    )}
                                    {grade.saturationPct !== 100 && (
                                        <feColorMatrix type="saturate" values={String(grade.saturation)} />
                                    )}
                                </filter>
                            )}
                            {sharpen.isActive && (
                                <filter id={mediaFilterId} x="0%" y="0%" width="100%" height="100%" colorInterpolationFilters="sRGB">
                                    {grade.contrastPct !== 100 && (
                                        <feComponentTransfer>
                                            <feFuncR type="linear" slope={grade.contrast} intercept={0.5 * (1 - grade.contrast)} />
                                            <feFuncG type="linear" slope={grade.contrast} intercept={0.5 * (1 - grade.contrast)} />
                                            <feFuncB type="linear" slope={grade.contrast} intercept={0.5 * (1 - grade.contrast)} />
                                        </feComponentTransfer>
                                    )}
                                    {grade.gammaPct !== 100 && (
                                        <feComponentTransfer>
                                            <feFuncR type="gamma" amplitude={1} exponent={1 / grade.gamma} offset={0} />
                                            <feFuncG type="gamma" amplitude={1} exponent={1 / grade.gamma} offset={0} />
                                            <feFuncB type="gamma" amplitude={1} exponent={1 / grade.gamma} offset={0} />
                                        </feComponentTransfer>
                                    )}
                                    {grade.saturationPct !== 100 && (
                                        <feColorMatrix type="saturate" values={String(grade.saturation)} />
                                    )}
                                    <feConvolveMatrix
                                        order="3"
                                        kernelMatrix={`0 ${(-sharpK).toFixed(4)} 0 ${(-sharpK).toFixed(4)} ${(1 + 4 * sharpK).toFixed(4)} ${(-sharpK).toFixed(4)} 0 ${(-sharpK).toFixed(4)} 0`}
                                        preserveAlpha="true"
                                        edgeMode="duplicate"
                                    />
                                </filter>
                            )}
                        </defs>
                    </svg>
                )}
                {hasMedia ? (
                    <>
                        {ambientBlurActive && (
                            <div aria-hidden="true" className="tpe-video-ambient-backdrop" style={gradeFilterCss ? { filter: gradeFilterCss } : undefined}>
                                {isImage ? (
                                    <Image
                                        ref={bgBlurImgRef} src={videoSrc} alt="" width={dimensions.width} height={dimensions.height}
                                        unoptimized loading="eager" decoding="sync" crossOrigin="anonymous" referrerPolicy="no-referrer"
                                        style={{
                                            ...mediaBoxStyle,
                                            left: '25%', width: `${dimensions.width / 2}px`, height: `${H_contain / 2}px`,
                                            filter: BG_BLUR_FILTER,
                                            ...(isLiveMediaLoop ? {} : { transform: `translate3d(${panXShift}px, 0, 0) scale(${effectiveScale * 2.16})` }),
                                            ...(isMotionActive ? { willChange: 'transform' } : {}),
                                        }}
                                    />
                                ) : (
                                    <>
                                        {needsTopAmbient && (
                                            <AmbientBlurStack direction="top" translateY={topOffsetY + 4 - dimensions.height} visible={topOffsetY > 2} liveMode={isLiveMediaLoop} wrapperRef={topAmbientWrapRef} farRef={ambientCanvases.topFar} midRef={ambientCanvases.topMid} nearRef={ambientCanvases.topNear} />
                                        )}
                                        <AmbientBlurStack direction="bottom" translateY={Math.max(0, topOffsetY + containerHeightPx - 4)} visible={topOffsetY + containerHeightPx < dimensions.height - 2} liveMode={isLiveMediaLoop} wrapperRef={botAmbientWrapRef} farRef={ambientCanvases.far} midRef={ambientCanvases.mid} nearRef={ambientCanvases.near} />
                                    </>
                                )}
                            </div>
                        )}

                        <div
                            ref={clipWrapperRef}
                            className="tpe-video-clip-wrap"
                            data-transparent={is45 || undefined}
                            style={isLiveMediaLoop
                                ? (needsLiveClipPath ? { willChange: 'clip-path' } : undefined)
                                : {
                                    clipPath: needsStaticClipPath ? `inset(${topOffsetY}px 0 ${layout45?.botInset ?? 0}px 0)` : 'none',
                                    ...(isMotionActive && needsLiveClipPath ? { willChange: 'clip-path' } : {}),
                                }}
                        >
                            {isImage ? (
                                <Image
                                    ref={imageRef} src={videoSrc} alt={headlineText || "Scene visual"} width={dimensions.width} height={dimensions.height}
                                    unoptimized loading="eager" decoding="sync" crossOrigin="anonymous" referrerPolicy="no-referrer"
                                    onLoad={(e) => { if (e.currentTarget.naturalWidth && e.currentTarget.naturalHeight) handleAspectDetected(e.currentTarget.naturalWidth / e.currentTarget.naturalHeight); }}
                                    style={activeMediaStyle}
                                />
                            ) : (
                                <>
                                    <video
                                        ref={videoRef} src={previewVideoSrc} aria-label={draft.headline || "Video preview"}
                                        muted={useDecoupledAudioLock && !isCompanionFallback ? true : effectiveMuted}
                                        onLoadedMetadata={handleLoadedMetadata} style={activeMediaStyle} {...sharedVideoProps}
                                    />
                                    {useDecoupledAudioLock && (
                                        <audio
                                            ref={companionAudioRef} src={companionAudioSrc} preload="auto" crossOrigin="anonymous" muted={effectiveMuted}
                                            onLoadedMetadata={handleCompanionAudioLoadedMetadata} onEnded={handleCompanionAudioEnded} onError={handleCompanionAudioError}
                                            hidden
                                        />
                                    )}
                                    {useStandbyDeck && (
                                        <video
                                            ref={standbyVideoRef} src={standbyVideoSrc} aria-hidden="true" muted
                                            onLoadedMetadata={handleStandbyLoadedMetadata} style={standbyMediaStyle} {...sharedVideoProps}
                                        />
                                    )}
                                </>
                            )}
                        </div>
                        {!isPlaying && (
                            <div aria-hidden="true" className="tpe-video-play-badge" style={is45 ? { insetBlockStart: `${topOffsetY + containerHeightPx / 2 - 34}px` } : undefined}>
                                <PlayIcon width={is45 ? 30 : 32} height={is45 ? 30 : 32} fill="var(--ui-accent)" />
                            </div>
                        )}
                        <div ref={fadeOverlayRef} aria-hidden="true" className="tpe-video-fade-overlay" style={{ ...(isLiveMediaLoop ? { visibility: 'visible' } : { opacity: hookFade, visibility: hookFade > 0.0005 ? 'visible' : 'hidden' }), ...(isMotionActive ? { willChange: 'opacity' } : {}) }} />
                    </>
                ) : (
                    <div className="tpe-video-empty-state" data-loading={isLoadingStream || undefined}>
                        <span className="tpe-tabular-nums">{isLoadingStream ? `⚡ ${ingestStatus || 'LOADING & SYNCING STREAM...'}` : 'NO VIDEO LOADED'}</span>
                        {isLoadingStream && ingestPct !== null && (
                            <div className="tpe-video-ingest-track">
                                <div className="tpe-video-ingest-fill" style={{ transform: `scaleX(${ingestPct / 100})` }} />
                            </div>
                        )}
                    </div>
                )}

                <VideoCardOverlayLayers
                    draft={draft} activeScene={activeScene} isOutro={isOutro} is45={is45} is916={is916} currentTime={currentTime}
                    headlineText={headlineText} subtitleText={subtitleText}
                    topScrimHidden={is45 && draft.enableAmbientBlur !== false && topOffsetY > 2}
                    topScrimRef={topScrimRef}
                    headingScrimHidden={shouldHide45HeadingScrim(
                        is45,
                        getVideoHeadingScrim(draft),
                        getVideoHeadingPreset(draft, draft.aspectRatio),
                        getVideoHeadingOffsetY(draft, draft.aspectRatio),
                        topOffsetY,
                        layout45?.botInset ?? 0
                    )}
                    headingScrimRef={headingScrimRef}
                    headingLayerRef={headingLayerRef}
                    headingLayerStyle={headingLayerStyle}
                    headingTimed={headingTiming.isTimed}
                    liveMediaLoop={isLiveMediaLoop}
                    animateWordmark={isPlaying && (draft.enableMotion !== false || Boolean(draft.sheenCues?.length))}
                    wordmarkStartTime={draft.enableMotion !== false || Boolean(draft.sheenCues?.length) ? currentTime : 0}
                    logoMotionConfig={logoMotionConfig} logoWordmarkDriveRef={logoWordmarkDriveRef}
                />
            </div>
            {showSafeZones && (
                <div aria-hidden="true" className="tpe-video-safe-guides" data-ratio={draft.aspectRatio}>
                    <div className="tpe-safe-frame" />
                    <div className="tpe-safe-rail" />
                    <div className="tpe-safe-bottom" />
                </div>
            )}
        </div>
    );
};

/** Unified video renderer supporting 4:5 Contain, 9:16 Full-Bleed, and 16:9 Landscape formats. */
export const VideoCard: React.FC<VideoCardProps> = (props) =>
    props.overlayOnly ? <VideoCardOverlayOnly {...props} /> : <VideoCardInteractive {...props} />;
