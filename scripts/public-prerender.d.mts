// Structurally compatible with Vite plugins in either artifact, without making
// the root workspace depend on a specific Vite version.
export function publicPrerender(options: {
  createServer: (...args: any[]) => Promise<any>;
  entry: string;
  discovery?: boolean;
}): any;
export function renderDocument(template: string, page?: { title: string; description: string }, pathname?: string, body?: string): string;
