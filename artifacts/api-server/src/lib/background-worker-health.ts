let available = process.env.VENDOR_WATCH_SUPERVISED !== "true";

export function setBackgroundWorkerAvailable(value: boolean) {
  available = value;
}

export function isBackgroundWorkerAvailable() {
  return available;
}
