import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { useQueryClient } from '@tanstack/react-query';
import { Check, Layers3, Plus, RefreshCw, X } from 'lucide-react';
import { getListServicesQueryKey, useCreateService, useListServices, useListVendors, useUpdateService } from '@workspace/api-client-react';
import type { Service, ServiceInput } from '@workspace/api-client-react';
import { Form } from '@/components/ui/form';

const fieldClass = 'mt-1.5 w-full rounded-[8px] border border-[#d8d5cb] bg-[#fbfaf6] px-3 py-2.5 text-[13px] text-[#3d5558]';
const panelClass = 'rounded-[15px] border border-[#dedbd1] bg-[#f8f7f2] p-5 sm:p-6';
const blank: ServiceInput = { name: '', description: null, vendorIds: [], providerModels: [] };

function ServiceEditor({ service, vendors, onClose }: { service: Service | null; vendors: { id: number; name: string; monitored: boolean }[]; onClose: () => void }) {
  const client = useQueryClient();
  const create = useCreateService();
  const update = useUpdateService();
  const form = useForm<ServiceInput>({ defaultValues: service ? { name: service.name, description: service.description, vendorIds: service.vendorIds, providerModels: service.providerModels } : blank });
  const selected = form.watch('vendorIds') ?? [];
  const providerModels = form.watch('providerModels') ?? [];
  const pending = create.isPending || update.isPending;
  const error = create.error || update.error;
  const submit = form.handleSubmit(async (values) => {
    const name = values.name.trim();
    if (!name) { form.setError('name', { message: 'Enter a service name.' }); return; }
    if (name.length > 120) { form.setError('name', { message: 'Use 120 characters or fewer.' }); return; }
    if ((values.description ?? '').length > 500) { form.setError('description', { message: 'Use 500 characters or fewer.' }); return; }
    const data: ServiceInput = {
      name,
      description: values.description?.trim() || null,
      vendorIds: values.vendorIds,
      providerModels: (values.providerModels ?? [])
        .filter((mapping) => values.vendorIds.includes(mapping.vendorId))
        .map((mapping) => ({
          vendorId: mapping.vendorId,
          modelIds: mapping.modelIds.map((modelId) => modelId.trim()).filter(Boolean),
        })),
    };
    try {
      if (service) await update.mutateAsync({ serviceId: service.id, data });
      else await create.mutateAsync({ data });
      await client.invalidateQueries({ queryKey: getListServicesQueryKey() });
      await client.invalidateQueries({ predicate: (query) => typeof query.queryKey[0] === 'string' && /^\/api\/changes\/\d+\/impact$/.test(query.queryKey[0]) });
      onClose();
    } catch { /* Retain the form so the user can correct or retry. */ }
  });
  return (
    <section className={`${panelClass} border-[#a8cbbd] shadow-[0_12px_30px_rgba(47,54,47,.07)]`} data-testid="panel-service-editor">
       <div className="flex items-center justify-between gap-3"><div><p className="font-mono text-[10px] uppercase tracking-[.15em] text-[#a07638]">System &amp; service dependency</p><h2 className="mt-1 font-display text-[20px] font-semibold text-[#2a3e44]">{service ? 'Edit system or service' : 'Add a system or service'}</h2></div><button type="button" data-testid="button-close-service-editor" aria-label="Close editor" onClick={onClose} className="rounded-lg p-2 text-[#72817b] hover:bg-[#e9ece5]"><X size={17} /></button></div>
      <Form {...form}><form onSubmit={submit} className="mt-5 space-y-5">
         <label className="block text-[11px] font-semibold text-[#5d706d]">System or service name<input {...form.register('name')} maxLength={121} data-testid="input-service-name" className={fieldClass} placeholder="e.g. Customer support assistant" /></label>
        {form.formState.errors.name && <p role="alert" className="text-[11px] text-[#a5483c]">{form.formState.errors.name.message}</p>}
        <label className="block text-[11px] font-semibold text-[#5d706d]">Description <span className="font-normal text-[#89958f]">optional</span><textarea {...form.register('description')} maxLength={501} data-testid="input-service-description" rows={3} className={`${fieldClass} resize-y`} placeholder="What does this service do?" /></label>
        {form.formState.errors.description && <p role="alert" className="text-[11px] text-[#a5483c]">{form.formState.errors.description.message}</p>}
          <fieldset><legend className="text-[11px] font-semibold text-[#5d706d]">Monitored vendor dependencies</legend><p className="mt-1 text-[11px] text-[#7b8882]">Select each provider this service relies on. Add exact model IDs when known; a provider link alone does not confirm which model is used.</p>
          <div className="mt-3 grid gap-2 sm:grid-cols-2">{vendors.filter((vendor) => vendor.monitored || selected.includes(vendor.id)).map((vendor) => <label key={vendor.id} className="flex cursor-pointer items-center gap-3 rounded-[9px] border border-[#e2dfd5] bg-[#fbfaf6] px-3 py-3 text-[12px] text-[#3d5558]"><input type="checkbox" data-testid={`checkbox-service-vendor-${vendor.id}`} checked={selected.includes(vendor.id)} onChange={() => form.setValue('vendorIds', selected.includes(vendor.id) ? selected.filter((id) => id !== vendor.id) : [...selected, vendor.id], { shouldDirty: true })} className="accent-[#397c70]" /><span>{vendor.name}</span>{!vendor.monitored && <span className="ml-auto text-[10px] text-[#9a691d]">Not monitored</span>}</label>)}</div>
           <div className="mt-4 space-y-3">{vendors.filter((vendor) => selected.includes(vendor.id)).map((vendor) => {
             const modelIds = providerModels.find((mapping) => mapping.vendorId === vendor.id)?.modelIds ?? [];
             return <label key={vendor.id} className="block text-[11px] font-semibold text-[#5d706d]">{vendor.name} model IDs <span className="font-normal text-[#89958f]">optional, comma-separated</span><input data-testid={`input-service-model-ids-${vendor.id}`} value={modelIds.join(', ')} onChange={(event) => {
               const nextModelIds = event.target.value.split(',').map((modelId) => modelId.trim()).filter(Boolean);
               const next = providerModels.filter((mapping) => mapping.vendorId !== vendor.id);
               next.push({ vendorId: vendor.id, modelIds: nextModelIds });
               form.setValue('providerModels', next, { shouldDirty: true });
             }} maxLength={1200} className={fieldClass} placeholder="e.g. claude-sonnet-4-5-20250929" /></label>;
           })}</div>
          {!vendors.some((vendor) => vendor.monitored) && <p className="mt-3 text-[11px] text-[#8a6b40]">No monitored vendors yet. You can save this service without a dependency.</p>}
        </fieldset>
        {error && <p role="alert" data-testid="status-service-error" className="rounded-lg border border-[#e8c8bf] bg-[#fcf2ed] p-3 text-[12px] text-[#a5483c]">Could not save the service. Check your access and connection, then try again. {error instanceof Error ? error.message : ''}</p>}
        <div className="flex justify-end gap-2 border-t border-[#e5e2d9] pt-4"><button type="button" data-testid="button-cancel-service" onClick={onClose} className="rounded-lg border border-[#d7d4ca] px-4 py-2.5 text-[12px] font-semibold text-[#657671]">Cancel</button><button type="submit" data-testid="button-save-service" disabled={pending} className="inline-flex items-center gap-2 rounded-lg bg-[#397c70] px-4 py-2.5 text-[12px] font-semibold text-[#eff7f1] hover:bg-[#28685f] disabled:opacity-60">{pending ? <RefreshCw size={14} className="animate-spin" /> : <Check size={14} />}{pending ? 'Saving…' : 'Save service'}</button></div>
      </form></Form>
    </section>
  );
}

