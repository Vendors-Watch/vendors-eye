import { motion } from 'framer-motion';
import { EASE, MicroLabel, SceneFrame } from './ScenePrimitives';

export function Scene5() {
  return (
    <SceneFrame tone="paper">
      <motion.div style={{ position: 'absolute', inset: 0, background: '#34796C', clipPath: 'polygon(0 0, 51% 0, 43% 100%, 0 100%)' }}
        initial={{ clipPath: 'polygon(0 0, 0 0, 0 100%, 0 100%)' }}
        animate={{ clipPath: 'polygon(0 0, 51% 0, 43% 100%, 0 100%)' }}
        transition={{ duration: 0.62, ease: EASE }} />
      <motion.div aria-hidden="true" style={{ position: 'absolute', left: '57.2%', top: '43.2%', width: '2vmin', height: '2vmin', borderRadius: '50%', background: '#F2B847' }}
        initial={{ scale: 0.1 }} animate={{ scale: [0.1, 1.4, 1], x: [0, 0, '-8vw'] }} transition={{ duration: 0.72, ease: [0.18, 1.1, 0.24, 1] }} />
      <MicroLabel style={{ position: 'absolute', left: '8%', top: '19%', color: '#D3F0E7' }}>03 / RECOMMENDATION</MicroLabel>
      <MicroLabel style={{ position: 'absolute', right: '8%', top: '18%', color: '#52716B' }}>ILLUSTRATIVE ACTION</MicroLabel>
      <motion.div style={{ position: 'absolute', left: '54%', top: '31%', width: '39%', fontSize: '7.6vmin', lineHeight: 0.98, color: '#193E43', fontWeight: 700, letterSpacing: '-.055em' }}>
        <motion.div initial={{ opacity: 0, y: 26, clipPath: 'inset(0 0 100% 0)' }} animate={{ opacity: 1, y: 0, clipPath: 'inset(0 0 0 0)' }} transition={{ delay: 0.48, duration: 0.5, ease: EASE }}>
          Review the
        </motion.div>
        <motion.div initial={{ opacity: 0, y: 26, clipPath: 'inset(0 0 100% 0)' }} animate={{ opacity: 1, y: 0, clipPath: 'inset(0 0 0 0)' }} transition={{ delay: 0.72, duration: 0.5, ease: EASE }}>
          retention change
        </motion.div>
      </motion.div>
      <motion.div style={{ position: 'absolute', left: '8%', bottom: '18%', display: 'flex', alignItems: 'center', gap: '2vmin', color: '#F6F4EC' }}
        initial={{ opacity: 0, x: -12 }} animate={{ opacity: 1, x: 0 }} transition={{ delay: 1.38, duration: 0.4 }}>
        <MicroLabel style={{ color: 'rgba(246,244,236,.88)', fontSize: '1.9vmin' }}>ENGINEERING</MicroLabel>
        <span style={{ width: '1px', height: '2.2vmin', background: 'rgba(246,244,236,.45)' }} />
        <MicroLabel style={{ color: 'rgba(246,244,236,.88)', fontSize: '1.9vmin' }}>RISK</MicroLabel>
      </motion.div>
      <motion.div style={{ position: 'absolute', left: '54%', top: '54%', width: '34%', height: '1px', background: '#34796C', transformOrigin: 'left' }}
        initial={{ scaleX: 0 }} animate={{ scaleX: 1 }} transition={{ delay: 1.96, duration: 0.6, ease: EASE }} />
      <motion.p style={{ position: 'absolute', left: '54%', top: '58%', maxWidth: '36%', margin: 0, fontSize: '2.7vmin', lineHeight: 1.3, color: '#285E55' }}
        initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ delay: 2.32, duration: 0.4 }}>
        A clear recommendation, grounded in evidence.
      </motion.p>
      <motion.div aria-hidden="true" style={{ position: 'absolute', top: '25%', left: '15%', width: '70%', height: '1px', background: '#34796C', transformOrigin: 'left', zIndex: 4 }}
        initial={{ scaleX: 0 }} animate={{ scaleX: 1 }} transition={{ delay: 4.2, duration: 0.52, ease: [0.8, 0, 0.2, 1] }} />
    </SceneFrame>
  );
}
