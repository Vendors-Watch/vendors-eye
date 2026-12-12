import { useState } from 'react';
import { motion } from 'framer-motion';
import { useSceneTimer } from '@/lib/video';
import { EASE, MicroLabel, SceneFrame } from './ScenePrimitives';

const TICKS = Array.from({ length: 28 }, (_, i) => i);

export function Scene4() {
  const [handoff, setHandoff] = useState(false);
  useSceneTimer([{ time: 5650, callback: () => setHandoff(true) }]);

  return (
    <SceneFrame>
      <div aria-hidden="true" style={{ position: 'absolute', inset: 0, background: 'radial-gradient(circle at 61% 53%,#285E55 0%,#193E43 39%,#17393D 72%)' }} />
      <motion.div style={{ position: 'absolute', top: '12%', left: '8%' }}
        initial={{ opacity: 0, y: 8 }} animate={{ opacity: handoff ? 0 : 1, y: handoff ? -10 : 0 }}
        transition={{ delay: handoff ? 0 : 0.08, duration: handoff ? 0.28 : 0.45, ease: EASE }}>
        <MicroLabel style={{ color: '#9FE4D2' }}>02 / IMPACT ANALYSIS</MicroLabel>
      </motion.div>
      <motion.div style={{ position: 'absolute', top: '23%', left: '8%', fontSize: '5vmin', color: 'rgba(246,244,236,.85)', fontWeight: 600 }}
        initial={{ opacity: 0, x: -15 }} animate={{ opacity: handoff ? 0 : 1, x: handoff ? -12 : 0 }}
        transition={{ delay: handoff ? 0 : 0.22, duration: handoff ? 0.28 : 0.45, ease: EASE }}>
        CHANGE <span style={{ color: '#F2B847', padding: '0 1.1vmin' }}>→</span> IMPACT
      </motion.div>
      <div aria-hidden="true" style={{ position: 'absolute', width: '58vmin', height: '58vmin', borderRadius: '50%', left: '42%', top: '15%', border: '1px solid rgba(159,228,210,.16)' }} />
      <motion.svg
        viewBox="0 0 400 400"
        style={{ position: 'absolute', width: '59vmin', height: '59vmin', left: '41.5%', top: '14.5%', overflow: 'visible', transformOrigin: 'center' }}
        initial={{ scale: 0.05, opacity: 0 }}
        animate={{ scale: handoff ? 0.1 : 1, opacity: 1 }}
        transition={{ delay: handoff ? 0 : 0.2, duration: handoff ? 0.35 : 0.8, ease: EASE }}
        aria-hidden="true"
      >
        <circle cx="200" cy="200" r="157" fill="none" stroke="rgba(159,228,210,.17)" strokeWidth="1.2" />
        <motion.circle cx="200" cy="200" r="157" fill="none" stroke="#9FE4D2" strokeWidth="6" strokeDasharray="987" strokeLinecap="round"
          initial={{ strokeDashoffset: 987, rotate: -125, transformOrigin: 'center' }}
          animate={{ strokeDashoffset: [987, 440, 330], rotate: [-125, 8, 0], opacity: 1 }}
          transition={{ duration: 2.3, delay: 0.2, times: [0, 0.74, 1], ease: EASE }} />
        <motion.circle cx="200" cy="200" r="126" fill="none" stroke="rgba(242,184,71,.65)" strokeWidth="1.5" strokeDasharray="3 8"
          initial={{ opacity: 0, rotate: -20, transformOrigin: 'center' }} animate={{ opacity: 1, rotate: 22 }} transition={{ delay: 1.2, duration: 1.2, ease: EASE }} />
        {TICKS.map((tick) => (
          <line key={tick} x1="200" y1="27" x2="200" y2={tick % 4 === 0 ? '39' : '33'} stroke={tick % 4 === 0 ? '#9FE4D2' : 'rgba(159,228,210,.42)'} strokeWidth={tick % 4 === 0 ? '2.4' : '1'} transform={`rotate(${tick * (360 / TICKS.length)} 200 200)`} />
        ))}
      </motion.svg>
      <motion.div style={{ position: 'absolute', left: '55%', top: '39%', width: '31%', textAlign: 'center' }}
        initial={{ opacity: 0, scale: 0.72 }}
        animate={{ opacity: handoff ? 0 : 1, scale: handoff ? 0.72 : 1 }}
        transition={{ delay: handoff ? 0 : 1.34, duration: handoff ? 0.28 : 0.64, ease: [0.18, 1.1, 0.24, 1] }}>
        <span className="headline" style={{ fontSize: '17vmin', lineHeight: 0.85 }}>HIGH</span>
        <MicroLabel style={{ color: '#9FE4D2', marginTop: '2vmin' }}>QUALITATIVE IMPACT</MicroLabel>
      </motion.div>
      <motion.div style={{ position: 'absolute', right: '7%', top: '29%', width: '19%', color: '#F2B847' }}
        initial={{ opacity: 0, x: 13 }} animate={{ opacity: handoff ? 0 : 1, x: handoff ? 15 : 0 }}
        transition={{ delay: handoff ? 0 : 2.05, duration: handoff ? 0.28 : 0.4, ease: EASE }}>
        <div style={{ height: '1px', background: '#F2B847', marginBottom: '1.4vmin' }} />
        <p style={{ fontSize: '2.4vmin', lineHeight: 1.2, margin: 0 }}>Potentially material change</p>
      </motion.div>
      <motion.p style={{ position: 'absolute', left: '8%', bottom: '17%', fontSize: '2.8vmin', color: 'rgba(246,244,236,.82)', margin: 0 }}
        initial={{ opacity: 0 }} animate={{ opacity: handoff ? 0 : 1, y: handoff ? 12 : 0 }}
        transition={{ delay: handoff ? 0 : 2.4, duration: handoff ? 0.28 : 0.5, ease: EASE }}>
        Evidence-led. Context-aware.
      </motion.p>
      <motion.div aria-hidden="true" style={{ position: 'absolute', left: '57.2%', top: '43.2%', width: '1.2vmin', height: '1.2vmin', borderRadius: '50%', background: '#F2B847' }}
        animate={{ scale: [0.7, 1.45, 0.7] }} transition={{ duration: 2.2, repeat: Infinity, ease: 'easeInOut' }} />
    </SceneFrame>
  );
}