export default function ServicesPage() {
  const services = useListServices();
  const vendors = useListVendors();
  const client = useQueryClient();
  const [editing, setEditing] = useState<Service | null | 'new'>(null);
  const [search, setSearch] = useState('');
  const vendorNames = new Map(vendors.data?.map((vendor) => [vendor.id, vendor.name]) ?? []);
  const filtered = services.data?.filter((service) => `${service.name} ${service.description ?? ''}`.toLowerCase().includes(search.toLowerCase())) ?? [];
  return <div data-testid="page-services">
     <div className="mb-7 flex flex-col justify-between gap-5 sm:flex-row sm:items-end"><div><p className="font-mono text-[10px] uppercase tracking-[.2em] text-[#ad7830]">Workspace / dependency map</p><h1 data-testid="heading-page-title" className="mt-2 font-display text-[clamp(30px,4vw,46px)] font-semibold leading-[1.03] tracking-[-.045em] text-[#1e3037]">Systems &amp; services, mapped.</h1><p className="mt-3 max-w-[650px] text-[14px] leading-6 text-[#6a7776]">List the applications, workflows, and services your company relies on, then link each to monitored vendors. When a vendor changes, these links suggest what may be affected for your team to confirm.</p></div><button type="button" data-testid="button-add-service" onClick={() => setEditing('new')} className="inline-flex shrink-0 items-center justify-center gap-2 rounded-[8px] bg-[#397c70] px-4 py-2.5 text-[12px] font-semibold text-[#eff7f1] hover:bg-[#28685f]"><Plus size={15} /> Add a system or service</button></div>
      <section className={`${panelClass} mb-5`} aria-label="How the dependency map supports change reviews" data-testid="panel-service-workflow">
       <h2 className="font-display text-[16px] font-semibold text-[#2a3e44]">How this helps with change reviews</h2>
       <ol className="mt-3 grid gap-3 text-[12px] leading-5 text-[#6a7776] sm:grid-cols-3">
          <li><strong className="text-[#315b53]">1. Map dependencies.</strong> Select providers and record exact model IDs when known.</li>
          <li><strong className="text-[#315b53]">2. Review a change.</strong> Model-specific changes match only services with that recorded model ID.</li>
         <li><strong className="text-[#315b53]">3. Confirm and assign.</strong> Your team confirms the impact and assigns a member to own that review.</li>
       </ol>
     </section>
    {editing && !vendors.isLoading && !vendors.isError && <div className="mb-5"><ServiceEditor key={editing === 'new' ? 'new' : editing.id} service={editing === 'new' ? null : editing} vendors={vendors.data ?? []} onClose={() => setEditing(null)} /></div>}
    {vendors.isError && <div className="mb-5 rounded-xl border border-[#e8c8bf] bg-[#fcf2ed] p-4 text-[12px] text-[#8b5148]">Vendor catalog unavailable. Retry before changing service mappings. <button type="button" data-testid="button-retry-service-vendors" onClick={() => void vendors.refetch()} className="ml-2 font-semibold underline">Retry</button></div>}
    <div className="mb-4 flex flex-wrap items-center justify-between gap-3"><input value={search} onChange={(event) => setSearch(event.target.value)} data-testid="input-search-services" aria-label="Search systems and services" placeholder="Search systems & services" className={`${fieldClass} mt-0 max-w-[340px]`} /><span className="font-mono text-[10px] uppercase tracking-[.13em] text-[#8b948d]">{services.data?.length ?? 0} mapped / workspace</span></div>
     {services.isLoading ? <div data-testid="state-services-loading" className="space-y-3">{[1, 2, 3].map((n) => <div key={n} className="skeleton h-28 rounded-xl" />)}</div> : services.isError ? <div data-testid="state-services-error" className={panelClass}><p className="text-[13px] text-[#a5483c]">Systems &amp; services could not be loaded.</p><button type="button" data-testid="button-retry-services" onClick={() => void client.invalidateQueries({ queryKey: getListServicesQueryKey() })} className="mt-3 text-[12px] font-semibold text-[#397c70] underline">Try again</button></div> : !filtered.length ? <div className={`${panelClass} py-12 text-center`} data-testid="state-services-empty"><Layers3 size={25} className="mx-auto text-[#6b9d8b]" /><h2 className="mt-3 font-display text-[20px] text-[#2a3e44]">{search ? 'No systems or services match.' : 'Start with a system or service your team relies on.'}</h2><p className="mt-2 text-[12px] text-[#7b8882]">{search ? 'Try another name or description.' : 'Add its name, provider dependencies, and exact model IDs when known.'}</p>{search && <button type="button" data-testid="button-clear-service-search" onClick={() => setSearch('')} className="mt-4 text-[12px] font-semibold text-[#397c70] underline">Clear search</button>}</div> : <div className="space-y-3">{filtered.map((service) => <article key={service.id} data-testid={`card-service-${service.id}`} className={`${panelClass} flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between`}><div className="min-w-0"><div className="flex items-center gap-2"><span className="grid size-8 place-items-center rounded-lg bg-[#e6f0e9] text-[#397c70]"><Layers3 size={16} /></span><h2 className="font-display text-[18px] font-semibold text-[#2a3e44]">{service.name}</h2></div><p className="mt-2 text-[12px] leading-5 text-[#6a7776]">{service.description || 'No description recorded.'}</p><div className="mt-3 flex flex-wrap gap-1.5">{service.vendorIds.length ? service.vendorIds.map((id) => {
       const modelIds = service.providerModels?.find((mapping) => mapping.vendorId === id)?.modelIds ?? [];
       return <span key={id} className="rounded-full border border-[#c7dbd0] bg-[#eaf3ee] px-2.5 py-1 font-mono text-[10px] text-[#39776e]">{vendorNames.get(id) ?? `Vendor #${id}`}{modelIds.length ? ` · ${modelIds.join(', ')}` : ' · model not recorded'}</span>;
     }) : <span className="font-mono text-[10px] text-[#a07638]">No linked vendors</span>}</div></div><button type="button" data-testid={`button-edit-service-${service.id}`} disabled={vendors.isError || vendors.isLoading} onClick={() => setEditing(service)} className="shrink-0 rounded-lg border border-[#d7d4ca] px-3.5 py-2 text-[12px] font-semibold text-[#4d6262] hover:border-[#96bbb0] disabled:opacity-50">Edit mapping</button></article>)}</div>}
  </div>;
}