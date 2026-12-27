"use client";

import React, { type RefObject } from "react";
import { formatTimecode } from "@/types/news";
import { PlayIcon, PauseIcon, VolumeIcon, VolumeMuteIcon } from "@/components/icons/TPEIcons";
import { HistoryStepButtons } from "./StudioPrimitives";

interface MonitorTransportBarProps {
    isPlaying: boolean;
    duration: number;
    activeDisplayTime: number;
    timeInputRef: RefObject<HTMLInputElement | null>;
    telemetryBtnRef: RefObject<HTMLButtonElement | null>;
    timeDraftText: string | null;
    timeInputProps: React.InputHTMLAttributes<HTMLInputElement>;
    onTimeFocus: (e: React.FocusEvent<HTMLInputElement>) => void;
    telemetryLabel: string;
    telemetryColor: string;
    keyframesOpen: boolean;
    onTogglePlay: () => void;
    onToggleKeyframes: () => void;
    onUndo?: () => void;
    onRedo?: () => void;
    canUndo: boolean;
    canRedo: boolean;
    effectiveVolume: number;
    volumePercent: number;
    onToggleMute: () => void;
    onVolumeChange: (rawValue: string) => void;
}

/** Row 2 of the Video Monitor transport dock: Play/Pause, timecode readout, framing telemetry, history, and volume. */
export const MonitorTransportBar: React.FC<MonitorTransportBarProps> = ({
    isPlaying, duration, activeDisplayTime, timeInputRef, telemetryBtnRef,
    timeDraftText, timeInputProps, onTimeFocus, telemetryLabel, telemetryColor,
    keyframesOpen, onTogglePlay, onToggleKeyframes, onUndo, onRedo, canUndo, canRedo,
    effectiveVolume, volumePercent, onToggleMute, onVolumeChange,
}) => (
    <div role="toolbar" aria-label="Playback transport" className="tpe-flex-row tpe-transport-row">
        <div className="tpe-flex-row tpe-transport-left">
            <button
                type="button"
                data-keep-tool-tab="true"
                aria-keyshortcuts="Space"
                aria-label={isPlaying ? "Pause Video" : "Play Video"}
                onClick={onTogglePlay}
                className="tpe-asset-btn tpe-transport-play"
                data-playing={isPlaying}
                title={isPlaying ? "Pause Video (Spacebar)" : "Play Video (Spacebar)"}
            >
                {isPlaying ? <PauseIcon width={11} height={11} fill="currentColor" /> : <PlayIcon width={11} height={11} fill="currentColor" />}
            </button>
            <div aria-live="off" translate="no" className="tpe-flex-row tpe-tabular-nums tpe-transport-readout">
                <input
                    ref={timeInputRef}
                    {...timeInputProps}
                    aria-label="Jump to timecode"
                    value={timeDraftText ?? formatTimecode(activeDisplayTime)}
                    onFocus={onTimeFocus}
                    title="Type MM:SS.d or seconds + Enter to jump"
                    className="tpe-transport-time-input"
                />
                <span className="tpe-transport-slash" aria-hidden="true">/</span>
                <span className="tpe-transport-dur" data-met={duration >= 60} title={duration >= 60 ? "60s+ Monetisation & SEO runtime met" : "Under 60s target runtime"}>
                    {formatTimecode(duration)}
                </span>
                <span aria-hidden="true" className="tpe-transport-divider" />
                <button
                    ref={telemetryBtnRef}
                    type="button"
                    aria-expanded={keyframesOpen}
                    data-keep-tool-tab="true"
                    onClick={onToggleKeyframes}
                    title="Live camera framing (click to open Keyframes)"
                    className="tpe-transport-telemetry"
                    data-playing={isPlaying}
                    style={{ color: telemetryColor }}
                >
                    {telemetryLabel}
                </button>
            </div>
            {(onUndo || onRedo) && (
                <HistoryStepButtons
                    canUndo={canUndo}
                    canRedo={canRedo}
                    onUndo={onUndo}
                    onRedo={onRedo}
                    ariaLabel="Video undo and redo"
                />
            )}
        </div>
        <div className="tpe-flex-row tpe-transport-volume" data-keep-tool-tab="true" role="group" aria-label="Master volume">
            <button
                type="button"
                aria-pressed={volumePercent === 0}
                aria-label={volumePercent === 0 ? "Unmute Audio" : "Mute Audio"}
                onClick={onToggleMute}
                className="tpe-transport-vol-btn"
                data-muted={volumePercent === 0 || undefined}
                title={volumePercent === 0 ? "Unmute Audio" : "Mute Audio"}
            >
                {volumePercent === 0 ? <VolumeMuteIcon width={12} height={12} /> : <VolumeIcon width={12} height={12} />}
            </button>
            <input
                type="range"
                aria-label="Master volume"
                aria-valuetext={`${volumePercent}%`}
                min={0}
                max={1}
                step={0.05}
                value={effectiveVolume}
                onChange={(e) => onVolumeChange(e.target.value)}
                className="tpe-transport-vol-range"
                title={`Master volume (${volumePercent}%) — 0% mutes preview & export`}
            />
            <span aria-hidden="true" className="tpe-tabular-nums tpe-transport-vol-pct" data-muted={volumePercent === 0 || undefined}>
                {volumePercent}%
            </span>
        </div>
    </div>
);
