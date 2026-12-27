"use client";

import React, { useEffect, useRef } from "react";
import Image from "next/image";
import { type DetectedCropRect, type VideoAspectRatio, type VideoDraft } from "@/types/news";
import type { AvSyncDiagSnapshot } from "@/components/templates/VideoCard/avSyncHelpers";

const ASPECT_OPTIONS: { ratio: VideoAspectRatio; title: string }[] = [
    { ratio: "4:5", title: "Portrait 4:5 (1080×1350) — Optimal Feed Footprint" },
    { ratio: "9:16", title: "Vertical 9:16 (1080×1920) — Fullscreen Reels / TikTok" },
    { ratio: "16:9", title: "Landscape 16:9 (1920×1080) — YouTube / Wide Broadcast" },
];

const AvDiagPill: React.FC<{
    showAvDiag: boolean;
    width: number;
    height: number;
    sourceMediaInfo?: VideoDraft["sourceMediaInfo"];
    activeCrop?: DetectedCropRect;
    onToggle: () => void;
}> = ({ showAvDiag, width, height, sourceMediaInfo, activeCrop, onToggle }) => {
    const spanRef = useRef<HTMLSpanElement>(null);

    useEffect(() => {
        if (!showAvDiag) return;
        const sample = () => {
            const el = spanRef.current;
            if (!el) return;
            const d = (globalThis as { __TPE_AV_DIAG__?: AvSyncDiagSnapshot }).__TPE_AV_DIAG__;
            if (!d) { el.textContent = "NO DIAG"; return; }
            const tag = d.companionAudioFallback ? "FB" : d.companionAudioActive ? "LOCK" : d.profile === "keyframe-scrub" ? "KF" : "STD";
            const sign = d.lastAudioDriftMs >= 0 ? "+" : "";
            el.textContent = `${tag} ${sign}${d.lastAudioDriftMs}ms r${d.readyStateAtPlay}/${d.audioReadyStateAtPlay} s${d.audioSnaps} b${d.videoBufferingPauses}${d.lastError ? ` !${d.lastError.slice(0, 12)}` : ""}`;
        };
        sample();
        const id = setInterval(sample, 250);
        return () => clearInterval(id);
    }, [showAvDiag]);

    return (
        <button
            type="button"
            aria-pressed={showAvDiag}
            aria-label={showAvDiag ? "Hide live A/V sync diagnostics" : `Show live A/V sync diagnostics (${width}×${height})`}
            onClick={onToggle}
            className="tpe-monitor-status-pill tpe-tabular-nums"
            data-tone="diag"
            title={sourceMediaInfo
                ? `Tap for live A/V sync diag · Source: ${sourceMediaInfo.width}×${sourceMediaInfo.height} @ ${sourceMediaInfo.exactFps}fps${activeCrop ? ` · Active: ${activeCrop.width}×${activeCrop.height}` : ''}${sourceMediaInfo.videoCodec ? ` · ${sourceMediaInfo.videoCodec.toUpperCase()}` : ''}${sourceMediaInfo.audioCodec ? `+${sourceMediaInfo.audioCodec.toUpperCase()}` : ''}${sourceMediaInfo.maxGopSec ? ` · ${sourceMediaInfo.maxGopSec}s GOP` : ''}${sourceMediaInfo.hasPreviewProxy ? ' · 1s-GOP Proxy' : ''}${sourceMediaInfo.videoBitrate ? ` · ${(sourceMediaInfo.videoBitrate / 1_000_000).toFixed(1)} Mbps` : ''}${sourceMediaInfo.isHdr ? ' · HDR→BT.709' : ''}`
                : `Tap for live A/V sync diag · Export canvas: ${width}×${height}`}
        >
            {showAvDiag ? <span ref={spanRef}>DIAG...</span> : `${width}×${height}`}
        </button>
    );
};

interface MonitorHeaderBarProps {
    aspectRatio: VideoAspectRatio;
    dimensions: { width: number; height: number };
    sourceMediaInfo?: VideoDraft["sourceMediaInfo"];
    activeCrop?: DetectedCropRect;
    isCropBarsActive: boolean;
    isLoadingStream?: boolean;
    showAvDiag: boolean;
    showSafeZones: boolean;
    isTopBox45: boolean;
    activeZoom: number;
    onSelectAspectRatio: (ratio: VideoAspectRatio) => void;
    onToggleAvDiag: () => void;
    onToggleCropBars: () => void;
    onToggleSafeZones: () => void;
}

