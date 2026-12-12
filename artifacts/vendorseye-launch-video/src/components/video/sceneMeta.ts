// Optional scene metadata for Replit workspace integrations. When the
// workspace's scene controls are enabled for this project, a viewer's click on
// a scene segment scopes their next chat request to that scene's source file.
// Fill one entry per SCENE_DURATIONS key in VideoTemplate.tsx only when a
// skill reference asks for it; otherwise leave the map empty. Scenes missing
// from the map still play and can be jumped to.
//
// Example:
//   export const SCENE_DETAILS: Record<string, SceneDetails> = {
//     open: { title: 'Intro', filePath: 'src/components/video/video_scenes/Scene1.tsx' },
//   };

export interface SceneDetails {
  title: string;
  filePath: string;
}

export const SCENE_DETAILS: Record<string, SceneDetails> = {
  signal: { title: 'The missed signal', filePath: 'src/components/video/Scene1.tsx' },
  monitor: { title: 'Always watching', filePath: 'src/components/video/Scene2.tsx' },
  evidence: { title: 'Show your work', filePath: 'src/components/video/Scene3.tsx' },
  impact: { title: 'Understand the impact', filePath: 'src/components/video/Scene4.tsx' },
  recommendation: { title: 'Know what to do', filePath: 'src/components/video/Scene5.tsx' },
  brand: { title: 'Vendors Eye', filePath: 'src/components/video/Scene6.tsx' },
};
