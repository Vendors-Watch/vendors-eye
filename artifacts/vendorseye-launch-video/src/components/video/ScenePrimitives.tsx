import type { CSSProperties, ReactNode } from 'react';
import { motion } from 'framer-motion';

export const EASE = [0.22, 1, 0.36, 1] as const;

export function SceneFrame({
  children,
  tone = 'dark',
  className = '',
}: {
  children: ReactNode;
  tone?: 'dark' | 'paper' | 'green';
  className?: string;
}) {
  const background =
    tone === 'paper' ? '#F6F4EC' : tone === 'green' ? '#34796C' : '#193E43';
  const color = tone === 'green' ? '#F6F4EC' : tone === 'paper' ? '#193E43' : '#F6F4EC';
  return (
    <motion.section
      className={`film-grain absolute inset-0 overflow-hidden ${className}`}
      style={{ background, color }}
      initial={{ opacity: 0, scale: 1.025, clipPath: 'inset(0 0 0 7%)' }}
      animate={{ opacity: 1, scale: 1, clipPath: 'inset(0 0 0 0%)' }}
      exit={{ opacity: 0, scale: 1.015, clipPath: 'inset(0 100% 0 0)' }}
      transition={{ duration: 0.42, ease: EASE }}
    >
      {children}
    </motion.section>
  );
}

export function SignalRule({
  top,
  left,
  width,
  delay = 0,
  color = '#9FE4D2',
  opacity = 0.7,
}: {
  top: string;
  left: string;
  width: string;
  delay?: number;
  color?: string;
  opacity?: number;
}) {
  return (
    <motion.div
      aria-hidden="true"
      style={{ position: 'absolute', top, left, width, height: '1px', background: color, opacity }}
      initial={{ scaleX: 0, transformOrigin: 'left' }}
      animate={{ scaleX: 1 }}
      transition={{ duration: 0.55, delay, ease: EASE }}
    />
  );
}

export function MicroLabel({ children, style }: { children: ReactNode; style?: CSSProperties }) {
  return (
    <span
      className="mono"
      style={{
        display: 'block',
        fontSize: '1.9vmin',
        lineHeight: 1.4,
        textTransform: 'uppercase',
        ...style,
      }}
    >
      {children}
    </span>
  );
}
