import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  getGetNotificationInboxQueryKey,
  getListPlatformAnnouncementsQueryKey,
  useCreatePlatformAnnouncement,
  useListPlatformAnnouncements,
  useUpdatePlatformAnnouncement,
} from "@workspace/api-client-react";
import type { PlatformAnnouncement } from "@workspace/api-client-react";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { useForm } from "react-hook-form";
import { AlertCircle, Archive, Check, Megaphone, RefreshCw, Save, Send, SquarePen } from "lucide-react";
import { Form } from "@/components/ui/form";

const formSchema = z.object({
  title: z.string().trim().min(1, "Enter a title").max(180),
  message: z.string().trim().min(1, "Enter the update details").max(2000),
  href: z.string().trim().min(1, "Enter an internal link").max(300)
    .refine((value) => value.startsWith("/") && !value.startsWith("//"), "Use a link within Vendors Eye"),
});
type AnnouncementFields = z.infer<typeof formSchema>;

const inputClass = "mt-1.5 w-full rounded-[8px] border border-[#d8d5cb] bg-[#fbfaf6] px-3 py-2.5 text-[12px] leading-5 text-[#334b4e] outline-none focus:border-[#72a398]";

function statusLabel(status: PlatformAnnouncement["status"]) {
  return status === "published" ? "Published" : status === "archived" ? "Archived" : "Draft";
}

function AnnouncementEditor({
  announcement,
  onSaved,
}: {
  announcement: PlatformAnnouncement;
  onSaved: () => void;
}) {
  const form = useForm<AnnouncementFields>({
    resolver: zodResolver(formSchema),
    defaultValues: { title: announcement.title, message: announcement.message, href: announcement.href },
  });
  const { reset } = form;
  const update = useUpdatePlatformAnnouncement();
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    reset({ title: announcement.title, message: announcement.message, href: announcement.href });
    setSaved(false);
  }, [announcement.id, announcement.updatedAt, reset]);

  const submit = form.handleSubmit((values) => {
    setSaved(false);
    update.mutate(
      { announcementId: announcement.id, data: values },
      { onSuccess: () => { setSaved(true); onSaved(); } },
    );
  });

  const changeStatus = (status: "published" | "archived") => {
    setSaved(false);
    update.mutate(
      { announcementId: announcement.id, data: { status } },
      { onSuccess: onSaved },
    );
  };

  return (
    <Form {...form}>
      <form onSubmit={submit} data-testid={`form-platform-announcement-${announcement.id}`} className="space-y-3">
        <div className="grid gap-3 md:grid-cols-2">
          <label className="block text-[10px] font-semibold uppercase tracking-[.08em] text-[#657474]">
            Title
            <input {...form.register("title")} maxLength={180} data-testid={`input-platform-announcement-title-${announcement.id}`} className={inputClass} />
            {form.formState.errors.title && <span role="alert" className="mt-1 block normal-case tracking-normal text-[#a74b3e]">{form.formState.errors.title.message}</span>}
          </label>
          <label className="block text-[10px] font-semibold uppercase tracking-[.08em] text-[#657474]">
            Internal link
            <input {...form.register("href")} maxLength={300} placeholder="/app/updates" data-testid={`input-platform-announcement-href-${announcement.id}`} className={inputClass} />
            {form.formState.errors.href && <span role="alert" className="mt-1 block normal-case tracking-normal text-[#a74b3e]">{form.formState.errors.href.message}</span>}
          </label>
        </div>
        <label className="block text-[10px] font-semibold uppercase tracking-[.08em] text-[#657474]">
          Update details
          <textarea {...form.register("message")} maxLength={2000} rows={3} data-testid={`input-platform-announcement-message-${announcement.id}`} className={`${inputClass} resize-y`} />
          {form.formState.errors.message && <span role="alert" className="mt-1 block normal-case tracking-normal text-[#a74b3e]">{form.formState.errors.message.message}</span>}
        </label>
        <div className="flex flex-wrap items-center gap-2 border-t border-[#ebe8df] pt-3">
          <button type="submit" disabled={update.isPending} data-testid={`button-save-platform-announcement-${announcement.id}`} className="inline-flex min-h-9 items-center gap-1.5 rounded-[8px] bg-[#397c70] px-3 py-2 text-[10px] font-semibold text-white disabled:opacity-50">
            {update.isPending ? <RefreshCw size={12} className="animate-spin" /> : saved ? <Check size={12} /> : <Save size={12} />}
            {update.isPending ? "Saving…" : saved ? "Saved" : "Save changes"}
          </button>
          {announcement.status !== "published" && announcement.status !== "archived" && (
            <button type="button" onClick={() => changeStatus("published")} disabled={update.isPending} data-testid={`button-publish-platform-announcement-${announcement.id}`} className="inline-flex min-h-9 items-center gap-1.5 rounded-[8px] border border-[#c6d8ce] bg-[#e8f1eb] px-3 py-2 text-[10px] font-semibold text-[#28685f] disabled:opacity-50">
              <Send size={12} /> Publish
            </button>
          )}
          {announcement.status !== "archived" && (
            <button type="button" onClick={() => changeStatus("archived")} disabled={update.isPending} data-testid={`button-archive-platform-announcement-${announcement.id}`} className="inline-flex min-h-9 items-center gap-1.5 rounded-[8px] border border-[#d8d5cb] px-3 py-2 text-[10px] font-semibold text-[#657474] disabled:opacity-50">
              <Archive size={12} /> Archive
            </button>
          )}
          {update.isError && <span role="alert" className="text-[10px] text-[#a74b3e]">Could not save this update. Try again.</span>}
        </div>
      </form>
    </Form>
  );
}

