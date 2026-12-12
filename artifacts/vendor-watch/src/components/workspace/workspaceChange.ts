import { invalidateCurrentWorkspaceMutations } from '@/lib/mutation-identity';

const workspaceChangeChannelName = 'vendors-eye-workspace-change';
const workspaceChangeStorageKey = 'vendors-eye-workspace-change';
const workspaceChangeSourceId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
let workspaceChangeRevision = 0;

type WorkspaceChangeSignal = { eventId: string; sourceId?: string };

function parseWorkspaceChangeSignal(value: unknown): WorkspaceChangeSignal | null {
  if (
    typeof value === 'object' &&
    value !== null &&
    'eventId' in value &&
    typeof value.eventId === 'string'
  ) {
    return {
      eventId: value.eventId,
      ...('sourceId' in value && typeof value.sourceId === 'string'
        ? { sourceId: value.sourceId }
        : {}),
    };
  }
  return null;
}

export function announceWorkspaceChange() {
  invalidateCurrentWorkspaceMutations();
  workspaceChangeRevision += 1;
  const signal: WorkspaceChangeSignal = {
    eventId: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
    sourceId: workspaceChangeSourceId,
  };

  try {
    window.localStorage.setItem(workspaceChangeStorageKey, JSON.stringify(signal));
  } catch {
    // BroadcastChannel still informs other tabs when browser storage is restricted.
  }

  try {
    const channel = new BroadcastChannel(workspaceChangeChannelName);
    channel.postMessage(signal);
    channel.close();
  } catch {
    // The storage event above is the fallback for browsers without BroadcastChannel.
  }
}

export function getWorkspaceChangeRevision() {
  return workspaceChangeRevision;
}

export function listenForWorkspaceChanges(onChange: () => void) {
  const handledEventIds = new Set<string>();
  const handleSignal = (value: unknown) => {
    const signal = parseWorkspaceChangeSignal(value);
    if (
      !signal ||
      signal.sourceId === workspaceChangeSourceId ||
      handledEventIds.has(signal.eventId)
    ) return;
    handledEventIds.add(signal.eventId);
    workspaceChangeRevision += 1;
    invalidateCurrentWorkspaceMutations();
    onChange();
  };
  const handleStorage = (event: StorageEvent) => {
    if (event.key !== workspaceChangeStorageKey || !event.newValue) return;
    try {
      handleSignal(JSON.parse(event.newValue) as unknown);
    } catch {
      // Ignore malformed values; this signal only prompts a canonical session reload.
    }
  };
  let channel: BroadcastChannel | null = null;

  window.addEventListener('storage', handleStorage);
  try {
    channel = new BroadcastChannel(workspaceChangeChannelName);
    channel.addEventListener('message', (event: MessageEvent<unknown>) => {
      handleSignal(event.data);
    });
  } catch {
    // Storage events remain available when BroadcastChannel is unsupported.
  }

  return () => {
    window.removeEventListener('storage', handleStorage);
    channel?.close();
  };
}
