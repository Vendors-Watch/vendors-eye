import { renderToString } from 'react-dom/server';
import App from './App';
import { publicPages } from '../../../scripts/public-site.mjs';

export const pages = publicPages;
export function render(pathname: string) {
  return renderToString(<App ssrPath={pathname} />);
}
