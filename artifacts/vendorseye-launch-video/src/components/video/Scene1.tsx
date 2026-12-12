import { motion } from 'framer-motion';
import { EASE, MicroLabel, SceneFrame, SignalRule } from './ScenePrimitives';

export function Scene1() {
  return (
    <SceneFrame>
      <div aria-hidden="true" style={{ position: 'absolute', inset: 0, background: 'radial-gradient(ellipse at 77% 49%, #285E55 0%, #193E43 48%, #15373B 100%)' }} />
      <SignalRule top="25%" left="6%" width="25%" delay={0.16} />
      <SignalRule top="74%" left="14%" width="42%" delay={0.72} opacity={0.4} />
      <MicroLabel style={{ position: 'absolute', top: '12%', left: '7%', color: '#9FE4D2' }}>
        PROVIDER WATCH / LIVE
      </MicroLabel>
      <motion.div
        aria-hidden="true"
        style={{
          position: 'absolute', width: '62vmin', height: '62vmin', borderRadius: '50%',
          border: '1.1vmin solid #9FE4D2', right: '7%', top: '18%',
          boxShadow: '0 0 0 1px rgba(159,228,210,.16), inset 0 0 0 2.1vmin rgba(159,228,210,.05)',
        }}
        initial={{ scale: 0.48, opacity: 0, x: '17%' }}
        animate={{ scale: [0.48, 1.08, 1], opacity: 1, x: ['17%', '0%', '0%'] }}
        transition={{ duration: 1.02, times: [0, 0.56, 1], ease: [0.18, 1.1, 0.24, 1] }}
      />
      <motion.div
        aria-hidden="true"
        style={{ position: 'absolute', width: '2.3vmin', height: '2.3vmin', borderRadius: '50%', background: '#F2B847', top: '39%', right: '24%' }}
        initial={{ scale: 0 }}
        animate={{ scale: [0, 1.3, 1], opacity: [0, 1, 0.74] }}
        transition={{ delay: 0.95, duration: 0.62, ease: [0.2, 1.25, 0.3, 1] }}
      />
      <div style={{ position: 'absolute', left: '7%', top: '34%', width: '53%' }}>
        <motion.h1
          className="headline"
          style={{ fontSize: '15vmin', lineHeight: 0.82, margin: 0, color: '#F6F4EC' }}
          initial={{ opacity: 0, y: 32, clipPath: 'inset(0 0 100% 0)' }}
          animate={{ opacity: 1, y: 0, clipPath: 'inset(0 0 0% 0)' }}
          transition={{ delay: 0.18, duration: 0.48, ease: EASE }}
        >
          CHANGE.
        </motion.h1>
        <motion.div
          className="headline"
          style={{ fontSize: '10.5vmin', lineHeight: 0.95, marginTop: '1.5vmin', color: '#9FE4D2' }}
          initial={{ opacity: 0, y: 28, clipPath: 'inset(100% 0 0 0)' }}
          animate={{ opacity: 1, y: 0, clipPath: 'inset(0% 0 0 0)' }}
          transition={{ delay: 0.78, duration: 0.42, ease: EASE }}
        >
          HAPPENS.
        </motion.div>
        <motion.p
          style={{ fontSize: '2.8vmin', lineHeight: 1.35, maxWidth: '42vmin', margin: '4.2vmin 0 0', color: 'rgba(246,244,236,.75)' }}
          initial={{ opacity: 0, x: -16 }}
          animate={{ opacity: 1, x: 0 }}
          transition={{ delay: 1.55, duration: 0.38, ease: EASE }}
        >
          The important detail can hide in plain sight.
        </motion.p>
      </div>
      <motion.div
        aria-hidden="true"
        style={{ position: 'absolute', top: 0, right: '18%', width: '1px', height: '100%', background: 'linear-gradient(transparent,#9FE4D2,transparent)', opacity: 0.45, transformOrigin: 'center' }}
        animate={{ rotate: [0, 18, 0], x: [0, -30, 0] }}
        transition={{ duration: 4, ease: 'easeInOut' }}
      />
      <motion.div
        aria-hidden="true"
        style={{ position: 'absolute', right: '21%', top: '28%', width: '62vmin', height: '62vmin', borderRadius: '50%', border: '1px dashed rgba(159,228,210,.3)' }}
        animate={{ rotate: 360 }}
        transition={{ duration: 18, ease: 'linear', repeat: Infinity }}
      />
    </SceneFrame>
  );
}