/** Compact top header bar for `StudioVideoMonitor` (aspect switcher, isolated 250ms diag pill, crop/safe/mode pills). */
export const MonitorHeaderBar: React.FC<MonitorHeaderBarProps> = ({
    aspectRatio,
    dimensions,
    sourceMediaInfo,
    activeCrop,
    isCropBarsActive,
    isLoadingStream,
    showAvDiag,
    showSafeZones,
    isTopBox45,
    activeZoom,
    onSelectAspectRatio,
    onToggleAvDiag,
    onToggleCropBars,
    onToggleSafeZones,
}) => {
    const detectedCrop = sourceMediaInfo?.detectedCrop;
    return (
        <div className="tpe-flex-row tpe-monitor-header">
            <div className="tpe-flex-row tpe-monitor-head-left">
                <div className="tpe-mode-cluster tpe-monitor-aspect-switcher" role="group" aria-label="Target aspect ratio">
                    <span className="tpe-monitor-platform-logo">
                        <Image src="/assets/social/logos-trimmed/tt-primary-white.png" alt="TikTok" width={52} height={14} className="tpe-monitor-platform-logo-image" />
                    </span>
                    {ASPECT_OPTIONS.map((opt) => (
                        <button
                            key={opt.ratio}
                            type="button"
                            aria-pressed={aspectRatio === opt.ratio}
                            onClick={() => onSelectAspectRatio(opt.ratio)}
                            className="tpe-mode-btn tpe-monitor-aspect-button"
                            data-active={aspectRatio === opt.ratio}
                            title={opt.title}
                        >
                            <span>{opt.ratio}</span>
                        </button>
                    ))}
                </div>
            </div>

            <div className="tpe-flex-row tpe-monitor-status-row">
                <AvDiagPill
                    showAvDiag={showAvDiag}
                    width={dimensions.width}
                    height={dimensions.height}
                    sourceMediaInfo={sourceMediaInfo}
                    activeCrop={activeCrop}
                    onToggle={onToggleAvDiag}
                />
                {detectedCrop && !isLoadingStream && (() => {
                    const cropLabelRect = activeCrop ?? detectedCrop;
                    return (
                        <button
                            type="button"
                            aria-pressed={isCropBarsActive}
                            onClick={onToggleCropBars}
                            className="tpe-monitor-status-pill tpe-tabular-nums"
                            data-tone="crop"
                            data-active={isCropBarsActive}
                            title={isCropBarsActive
                                ? `Active ${cropLabelRect.width}×${cropLabelRect.height} framing ON (click to restore full ${sourceMediaInfo?.width}×${sourceMediaInfo?.height})`
                                : `Ignore baked-in black bars and frame to active ${detectedCrop.width}×${detectedCrop.height} picture (instant)`}
                        >
                            ✂ {isCropBarsActive ? `${cropLabelRect.width}×${cropLabelRect.height}` : "CROP BARS"}
                        </button>
                    );
                })()}
                <button
                    type="button"
                    aria-pressed={showSafeZones}
                    aria-label={showSafeZones ? "Hide platform safe-zone guides" : "Show platform safe-zone guides"}
                    onClick={onToggleSafeZones}
                    className="tpe-monitor-status-pill"
                    data-tone="safe"
                    data-active={showSafeZones}
                    title="Toggle platform UI safe-zone wireframe overlay"
                >
                    SAFE
                </button>
                <div className="tpe-monitor-status-pill tpe-tabular-nums" data-tone="mode">
                    {isTopBox45
                        ? (Math.round(activeZoom) === 0 ? '📺 CONTAIN (0%)' : Math.round(activeZoom) === 100 ? '📱 FILL (100%)' : `🔍 ZOOM ${Math.round(activeZoom)}%`)
                        : (aspectRatio === '16:9' ? '🖥 LANDSCAPE' : '📱 FULL BLEED')}
                </div>
            </div>
        </div>
    );
};
