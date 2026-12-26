"use client";

import React, { useEffect, useRef, useState } from "react";
import { del } from "idb-keyval";
import { type PostMode, type VideoDraft, calculatePsychologyPacedScenes, DEFAULT_OUTRO_PROMPT, downloadAllSourceSrtFiles, downloadAllSrtFiles, getSceneRoleLabel, getSubtitleTrackPresence, isSharedReHookScene } from "@/types/news";
import { downloadKeyframesJsonFile } from "@/utils/videoKeyframes";
import { isSafeMediaUrl } from "../utils/domUtils";
import { useElasticFieldFocus } from "../hooks/useElasticFieldFocus";
import { useLatestRef } from "../hooks/useTimelinePrimitives";
import { probeVideoMetadata, resetClipBoundFields } from "../utils/videoIngestHelpers";
import { STORAGE_KEYS } from "../utils/storageKeys";
import { AssetPopoverTray, VideoCreditToolbar, SourcePrefixToolbar, EmojiToolbar, SocialIconBar, hidePopover, useNativePopover } from "./EditorialTools";
import { CommandRibbonMenu, type CommandHistoryController, type CommandProjectController } from "./CommandRibbonMenu";

interface VideoDraftFormProps {
    draft: VideoDraft;
    onChange: (d: VideoDraft) => void;
    onExportOverlay: () => void;
    onExportMP4: () => void;
    onClearVideo: () => void | Promise<void>;
    onReset?: () => void;
    onUploadVideo: (file: File, name?: string) => void | Promise<void>;
    isExporting?: boolean;
    mode: PostMode;
    onModeChange: (mode: PostMode) => void;
    activeSceneIndex?: number;
    isOutro?: boolean;
    history?: CommandHistoryController;
    project?: CommandProjectController;
}