export default function PlatformAnnouncementsManager() {
  const queryClient = useQueryClient();
  const announcements = useListPlatformAnnouncements({
    query: { queryKey: getListPlatformAnnouncementsQueryKey(), refetchInterval: 60_000 },
  });
  const create = useCreatePlatformAnnouncement();
  const createForm = useForm<AnnouncementFields>({
    resolver: zodResolver(formSchema),
    defaultValues: { title: "", message: "", href: "/app/updates" },
  });
  const [createError, setCreateError] = useState<string | null>(null);

  const refreshData = () => {
    void queryClient.invalidateQueries({ queryKey: getListPlatformAnnouncementsQueryKey() });
    void queryClient.invalidateQueries({ queryKey: getGetNotificationInboxQueryKey() });
  };

  const submitDraft = createForm.handleSubmit((values) => {
    setCreateError(null);
    create.mutate({ data: values }, {
      onSuccess: () => {
        createForm.reset({ title: "", message: "", href: "/app/updates" });
        refreshData();
      },
      onError: () => setCreateError("The draft could not be created. Try again."),
    });
  });

  return (
    <main className="space-y-5" data-testid="page-platform-announcements">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="font-mono text-[9px] uppercase tracking-[.15em] text-[#9a7337]">Platform operations / publishing</p>
          <h1 className="mt-1 font-display text-[25px] font-semibold tracking-[-.035em] text-[#20383d]">Product updates</h1>
          <p className="mt-1 max-w-[620px] text-[12px] leading-5 text-[#6a7776]">Write a draft, publish it to the customer banner and update history, or archive it without removing it from history.</p>
        </div>
        <button type="button" onClick={() => void announcements.refetch()} disabled={announcements.isFetching} data-testid="button-refresh-platform-announcements" className="inline-flex items-center gap-1.5 rounded-[8px] border border-[#d8d5cb] px-3 py-2 text-[10px] font-semibold text-[#397c70] disabled:opacity-50">
          <RefreshCw size={12} className={announcements.isFetching ? "animate-spin" : ""} /> Refresh
        </button>
      </header>

      <section className="rounded-[13px] border border-[#dedfd5] bg-[#faf9f3] p-4 sm:p-5" aria-labelledby="new-announcement-heading">
        <div className="mb-4 flex items-center gap-2">
          <span className="grid size-8 place-items-center rounded-[8px] bg-[#e8f1eb] text-[#397c70]"><Megaphone size={15} /></span>
          <div>
            <h2 id="new-announcement-heading" className="font-display text-[15px] font-semibold text-[#2b4245]">Create a draft</h2>
            <p className="text-[10px] text-[#87928d]">Only platform operators can publish customer-facing updates.</p>
          </div>
        </div>
        <Form {...createForm}>
          <form onSubmit={submitDraft} data-testid="form-create-platform-announcement" className="space-y-3">
            <div className="grid gap-3 md:grid-cols-2">
              <label className="block text-[10px] font-semibold uppercase tracking-[.08em] text-[#657474]">
                Title
                <input {...createForm.register("title")} maxLength={180} data-testid="input-new-platform-announcement-title" className={inputClass} />
                {createForm.formState.errors.title && <span role="alert" className="mt-1 block normal-case tracking-normal text-[#a74b3e]">{createForm.formState.errors.title.message}</span>}
              </label>
              <label className="block text-[10px] font-semibold uppercase tracking-[.08em] text-[#657474]">
                Internal link
                <input {...createForm.register("href")} maxLength={300} placeholder="/app/updates" data-testid="input-new-platform-announcement-href" className={inputClass} />
                {createForm.formState.errors.href && <span role="alert" className="mt-1 block normal-case tracking-normal text-[#a74b3e]">{createForm.formState.errors.href.message}</span>}
              </label>
            </div>
            <label className="block text-[10px] font-semibold uppercase tracking-[.08em] text-[#657474]">
              Update details
              <textarea {...createForm.register("message")} maxLength={2000} rows={3} data-testid="input-new-platform-announcement-message" className={`${inputClass} resize-y`} />
              {createForm.formState.errors.message && <span role="alert" className="mt-1 block normal-case tracking-normal text-[#a74b3e]">{createForm.formState.errors.message.message}</span>}
            </label>
            <div className="flex flex-wrap items-center gap-3">
              <button type="submit" disabled={create.isPending} data-testid="button-create-platform-announcement-draft" className="inline-flex min-h-9 items-center gap-1.5 rounded-[8px] bg-[#397c70] px-3 py-2 text-[10px] font-semibold text-white disabled:opacity-50">
                {create.isPending ? <RefreshCw size={12} className="animate-spin" /> : <SquarePen size={12} />}
                {create.isPending ? "Creating…" : "Save draft"}
              </button>
              {createError && <span role="alert" className="inline-flex items-center gap-1.5 text-[10px] text-[#a74b3e]"><AlertCircle size={12} />{createError}</span>}
            </div>
          </form>
        </Form>
      </section>

      {announcements.isLoading && <p role="status" data-testid="status-platform-announcements-loading" className="text-[12px] text-[#6a7776]">Loading product updates…</p>}
      {announcements.isError && (
        <section role="alert" data-testid="status-platform-announcements-error" className="rounded-[11px] border border-[#e8c8bf] bg-[#fcf2ed] p-4 text-[12px] text-[#8b5e56]">
          Product updates could not be loaded. <button type="button" onClick={() => void announcements.refetch()} className="font-semibold underline">Try again</button>
        </section>
      )}
      {announcements.data && announcements.data.length === 0 && (
        <section data-testid="state-platform-announcements-empty" className="rounded-[12px] border border-[#dedfd5] bg-[#faf9f3] px-5 py-8 text-center">
          <p className="font-display text-[15px] font-semibold text-[#354d4f]">No updates yet</p>
          <p className="mt-1 text-[11px] text-[#78847e]">Your first draft will appear here.</p>
        </section>
      )}
      {announcements.data && announcements.data.length > 0 && (
        <section aria-label="All product updates" className="space-y-3" data-testid="list-platform-announcements">
          {announcements.data.map((announcement) => (
            <article key={announcement.id} data-testid={`card-platform-announcement-${announcement.id}`} className="rounded-[13px] border border-[#dedfd5] bg-[#faf9f3] p-4 sm:p-5">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <h2 className="font-display text-[14px] font-semibold text-[#2b4245]">{announcement.title}</h2>
                <span data-testid={`status-platform-announcement-${announcement.id}`} className={`rounded-full px-2.5 py-1 font-mono text-[8px] uppercase tracking-[.1em] ${announcement.status === "published" ? "bg-[#e7f0ec] text-[#2f766b]" : announcement.status === "archived" ? "bg-[#e9e9e2] text-[#77817a]" : "bg-[#f6eccf] text-[#8b6a32]"}`}>
                  {statusLabel(announcement.status)}
                </span>
              </div>
              <AnnouncementEditor announcement={announcement} onSaved={refreshData} />
            </article>
          ))}
        </section>
      )}
    </main>
  );
}
