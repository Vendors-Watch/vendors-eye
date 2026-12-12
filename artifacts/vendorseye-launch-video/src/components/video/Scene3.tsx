import { motion } from 'framer-motion';
import { EASE, MicroLabel, SceneFrame } from './ScenePrimitives';

export function Scene3() {
  return (
    <SceneFrame tone="paper">
      <div aria-hidden="true" style={{ position: 'absolute', inset: '8% 6%', borderTop: '1px solid rgba(25,62,67,.18)', borderBottom: '1px solid rgba(25,62,67,.18)' }} />
      <MicroLabel style={{ position: 'absolute', top: '11%', left: '8%', color: '#34796C' }}>EVIDENCE / SOURCE CAPTURE</MicroLabel>
      <motion.div aria-hidden="true" style={{ position: 'absolute', left: '8%', top: '23%', width: '57%', height: '48%', borderLeft: '1px solid rgba(25,62,67,.17)', borderRight: '1px solid rgba(25,62,67,.17)' }}
        initial={{ scaleY: 0, transformOrigin: 'top' }} animate={{ scaleY: 1 }} transition={{ delay: 0.2, duration: 0.65, ease: EASE }} />
      <motion.div aria-hidden="true" style={{ position: 'absolute', left: '6%', top: '72%', width: '88%', height: '1px', background: '#34796C', transformOrigin: 'left' }}
        initial={{ scaleX: 0 }} animate={{ scaleX: 1 }} transition={{ duration: 0.4, ease: EASE }} />
      <div style={{ position: 'absolute', left: '10%', top: '27%', width: '54%' }}>
        <MicroLabel style={{ color: '#83938C', marginBottom: '2vmin' }}>SAMPLE RECORD · REPRESENTATIVE COPY</MicroLabel>
        <motion.div style={{ overflow: 'hidden', fontSize: '7.2vmin', lineHeight: 1.08, fontWeight: 600, letterSpacing: '-.04em', maxWidth: '92vmin' }}
          initial={{ clipPath: 'inset(0 100% 0 0)', scale: 1.04 }} animate={{ clipPath: 'inset(0 0% 0 0)', scale: 1 }}
          transition={{ delay: 0.38, duration: 0.78, ease: EASE }}>
          “We updated our <span style={{ background: '#D9E9E0', color: '#193E43', padding: '0 .12em', boxDecorationBreak: 'clone' }}>data retention</span> terms…”
        </motion.div>
        <motion.div style={{ width: '49vmin', height: '.7vmin', background: '#34796C', marginTop: '2.4vmin', transformOrigin: 'left' }}
          initial={{ scaleX: 0 }} animate={{ scaleX: 1 }} transition={{ delay: 1.25, duration: 0.45, ease: EASE }} />
      </div>
      <motion.div style={{ position: 'absolute', top: '20%', right: '8%', width: '26%', minHeight: '49%', borderLeft: '1px solid #34796C', paddingLeft: '3.5vmin' }}
        initial={{ opacity: 0, x: 15 }} animate={{ opacity: 1, x: 0 }} transition={{ delay: 1.05, duration: 0.45, ease: EASE }}>
        <div style={{ display: 'grid', gap: '4.2vmin' }}>
          {[
            ['SOURCE', 'PROVIDER DOCUMENT'],
            ['CAPTURED', '09:42 UTC'],
            ['CHANGE', 'RETENTION'],
          ].map(([label, value], i) => (
            <motion.div key={label} initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 1.2 + i * 0.28 }}>
              <MicroLabel style={{ color: '#83938C', fontSize: '1.65vmin', marginBottom: '0.6vmin' }}>{label}</MicroLabel>
              <span className="mono" style={{ fontSize: '1.9vmin', lineHeight: 1.3 }}>{value}</span>
            </motion.div>
          ))}
        </div>
      </motion.div>
      <motion.div style={{ position: 'absolute', left: '10%', bottom: '12%', fontSize: '3.2vmin', color: '#285E55', fontWeight: 600 }}
        initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 2.65, duration: 0.4, ease: EASE }}>
        Every finding has a source.
      </motion.div>
      <motion.div aria-hidden="true" style={{ position: 'absolute', right: '12%', bottom: '15%', width: '8vmin', height: '8vmin', borderRadius: '50%', border: '1px solid rgba(52,121,108,.7)' }}
        animate={{ scale: [0.8, 1.15, 0.8], opacity: [0.4, 0.9, 0.4] }} transition={{ duration: 2.6, repeat: Infinity, ease: 'easeInOut' }} />
      <motion.div aria-hidden="true"
        style={{ position: 'absolute', left: '57.2%', top: '43.2%', width: '1.2vmin', height: '1.2vmin', borderRadius: '50%', background: '#34796C' }}
        initial={{ scale: 0 }} animate={{ scale: [0, 0, 1.25, 1.25] }}
        transition={{ delay: 4.15, duration: 0.8, times: [0, 0.2, 0.64, 1], ease: EASE }} />
    </SceneFrame>
  );
}