/** Command ribbon interface for Video Post metadata, active scene copy, media upload, and exports. */
export const VideoDraftForm: React.FC<VideoDraftFormProps> = ({
    draft, onChange, onExportOverlay, onExportMP4, onClearVideo, onReset, onUploadVideo, isExporting = false, mode, onModeChange, activeSceneIndex = 0, isOutro = false, history, project,
}) => {
    const { focusedField, setFocusedField, handleHeaderKeyDown, handleToolsBlurCapture } = useElasticFieldFocus();
    const [activeMetaField, setActiveMetaField] = useState<"credit" | "source">("credit");

    const exportPop = useNativePopover();
    const exportMenuRef = useRef<HTMLDivElement>(null);
    const probeAbortRef = useRef<AbortController | null>(null);
    useEffect(() => () => {
        probeAbortRef.current?.abort();
        probeAbortRef.current = null;
    }, []);
    useEffect(() => {
        if (isExporting) hidePopover(exportMenuRef.current);
    }, [isExporting]);

    const isAnchoredReHook = !isOutro && isSharedReHookScene(draft.scenes, activeSceneIndex);
    const textSceneIndex = isAnchoredReHook ? 0 : activeSceneIndex;
    const textScene = !isOutro ? draft.scenes?.[textSceneIndex] : undefined;
    const draftRef = useLatestRef(draft);

    const hasVideo = !!draft.videoUrl;
    const sceneRoleLabel = isOutro ? "🏁 OUTRO" : getSceneRoleLabel(draft.scenes, activeSceneIndex);

    const detectAspectRatioFromMedia = (url: string, videoName: string) => {
        probeAbortRef.current?.abort();
        const ac = new AbortController();
        probeAbortRef.current = ac;
        void probeVideoMetadata(url, ac.signal)
            .then((meta) => {
                if (ac.signal.aborted) return;
                const current = draftRef.current;
                if (!meta || current.videoUrl !== url) return;
                const pacedScenes = calculatePsychologyPacedScenes(meta.duration, current.scenes);
                onChange({ ...current, videoUrl: url, videoName, videoDuration: meta.duration, aspectRatio: meta.aspectRatio, scenes: pacedScenes });
            })
            .catch(() => { /* best-effort metadata probe */ })
            .finally(() => {
                if (probeAbortRef.current === ac) probeAbortRef.current = null;
            });
    };

    const handleFileUpload = (file: File, close: () => void) => {
        close();
        void Promise.resolve(onUploadVideo(file, file.name)).catch((err) => console.error("VIDEO_UPLOAD_ERROR:", err));
    };

    const handleSubmitLink = (raw: string, close: () => void): boolean => {
        const clean = raw.trim();
        if (!isSafeMediaUrl(clean, true)) return false;
        void del(STORAGE_KEYS.VIDEO_BLOB).catch(() => { /* best-effort cleanup */ });
        const videoName = clean.split('/').pop() || "Remote Video";
        onChange({ ...resetClipBoundFields(draft), videoUrl: clean, videoName, videoDuration: undefined });
        detectAspectRatioFromMedia(clean, videoName);
        close();
        return true;
    };

    const handleClearVideo = () => {
        void Promise.resolve(onClearVideo()).catch((err) => console.error("CLEAR_VIDEO_ERROR:", err));
    };

    const updateActiveSceneText = (patch: { title?: string; subtitle?: string }) => {
        const scenes = draft.scenes?.length ? [...draft.scenes] : [];
        if (scenes[textSceneIndex]) scenes[textSceneIndex] = { ...scenes[textSceneIndex]!, ...patch };
        onChange({
            ...draft,
            headline: textSceneIndex === 0 && patch.title !== undefined ? patch.title : draft.headline,
            subtitle: textSceneIndex === 0 && patch.subtitle !== undefined ? patch.subtitle : draft.subtitle,
            scenes,
        });
    };

    const handleHeadlineChange = (val: string) => (isOutro ? onChange({ ...draft, outroCta: val }) : updateActiveSceneText({ title: val }));
    const handleSubtitleChange = (val: string) => (isOutro ? onChange({ ...draft, outroPrompt: val }) : updateActiveSceneText({ subtitle: val }));

    const getElasticProps = (field: string, expandedFlex: number, idleFlex: number) => {
        const isFocused = focusedField === field;
        return {
            className: `tpe-elastic-field-wrapper ${isFocused ? 'tpe-field-expanded' : (focusedField ? 'tpe-field-shrunk' : '')}`,
            style: { flex: isFocused ? expandedFlex : (focusedField ? 0 : idleFlex) },
        };
    };

    const currentHeadlineValue = isOutro ? (draft.outroCta || "") : (textScene ? textScene.title : (draft.headline || ""));
    const currentSubtitleValue = isOutro ? (draft.outroPrompt ?? DEFAULT_OUTRO_PROMPT) : (textScene ? (textScene.subtitle ?? "") : (draft.subtitle || ""));

    const ribbonTextFields = [
        {
            key: 'headline' as const,
            fieldId: 'video-headline',
            ariaLabel: isOutro ? 'Outro closing statement' : 'Scene headline',
            idleFlex: 0.9,
            extraClass: isOutro ? 'tpe-video-ribbon-hl' : 'tpe-uppercase tpe-video-ribbon-hl',
            placeholder: isOutro ? "Outro closing statement..." : `${sceneRoleLabel} HEADLINE...`,
            value: currentHeadlineValue,
            onUpdate: handleHeadlineChange,
        },
        {
            key: 'subtitle' as const,
            fieldId: 'video-subtitle',
            ariaLabel: isOutro ? 'Outro call to action' : 'Scene subtitle',
            idleFlex: 1.15,
            extraClass: isOutro ? 'tpe-video-ribbon-sub tpe-uppercase' : 'tpe-video-ribbon-sub',
            placeholder: isOutro ? "CALL TO ACTION (CLEAR TO HIDE)..." : (activeSceneIndex === 0 ? "Hook subheading / juicy punchline..." : `${sceneRoleLabel} subheading...`),
            value: currentSubtitleValue,
            onUpdate: handleSubtitleChange,
        },
    ];

    const { timelineFileCount, sourceFileCount } = getSubtitleTrackPresence(draft);

    return (
        <div className="tpe-flex-col tpe-draft-form-container">
            <div className="tpe-header-row" data-focused-field={focusedField || undefined} onKeyDown={handleHeaderKeyDown}>
                <CommandRibbonMenu mode={mode} onModeChange={onModeChange} onReset={onReset} disabled={isExporting} history={history} project={project} />

                <div className="tpe-header-main tpe-video-ribbon-main">
                    <div className="tpe-header-tools" onBlurCapture={handleToolsBlurCapture}>
                        <div {...getElasticProps('category', 1.4, 0.45)}>
                            <div className="tpe-flex-row tpe-field-wrap">
                                <input id="input-video-category" aria-label="Category" dir="auto" enterKeyHint="done" autoCapitalize="characters" spellCheck={false} autoComplete="off" className="tpe-input-field tpe-uppercase tpe-video-ribbon-cat" placeholder="CATEGORY" value={draft.category} onChange={(e) => onChange({ ...draft, category: e.target.value })} onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) e.currentTarget.blur(); }} onFocus={() => setFocusedField('category')} />
                            </div>
                        </div>

                        {ribbonTextFields.map((f) => (
                            <React.Fragment key={f.key}>
                                {!focusedField && <span className="tpe-separator-pipe tpe-video-ribbon-pipe" aria-hidden="true">|</span>}
                                <div {...getElasticProps(f.key, 2.4, f.idleFlex)}>
                                    <div className="tpe-flex-row tpe-field-wrap">
                                        <textarea
                                            id={`input-${f.fieldId}`}
                                            aria-label={f.ariaLabel}
                                            dir="auto"
                                            enterKeyHint="enter"
                                            autoCapitalize="sentences"
                                            spellCheck={true}
                                            autoComplete="off"
                                            className={`tpe-input-field tpe-textarea tpe-video-ribbon-ta ${f.extraClass}`}
                                            placeholder={f.placeholder}
                                            value={f.value}
                                            onChange={(e) => f.onUpdate(e.target.value)}
                                            onFocus={() => setFocusedField(f.key)}
                                            rows={1}
                                        />
                                        <div className="tpe-field-tools tpe-video-ribbon-tools">
                                            <EmojiToolbar fieldId={f.fieldId} value={f.value} onUpdate={f.onUpdate} popDirection="down" />
                                        </div>
                                    </div>
                                </div>
                            </React.Fragment>
                        ))}
                    </div>
                </div>

                <AssetPopoverTray
                    wrapperClassName="tpe-ribbon-assets"
                    triggerLabel={hasVideo ? `Video loaded: ${draft.videoName || 'Custom Video'}` : "Upload video and source"}
                    triggerTitle={hasVideo ? `Video loaded: ${draft.videoName || 'Custom Video'}` : "Upload video & source"}
                    dialogLabel="Video upload and source credits"
                    triggerActive={hasVideo || !!draft.sourceName}
                    iconAccent={hasVideo}
                    hasClear={hasVideo}
                    uploadAccept="video/mp4,video/quicktime,video/webm,video/x-matroska,.mkv"
                    uploadLabel="Upload Video File"
                    uploadTitle="Upload Video File (.mp4, .mov, .webm, .mkv)"
                    linkLabel="Paste Video URL"
                    linkPlaceholder="PASTE VIDEO URL (.mp4, .mkv)..."
                    clearLabel="Remove Video"
                    onUploadFile={handleFileUpload}
                    onSubmitLink={handleSubmitLink}
                    onClear={handleClearVideo}
                    renderBody={(open) => {
                        if (!open) return null;
                        return (
                        <>
                            {draft.videoName && (
                                <div className="tpe-video-filename" title={draft.videoName}>📁 <bdi dir="auto">{draft.videoName}</bdi></div>
                            )}
                            <div className="tpe-flex-col tpe-asset-tray-meta">
                                <div className="tpe-source-row-wrapper">
                                    <VideoCreditToolbar prefix={draft.creditPrefix || "CREDIT:"} onPrefixChange={(p) => onChange({ ...draft, creditPrefix: p })} />
                                    <input id="input-video-creditName" aria-label="Credit" dir="auto" enterKeyHint="done" autoCapitalize="words" className="tpe-input-field" placeholder="CREDIT" value={draft.creditName || ""} onFocus={() => setActiveMetaField("credit")} onChange={(e) => onChange({ ...draft, creditName: e.target.value })} onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) e.currentTarget.blur(); }} />
                                </div>
                                <div className="tpe-source-row-wrapper">
                                    <SourcePrefixToolbar prefix={draft.sourcePrefix || "SOURCE:"} onPrefixChange={(p) => onChange({ ...draft, sourcePrefix: p })} />
                                    <input id="input-video-sourceName" aria-label="Source name" dir="auto" enterKeyHint="done" autoCapitalize="words" className="tpe-input-field" placeholder="SOURCE" value={draft.sourceName || ""} onFocus={() => setActiveMetaField("source")} onChange={(e) => onChange({ ...draft, sourceName: e.target.value })} onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) e.currentTarget.blur(); }} />
                                </div>
                                <SocialIconBar
                                    fieldId={activeMetaField === "source" ? "video-sourceName" : "video-creditName"}
                                    value={activeMetaField === "source" ? (draft.sourceName || "") : (draft.creditName || "")}
                                    onUpdate={(v) => onChange(activeMetaField === "source" ? { ...draft, sourceName: v } : { ...draft, creditName: v })}
                                />
                            </div>
                        </>
                        );
                    }}
                />

                {/* Export Cluster (Native Top-Layer Popover) */}
                <div className="tpe-nav-cluster tpe-rel">
                    <button
                        type="button"
                        popoverTarget={exportPop.popoverId}
                        aria-expanded={exportPop.open}
                        aria-haspopup="menu"
                        disabled={isExporting}
                        className="tpe-nav-btn tpe-btn-primary tpe-export-trigger"
                        style={exportPop.triggerStyle}
                        title="Export Final MP4 or Transparent PNG Overlays"
                        aria-label={isExporting ? "Export in progress" : "Export options"}
                    >
                        {isExporting ? "EXPORTING..." : "EXPORT"}
                    </button>

                    <div ref={exportMenuRef} id={exportPop.popoverId} popover="auto" role="menu" aria-label="Export options" onToggle={exportPop.onToggle} data-anchor-pos="bottom-end" className="tpe-popover-surface tpe-flex-col tpe-export-menu" style={exportPop.popoverStyle}>
                        <button type="button" role="menuitem" onClick={() => { hidePopover(exportMenuRef.current); onExportMP4(); }} className="tpe-nav-btn tpe-btn-primary tpe-export-menu-btn" title="Composite video, logo, category, headline, and source directly in-app">
                            🎬 FINAL VIDEO (.MP4)
                        </button>
                        <button type="button" role="menuitem" onClick={() => { hidePopover(exportMenuRef.current); onExportOverlay(); }} className="tpe-nav-btn tpe-btn-gold tpe-export-menu-btn" title="Export transparent TikTok 9:16, 4:5, and 16:9 PNG overlay ZIP">
                            🖼️ PNG OVERLAYS (.ZIP)
                        </button>
                        <button
                            type="button"
                            role="menuitem"
                            disabled={timelineFileCount === 0}
                            onClick={() => { hidePopover(exportMenuRef.current); downloadAllSrtFiles(draft); }}
                            className="tpe-nav-btn tpe-btn-gold tpe-export-menu-btn"
                            title={
                                timelineFileCount > 1
                                    ? "Export timeline-aligned .SRT files for all populated tracks and translations (merged across all clips)"
                                    : timelineFileCount === 1
                                        ? "Export timeline-aligned .SRT subtitles for YouTube Shorts, Facebook, or TikTok reference"
                                        : "Generate or import subtitles first in the Subtitles drawer"
                            }
                        >
                            📝 SUBTITLES ({timelineFileCount > 1 ? `${timelineFileCount}× .SRT` : ".SRT"})
                        </button>
                        <button
                            type="button"
                            role="menuitem"
                            disabled={sourceFileCount === 0}
                            onClick={() => { hidePopover(exportMenuRef.current); downloadAllSourceSrtFiles(draft); }}
                            className="tpe-nav-btn tpe-btn-gold tpe-export-menu-btn"
                            title={
                                sourceFileCount > 1
                                    ? "Export raw source-timed .SRT files for all populated tracks, translations, and custom clips"
                                    : sourceFileCount === 1
                                        ? "Export raw source-timed .SRT file for re-importing into this clip"
                                        : "Generate or import subtitles first in the Subtitles drawer"
                            }
                        >
                            📄 SOURCE SUBTITLES ({sourceFileCount > 1 ? `${sourceFileCount}× .SRT` : ".SRT"})
                        </button>
                        <button type="button" role="menuitem" disabled={!draft.keyframes?.length} onClick={() => { hidePopover(exportMenuRef.current); downloadKeyframesJsonFile(draft); }} className="tpe-nav-btn tpe-btn-gold tpe-export-menu-btn" title={draft.keyframes?.length ? "Export keyframe curve & SNAP PRE/POST states as reusable .JSON" : "Add camera keyframes first in the Keyframes drawer"}>
                            🎯 KEYFRAMES (.JSON)
                        </button>
                    </div>
                </div>
            </div>
        </div>
    );
};
