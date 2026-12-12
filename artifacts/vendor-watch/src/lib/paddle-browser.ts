type PaddleEvent = { name: string };

export type PaddleBrowser = {
  Environment: { set: (environment: 'sandbox') => void };
  Initialize: (options: { token: string; eventCallback: (event: PaddleEvent) => void }) => void;
  Checkout: {
    open: (options: { transactionId: string; settings: { displayMode: 'overlay'; theme: 'light'; locale: 'en' } }) => void;
    close: () => void;
  };
};

let pending: Promise<PaddleBrowser> | null = null;

export function loadPaddle(): Promise<PaddleBrowser> {
  const browser = window as Window & { Paddle?: PaddleBrowser };
  if (browser.Paddle) return Promise.resolve(browser.Paddle);
  if (pending) return pending;
  pending = new Promise<PaddleBrowser>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://cdn.paddle.com/paddle/v2/paddle.js';
    script.async = true;
    const timeout = window.setTimeout(() => fail(), 15_000);
    function fail() {
      window.clearTimeout(timeout);
      script.remove();
      pending = null;
      reject(new Error('Secure checkout could not load. Check your connection and try again.'));
    }
    script.onerror = fail;
    script.onload = () => {
      window.clearTimeout(timeout);
      if (browser.Paddle) resolve(browser.Paddle);
      else fail();
    };
    document.head.appendChild(script);
  });
  return pending;
}
