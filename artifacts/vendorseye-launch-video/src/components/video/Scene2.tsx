import { motion } from 'framer-motion';
import { EASE, MicroLabel, SceneFrame, SignalRule } from './ScenePrimitives';

const SOURCES = [
  { y: '25%', id: '01', name: 'DOCUMENTATION', change: 'updated passage' },
  { y: '43%', id: '02', name: 'SERVICE STATUS', change: 'new notice' },
  { y: '61%', id: '03', name: 'SECURITY POLICY', change: 'revised terms' },
];

export function Scene2() {
  return (
    <SceneFrame>
      <div style={{ position: 'absolute', inset: 0, background: 'linear-gradient(108deg,#193E43 0 36%,#285E55 36% 100%)' }} />
      <motion.div
        aria-hidden="true"
        style={{
          position: 'absolute', width: '62vmin', height: '62vmin', borderRadius: '50%',
          border: '1.1vmin solid #9FE4D2', right: '7%', top: '18%',
          boxShadow: '0 0 0 1px rgba(159,228,210,.16), inset 0 0 0 2.1vmin rgba(159,228,210,.05)',
          zIndex: 3,
        }}
        initial={{ scale: 1, opacity: 1 }}
        animate={{ scale: [1, 1.04, 0.2], opacity: [1, 0.84, 0] }}
        transition={{ duration: 0.86, times: [0, 0.55, 1], ease: EASE }}
      />
      <motion.div
        style={{ position: 'absolute', top: '-8%', right: '-2%', width: '68%', height: '116%', background: '#F6F4EC', transformOrigin: 'left center' }}
        initial={{ scaleX: 0.04, skewX: '-3deg' }}
        animate={{ scaleX: 1, skewX: '0deg' }}
        transition={{ duration: 0.62, delay: 0.04, ease: EASE }}
      />
      <div style={{ position: 'absolute', left: '7%', top: '29%', width: '31%', zIndex: 1 }}>
        <MicroLabel style={{ color: '#9FE4D2', marginBottom: '2.8vmin' }}>01 / CONTINUOUS SCAN</MicroLabel>
        <motion.h2 className="headline" style={{ fontSize: '11vmin', lineHeight: 0.92, margin: 0, color: '#F6F4EC' }}
          initial={{ opacity: 0, x: -34 }} animate={{ opacity: 1, x: 0 }} transition={{ delay: 0.18, duration: 0.55, ease: EASE }}>
          MONITOR
        </motion.h2>
        <motion.p style={{ fontSize: '2.8vmin', lineHeight: 1.35, color: 'rgba(246,244,236,.76)', maxWidth: '37vmin', marginTop: '3.2vmin' }}
          initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ delay: 0.6 }}>
          Trusted provider sources, watched for change.
        </motion.p>
      </div>
      <div style={{ position: 'absolute', top: '15%', right: '7%', width: '53%', height: '72%', zIndex: 2 }}>
        <MicroLabel style={{ color: '#52716B', marginBottom: '2vmin' }}>SIGNAL INDEX / SOURCE ACTIVITY</MicroLabel>
        {SOURCES.map((source, i) => (
          <motion.div key={source.id} style={{ position: 'absolute', left: 0, right: 0, top: source.y, height: '12vmin', borderTop: '1px solid rgba(25,62,67,.24)' }}
            initial={{ opacity: 0, x: 22 }} animate={{ opacity: 1, x: 0 }} transition={{ delay: 0.44 + i * 0.38, duration: 0.42, ease: EASE }}>
            <span className="mono" style={{ position: 'absolute', left: 0, top: '1.8vmin', color: '#83938C', fontSize: '1.8vmin' }}>{source.id}</span>
            <span className="headline" style={{ position: 'absolute', left: '8%', top: '1.3vmin', fontSize: '3.2vmin', letterSpacing: '-.02em', color: '#193E43', fontWeight: 600 }}>{source.name}</span>
            <motion.span className="mono" style={{ position: 'absolute', right: 0, top: '1.6vmin', color: '#34796C', fontSize: '1.65vmin' }}
              initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ delay: 1.25 + i * 0.3 }}>
              {source.change}
            </motion.span>
            <motion.div style={{ position: 'absolute', bottom: 0, left: 0, height: '2px', width: '100%', background: '#34796C', transformOrigin: 'left' }}
              initial={{ scaleX: 0 }} animate={{ scaleX: i === 1 ? [0, 1, 1] : 1 }} transition={{ delay: 0.65 + i * 0.34, duration: i === 1 ? 1.4 : 0.7, ease: EASE }} />
          </motion.div>
        ))}
        <motion.div style={{ position: 'absolute', bottom: '8%', right: '2%', display: 'flex', alignItems: 'center', gap: '1.2vmin', color: '#34796C' }}
          initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 2.55, duration: 0.38 }}>
          <span style={{ width: '1.2vmin', height: '1.2vmin', borderRadius: '50%', background: '#34796C' }} />
          <span className="mono" style={{ fontSize: '1.8vmin' }}>CHANGE FOUND</span>
        </motion.div>
      </div>
      <SignalRule top="82%" left="7%" width="25%" delay={0.7} color="#9FE4D2" />
      <motion.div aria-hidden="true"
        style={{ position: 'absolute', left: '6%', top: '72%', width: '88%', height: '1px', background: '#34796C', transformOrigin: 'left', zIndex: 4 }}
        initial={{ scaleX: 0 }} animate={{ scaleX: [0, 0, 1] }}
        transition={{ delay: 4.12, duration: 0.66, times: [0, 0.16, 1], ease: [0.8, 0, 0.2, 1] }} />
    </SceneFrame>
  );
}
