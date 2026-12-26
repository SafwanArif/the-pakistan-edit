"use client";

import React, { useRef } from "react";
import type { TimelineScene } from "@/types/news";
import { UploadIcon } from "@/components/icons/TPEIcons";
import { useBufferedInput } from "../hooks/useBufferedInput";
import { isSafeMediaUrl, stopEventPropagation } from "../utils/domUtils";
import { hidePopover, useNativePopover } from "./EditorialTools";

const SceneMediaUrlInput: React.FC<{ value: string; sceneId: string; onCommit: (nextUrl: string | undefined) => void }> = ({ value, sceneId, onCommit }) => {
    const buffered = useBufferedInput({
        resetKey: `${sceneId}:${value}`,
        onCommit: (raw) => {
            const trimmed = raw.trim();
            if (trimmed && !isSafeMediaUrl(trimmed, true)) return;
            const nextUrl = trimmed || undefined;
            if ((nextUrl ?? "") !== value) onCommit(nextUrl);
        },
    });
    return (
        <input
            {...buffered.baseInputProps}
            inputMode="url"
            aria-label="Scene media override URL"
            placeholder="Paste clip/photo URL..."
            value={buffered.draftText ?? value}
            onFocus={(e) => buffered.handleFocus(e, value)}
            className="tpe-scene-broll-input"
        />
    );
};

interface SceneMediaOverridePopoverProps {
    idx: number;
    scene: TimelineScene;
    hasVideo: boolean;
    isVideoMode: boolean;
    onUpdateScene: (idx: number, patch: Partial<TimelineScene>) => void;
    onSceneMediaUpload: (idx: number, file: File) => void;
}

/** Per-scene custom video/photo override popover (URL, upload, mute toggle, revert to master). */
export const SceneMediaOverridePopover: React.FC<SceneMediaOverridePopoverProps> = ({
    idx,
    scene,
    hasVideo,
    isVideoMode,
    onUpdateScene,
    onSceneMediaUpload,
}) => {
    const mediaPop = useNativePopover();
    const mediaPopRef = useRef<HTMLDivElement>(null);

    return (
        <>
            <button
                type="button"
                popoverTarget={mediaPop.popoverId}
                className="tpe-asset-btn tpe-icon-btn"
                data-active={Boolean(scene.mediaUrl) || mediaPop.open}
                aria-label={scene.mediaUrl ? "Custom scene media attached — edit or revert" : "Override scene media (Upload or URL)"}
                aria-expanded={mediaPop.open}
                aria-haspopup="dialog"
                style={mediaPop.triggerStyle}
                title={scene.mediaUrl ? "Custom clip/photo attached — click to edit, mute, or revert" : "Override scene clip/photo (Upload or URL)"}
            >
                <UploadIcon width={12} height={12} />
            </button>
            <div
                ref={mediaPopRef}
                id={mediaPop.popoverId}
                popover="auto"
                role="dialog"
                aria-label="Scene media override"
                onClick={stopEventPropagation}
                onKeyDown={stopEventPropagation}
                onToggle={mediaPop.onToggle}
                data-anchor-pos="bottom-end"
                className="tpe-popover-surface tpe-scene-broll-popover"
                style={mediaPop.popoverStyle}
            >
                <div className="tpe-row-between tpe-scene-broll-pop-head">
                    <span className="tpe-scene-broll-tag" data-custom={Boolean(scene.mediaUrl)}>
                        {scene.mediaUrl ? "CUSTOM MEDIA" : "MASTER CLIP"}
                    </span>
                    <div className="tpe-flex-row tpe-scene-broll-pop-actions">
                        {isVideoMode && Boolean(scene.mediaUrl) && (
                            <button
                                type="button"
                                aria-pressed={Boolean(scene.muteAudio)}
                                onClick={() => onUpdateScene(idx, { muteAudio: !scene.muteAudio })}
                                className="tpe-mode-btn tpe-scene-pill-btn"
                                data-active={Boolean(scene.muteAudio)}
                                title="Mute or unmute custom B-roll clip audio for this scene"
                            >
                                {scene.muteAudio ? "🔇 MUTED" : "🔊 AUDIO"}
                            </button>
                        )}
                        {scene.mediaUrl && (
                            <button
                                type="button"
                                aria-label="Revert to master clip"
                                onClick={() => {
                                    onUpdateScene(idx, { mediaUrl: undefined, mediaName: undefined, muteAudio: undefined, ...(hasVideo ? { mediaType: 'video' } : {}) });
                                    hidePopover(mediaPopRef.current);
                                }}
                                className="tpe-asset-btn tpe-asset-btn-danger tpe-icon-btn"
                                data-size="xs"
                                title="Revert to master clip"
                            >
                                ✕
                            </button>
                        )}
                    </div>
                </div>
                <div className="tpe-flex-row tpe-scene-broll-bar" data-custom={Boolean(scene.mediaUrl)}>
                    <SceneMediaUrlInput
                        value={scene.mediaUrl || ''}
                        sceneId={scene.id}
                        onCommit={(nextUrl) => {
                            const isImplicitImage = Boolean(nextUrl && (/^data:image\//i.test(nextUrl) || /\.(png|jpe?g|webp|gif|svg|avif)(?:[?#]|$)/i.test(nextUrl)));
                            onUpdateScene(idx, {
                                mediaUrl: nextUrl,
                                mediaName: undefined,
                                ...(isImplicitImage ? { mediaType: 'image' as const } : hasVideo && !nextUrl ? { mediaType: 'video' as const } : {}),
                            });
                        }}
                    />
                    <label className="tpe-upload-label tpe-scene-broll-upload" title="Upload custom video or photo for this angle">
                        UPLOAD
                        <input
                            type="file"
                            className="tpe-sr-only"
                            accept="video/mp4,video/quicktime,video/webm,video/x-matroska,.mkv,image/png,image/jpeg,image/webp"
                            onChange={(e) => {
                                const f = e.target.files?.[0];
                                if (f) {
                                    onSceneMediaUpload(idx, f);
                                    hidePopover(mediaPopRef.current);
                                }
                                e.target.value = '';
                            }}
                        />
                    </label>
                </div>
            </div>
        </>
    );
};
