import { useEffect, useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  getGetPlatformAiProviderSettingsQueryKey,
  useGetPlatformAiProviderSettings,
  useUpdatePlatformAiProviderSettings,
} from '@workspace/api-client-react';
import type {
  AiProviderId,
  AiProviderSettingsInput,
} from '@workspace/api-client-react';
import { Check, Loader2, LockKeyhole, ShieldCheck } from 'lucide-react';

const providerLabels: Record<AiProviderId, string> = {
  replicate: 'Replicate',
  openai: 'OpenAI',
};

function mutationErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return 'AI routing could not be saved. The current configuration remains active.';
}

export function AiRoutingTab() {
  const queryClient = useQueryClient();
  const settings = useGetPlatformAiProviderSettings();
  const updateSettings = useUpdatePlatformAiProviderSettings();
  const [draft, setDraft] = useState<AiProviderSettingsInput | null>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    if (settings.data) {
      setDraft({
        analysisPrimaryProvider: settings.data.analysisPrimaryProvider,
        analysisFallbackProvider: settings.data.analysisFallbackProvider,
      });
      setSaved(false);
    }
  }, [settings.data]);

  const configured = settings.data;
  const providers = configured?.availableProviders ?? [];
  const hasInvalidSelection = useMemo(
    () =>
      !draft ||
      draft.analysisPrimaryProvider === draft.analysisFallbackProvider ||
      providers.some(
        (provider) =>
          provider.id === draft.analysisPrimaryProvider && !provider.enabled,
      ) ||
      (draft.analysisFallbackProvider !== null &&
        providers.some(
          (provider) =>
            provider.id === draft.analysisFallbackProvider && !provider.enabled,
        )),
    [draft, providers],
  );
  const isDirty =
    draft !== null &&
    configured !== undefined &&
    (draft.analysisPrimaryProvider !== configured.analysisPrimaryProvider ||
      draft.analysisFallbackProvider !== configured.analysisFallbackProvider);

  const save = () => {
    if (!draft || hasInvalidSelection) return;
    setSaved(false);
    updateSettings.mutate(
      { data: draft },
      {
        onSuccess: (updated) => {
          queryClient.setQueryData(getGetPlatformAiProviderSettingsQueryKey(), updated);
          setSaved(true);
        },
      },
    );
  };

  if (settings.isLoading) {
    return <div className="text-[12px] text-[#6a7776]">Loading AI routing…</div>;
  }

  if (settings.isError || !configured || !draft) {
    return (
      <div className="rounded-[11px] border border-[#e8c8bf] bg-[#fcf2ed] p-5 text-[12px] text-[#8e3f35]">
        AI routing is temporarily unavailable. Refresh the console and try again.
      </div>
    );
  }

  return (
    <section className="max-w-[820px] rounded-[15px] border border-[#dedbd1] bg-[#f8f7f2] p-5 sm:p-7" data-testid="panel-ai-routing">
      <div className="flex items-start justify-between gap-4 border-b border-[#e5e2d9] pb-5">
        <div>
          <p className="font-mono text-[10px] uppercase tracking-[.15em] text-[#ad7830]">Restricted control</p>
          <h2 className="mt-1 font-display text-[22px] font-semibold text-[#2a3e44]">Platform AI routing</h2>
          <p className="mt-2 max-w-[620px] text-[12px] leading-5 text-[#6a7776]">
            Set the provider Vendors Eye uses for change analysis across customer workspaces, plus
            one application-level fallback. Only connected providers can be selected.
          </p>
        </div>
        <div className="grid size-9 shrink-0 place-items-center rounded-full bg-[#e1efe8] text-[#397c70]">
          <ShieldCheck size={18} />
        </div>
      </div>

      <div className="mt-5 grid gap-4 md:grid-cols-2">
        <label className="block text-[11px] font-semibold text-[#5d706d]">
          Primary provider
          <select
            aria-label="Primary AI provider"
            value={draft.analysisPrimaryProvider}
            onChange={(event) => {
              setSaved(false);
              setDraft((current) => current ? {
                ...current,
                analysisPrimaryProvider: event.target.value as AiProviderId,
              } : current);
            }}
            disabled={updateSettings.isPending}
            data-testid="select-analysis-primary-provider"
            className="mt-1.5 w-full rounded-[8px] border border-[#d8d5cb] bg-[#fbfaf6] px-3 py-2.5 text-[12px] text-[#3d5558]"
          >
            {providers.map((provider) => (
              <option key={provider.id} value={provider.id} disabled={!provider.enabled}>
                {provider.label} {!provider.enabled ? '— unavailable' : ''}
              </option>
            ))}
          </select>
        </label>

        <label className="block text-[11px] font-semibold text-[#5d706d]">
          Fallback provider
          <select
            aria-label="Fallback AI provider"
            value={draft.analysisFallbackProvider ?? ''}
            onChange={(event) => {
              setSaved(false);
              setDraft((current) => current ? {
                ...current,
                analysisFallbackProvider: (event.target.value || null) as AiProviderId | null,
              } : current);
            }}
            disabled={updateSettings.isPending}
            data-testid="select-analysis-fallback-provider"
            className="mt-1.5 w-full rounded-[8px] border border-[#d8d5cb] bg-[#fbfaf6] px-3 py-2.5 text-[12px] text-[#3d5558]"
          >
            <option value="">No fallback provider</option>
            {providers.map((provider) => (
              <option
                key={provider.id}
                value={provider.id}
                disabled={!provider.enabled || provider.id === draft.analysisPrimaryProvider}
              >
                {provider.label} {provider.id === draft.analysisPrimaryProvider ? '— already primary' : !provider.enabled ? '— unavailable' : ''}
              </option>
            ))}
          </select>
        </label>
      </div>

      <div className="mt-5 space-y-2">
        {providers.map((provider) => (
          <div key={provider.id} className={`flex items-start gap-3 rounded-[9px] border p-3 ${provider.enabled ? 'border-[#dce8df] bg-[#f4faf5]' : 'border-[#e4e1d8] bg-[#f1efe9]'}`}>
            <span className={`mt-0.5 grid size-5 shrink-0 place-items-center rounded-full ${provider.enabled ? 'bg-[#d9ede4] text-[#347b70]' : 'bg-[#e6e3db] text-[#8b948d]'}`}>
              {provider.enabled ? <Check size={12} strokeWidth={3} /> : <LockKeyhole size={11} />}
            </span>
            <div>
              <p className="text-[12px] font-semibold text-[#425b5b]">{provider.label || providerLabels[provider.id]}</p>
              <p className="mt-0.5 text-[10px] leading-4 text-[#89958f]">{provider.detail}</p>
            </div>
          </div>
        ))}
      </div>

      {updateSettings.isError && (
        <p className="mt-4 rounded-[8px] border border-[#e8c8bf] bg-[#fcf2ed] p-3 text-[12px] text-[#a74b3e]" role="alert">
          {mutationErrorMessage(updateSettings.error)}
        </p>
      )}
      {saved && !updateSettings.isPending && (
        <p className="mt-4 inline-flex items-center gap-1.5 text-[12px] text-[#347b70]" role="status">
          <Check size={14} /> AI routing saved.
        </p>
      )}

      <div className="mt-6 flex flex-col-reverse items-start justify-between gap-3 border-t border-[#e5e2d9] pt-5 sm:flex-row sm:items-center">
        <p className="text-[10px] leading-4 text-[#929c95]">
          Credentials and capability checks stay on the server.
        </p>
        <button
          type="button"
          onClick={save}
          disabled={!isDirty || hasInvalidSelection || updateSettings.isPending}
          data-testid="button-save-ai-routing"
          className="inline-flex items-center gap-2 rounded-[8px] bg-[#397c70] px-4 py-2.5 text-[12px] font-semibold text-[#eff7f1] transition hover:bg-[#28685f] disabled:cursor-not-allowed disabled:opacity-50"
        >
          {updateSettings.isPending && <Loader2 size={14} className="animate-spin" />}
          {updateSettings.isPending ? 'Saving routing…' : 'Save routing'}
        </button>
      </div>
    </section>
  );
}