import brandIcon from '@assets/icon_1794227674261.png';
import { motion } from 'framer-motion';
import { EASE, SceneFrame, SignalRule } from './ScenePrimitives';

export function Scene6() {
  return (
    <SceneFrame tone="paper">
      <div aria-hidden="true" style={{ position: 'absolute', inset: 0, background: 'radial-gradient(ellipse at 50% 45%,#FBFAF4 0%,#F6F4EC 68%,#ECEBE0 100%)' }} />
      <SignalRule top="25%" left="15%" width="70%" delay={0} color="#34796C" opacity={0.38} />
      <SignalRule top="75%" left="19%" width="62%" delay={0.5} color="#34796C" opacity={0.28} />
      <motion.div style={{ position: 'absolute', left: '21%', top: '29%', display: 'flex', alignItems: 'center', gap: '4vmin' }}
        initial={{ opacity: 0, scale: 0.93, y: 12 }} animate={{ opacity: 1, scale: 1, y: 0 }} transition={{ duration: 0.62, ease: [0.18, 1.1, 0.24, 1] }}>
        <img src={brandIcon} alt="" style={{ width: '17vmin', height: '17vmin', objectFit: 'cover', borderRadius: '2.2vmin', boxShadow: '0 1.5vmin 4vmin rgba(25,62,67,.14)' }} />
        <div>
          <h1 className="headline" style={{ fontSize: '11vmin', lineHeight: 0.88, margin: 0, color: '#193E43', letterSpacing: '-.06em' }}>Vendors Eye</h1>
          <motion.div style={{ width: '100%', height: '1px', background: '#34796C', marginTop: '2.5vmin', transformOrigin: 'left' }}
            initial={{ scaleX: 0 }} animate={{ scaleX: 1 }} transition={{ delay: 0.7, duration: 0.55, ease: EASE }} />
          <motion.p style={{ margin: '2.3vmin 0 0', fontSize: '3.2vmin', fontWeight: 600, color: '#285E55' }}
            initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.92, duration: 0.4 }}>
            Understand the change.
          </motion.p>
          <motion.p style={{ margin: '0.9vmin 0 0', fontSize: '3.2vmin', fontWeight: 600, color: '#285E55' }}
            initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 1.35, duration: 0.4 }}>
            Know what to do.
          </motion.p>
        </div>
      </motion.div>
      <motion.div aria-hidden="true"
        style={{ position: 'absolute', left: '58.1%', top: '18%', width: '62vmin', height: '62vmin', borderRadius: '50%', border: '1.1vmin solid #9FE4D2', boxShadow: 'inset 0 0 0 2.1vmin rgba(52,121,108,.05)', transformOrigin: 'center' }}
        initial={{ scale: 0.08, opacity: 0 }}
        animate={{ scale: [0.08, 0.08, 1.04, 1.04, 2.8], opacity: [0, 0, 1, 1, 0] }}
        transition={{ delay: 2.8, duration: 2.05, times: [0, 0.18, 0.43, 0.8, 1], ease: [0.16, 1, 0.3, 1] }} />
      <motion.div aria-hidden="true"
        style={{ position: 'absolute', left: '74.4%', top: '39.1%', width: '2.3vmin', height: '2.3vmin', borderRadius: '50%', background: '#F2B847' }}
        initial={{ scale: 0 }} animate={{ scale: [0, 1, 1, 0] }}
        transition={{ delay: 3.5, duration: 1.4, times: [0, 0.15, 0.68, 1], ease: EASE }} />
    </SceneFrame>
  );
}
