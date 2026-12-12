import { useCallback, useEffect, useRef, useState, type CSSProperties, type PointerEvent } from 'react';
import { SCENE_DETAILS } from './sceneMeta';
import { SCENE_DURATIONS } from './VideoTemplate';
import VideoTemplate from './VideoTemplate';
import { useSceneControls } from './useSceneControls';

const PROGRESS_TICK_MS = 60;
const browser = globalThis as any;

export default function VideoWithControls() {
  const isIframed = typeof browser.window !== 'undefined' && browser.window.self !== browser.window.top;
  const [muted, setMuted] = useState(false);
  const {
    sceneKeys, activeIndex, locked, paused, mountKey, tick, durations,
    activeDuration, activeStartTime, totalDuration, onSceneChange, jumpTo, toggleLock, togglePause,
  } = useSceneControls(SCENE_DURATIONS);
  const sensorRef = useRef<any>(null);
  const [collapsed, setCollapsed] = useState(false);
  const [hovering, setHovering] = useState(false);
  const [tapPinned, setTapPinned] = useState(false);

  const announceSceneSelection = useCallback((index: number) => {
    const key = sceneKeys[index];
    const detail = SCENE_DETAILS[key];
    if (!detail?.filePath) return;
    browser.window.parent.postMessage({
      type: 'REPLIT_VIDEO_SCENE_SELECTED',
      payload: { sceneIndex: index, sceneCount: sceneKeys.length, sceneTitle: detail.title, filePath: detail.filePath, lineNumber: 1 },
    }, '*');
  }, [sceneKeys]);
  const handleJumpTo = useCallback((index: number) => {
    jumpTo(index);
    announceSceneSelection(index);
  }, [announceSceneSelection, jumpTo]);
  const handlePointerEnter = useCallback((event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'mouse') setHovering(true);
  }, []);
  const handlePointerLeave = useCallback((event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'mouse') setHovering(false);
  }, []);
  const handlePointerDown = useCallback((event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== 'mouse' && collapsed) setTapPinned(true);
  }, [collapsed]);
  const toggleCollapsed = useCallback(() => {
    setCollapsed((value) => {
      if (!value) { setHovering(false); setTapPinned(false); }
      return !value;
    });
  }, []);

  useEffect(() => {
    if (!paused) return;
    const running = browser.document.getAnimations().filter((animation: any) => animation.playState === 'running');
    running.forEach((animation: any) => animation.pause());
    return () => running.forEach((animation: any) => animation.play());
  }, [paused]);

  useEffect(() => {
    if (!(collapsed && tapPinned)) return;
    const onPointerDown = (event: PointerEvent) => {
      if (event.pointerType === 'mouse') return;
      if (sensorRef.current && !sensorRef.current.contains(event.target as any)) setTapPinned(false);
    };
    browser.document.addEventListener('pointerdown', onPointerDown);
    return () => browser.document.removeEventListener('pointerdown', onPointerDown);
  }, [collapsed, tapPinned]);

  if (!isIframed) return <VideoTemplate />;
  const visible = !collapsed || hovering || tapPinned;
  return (
    <div style={{ position: 'relative', width: '100%', height: '100vh', overflow: 'hidden' }}>
      <VideoTemplate
        key={mountKey}
        durations={durations}
        loop
        paused={paused}
        muted={muted}
        onSceneChange={onSceneChange}
      />
      <div
        ref={sensorRef}
        style={{ position: 'absolute', zIndex: 20, bottom: 0, left: 0, right: 0, height: '25%', display: 'flex', flexDirection: 'column', justifyContent: 'flex-end' }}
        onPointerEnter={handlePointerEnter}
        onPointerLeave={handlePointerLeave}
        onPointerDown={handlePointerDown}
      >
        <div style={{ flex: 1 }} aria-hidden="true" />
        <div
          style={{
            display: 'flex', alignItems: 'center', gap: 12, padding: '12px 18px',
            color: '#F6F4EC', background: 'rgba(25,62,67,.92)', backdropFilter: 'blur(12px)',
            transform: visible ? 'translateY(0)' : 'translateY(100%)',
            opacity: visible ? 1 : 0, pointerEvents: visible ? 'auto' : 'none',
            transition: 'transform 200ms ease-out, opacity 200ms ease-out',
            fontFamily: 'var(--font-mono)',
          }}
          aria-hidden={!visible}
        >
          <button type="button" onClick={togglePause} aria-label={paused ? 'Play' : 'Pause'} title={paused ? 'Play' : 'Pause'} style={buttonStyle}>
            {paused ? '▶' : 'Ⅱ'}
          </button>
          <button type="button" onClick={toggleLock} aria-label={locked ? 'Loop current scene: on' : 'Loop current scene: off'} aria-pressed={locked} title="Loop current scene" style={{ ...buttonStyle, color: locked ? '#9FE4D2' : '#F6F4EC' }}>
            ↻
          </button>
          <button type="button" onClick={() => setMuted((value) => !value)} aria-label={muted ? 'Unmute audio' : 'Mute audio'} title={muted ? 'Unmute' : 'Mute'} style={buttonStyle}>
            {muted ? '♪×' : '♪'}
          </button>
          <div style={{ width: 1, height: 28, background: 'rgba(246,244,236,.25)' }} />
          <PlaybackStatus
            sceneKeys={sceneKeys}
            activeIndex={activeIndex}
            activeDuration={activeDuration}
            activeStartTime={activeStartTime}
            totalDuration={totalDuration}
            tick={tick}
            paused={paused}
            onJumpTo={handleJumpTo}
          />
          <button type="button" onClick={toggleCollapsed} aria-label={collapsed ? 'Show controls' : 'Hide controls'} aria-expanded={!collapsed} style={buttonStyle}>
            {collapsed ? '⌃' : '⌄'}
          </button>
        </div>
      </div>
    </div>
  );
}

function PlaybackStatus({
  sceneKeys, activeIndex, activeDuration, activeStartTime, totalDuration, tick, paused, onJumpTo,
}: {
  sceneKeys: string[];
  activeIndex: number;
  activeDuration: number;
  activeStartTime: number;
  totalDuration: number;
  tick: number;
  paused: boolean;
  onJumpTo: (index: number) => void;
}) {
  const [elapsed, setElapsed] = useState(0);
  const elapsedBaseRef = useRef(0);
  useEffect(() => {
    setElapsed(0);
    elapsedBaseRef.current = 0;
  }, [tick]);
  useEffect(() => {
    if (paused) return;
    const startedAt = browser.performance.now();
    const interval = browser.window.setInterval(() => setElapsed(elapsedBaseRef.current + browser.performance.now() - startedAt), PROGRESS_TICK_MS);
    return () => {
      browser.window.clearInterval(interval);
      elapsedBaseRef.current += browser.performance.now() - startedAt;
    };
  }, [tick, paused]);
  const progress = activeDuration ? Math.min(1, elapsed / activeDuration) : 0;
  const totalElapsed = Math.min(totalDuration, activeStartTime + Math.min(elapsed, activeDuration));
  return (
    <>
      <div style={{ display: 'flex', flex: 1, gap: 4, alignItems: 'center' }}>
        {sceneKeys.map((key, index) => (
          <button key={key} type="button" onClick={() => onJumpTo(index)} aria-label={`Jump to scene ${index + 1}`} aria-current={index === activeIndex ? 'true' : undefined}
            style={{ position: 'relative', flex: 1, height: 8, minWidth: 12, padding: 0, border: 0, borderRadius: 9, overflow: 'hidden', background: 'rgba(246,244,236,.25)', cursor: 'pointer' }}>
            <span style={{ position: 'absolute', inset: '0 auto 0 0', width: `${index === activeIndex ? progress * 100 : 0}%`, background: '#9FE4D2', borderRadius: 9, transition: 'width 80ms linear' }} />
          </button>
        ))}
      </div>
      <span style={{ fontSize: 12, minWidth: '3ch' }}>{activeIndex + 1}/{sceneKeys.length}</span>
      <span role="timer" style={{ fontSize: 12, whiteSpace: 'nowrap', minWidth: '9ch', textAlign: 'right' }}>{formatTime(totalElapsed)} / {formatTime(totalDuration)}</span>
    </>
  );
}

function formatTime(milliseconds: number) {
  const seconds = Math.floor(milliseconds / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

const buttonStyle: CSSProperties = {
  width: 38, height: 38, flexShrink: 0, border: 0, borderRadius: 8,
  background: 'transparent', color: '#F6F4EC', fontSize: 20, cursor: 'pointer',
};
