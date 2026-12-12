import {useState} from 'react';
import type {ReactNode} from 'react';
import {ArrowLeft,ArrowRight,ArrowDownRight,ExternalLink,CircleHelp,Zap,Gauge,UsersRound,CheckCircle2,RefreshCw,TriangleAlert,AlertCircle,Activity,Check,Clock3,XCircle,Sparkles} from 'lucide-react';
import ChangeImpactPanel from './_CurrentImpact';
import {fixture} from './_fixture';
import './_group.css';
type ChangeSummary={analysisStatus:string;analysisProvider:string|null;analysisModel:string|null};
function Link({children,...props}:{children:ReactNode;href:string;'data-testid'?:string;className?:string}){return <a {...props} onClick={e=>e.preventDefault()}>{children}</a>;}
function formatDate(value?: string | null, withTime = false) {
  if (!value) return 'Not recorded';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat('en', {
    month: 'short',
    day: 'numeric',
    ...(withTime ? { hour: 'numeric', minute: '2-digit' } : { year: 'numeric' }),
  }).format(date);
}

function severityMeta(severity?: string) {
  const values: Record<string, { label: string; className: string; icon: typeof TriangleAlert }> = {
    critical: { label: 'Critical', className: 'bg-[#f7d9d2] text-[#9b352d] border-[#e9b7ad]', icon: AlertCircle },
    high: { label: 'High', className: 'bg-[#f5e3bd] text-[#8a5a12] border-[#e7c987]', icon: TriangleAlert },
    medium: { label: 'Medium', className: 'bg-[#dce9e4] text-[#2f766b] border-[#bfd6cd]', icon: Activity },
    low: { label: 'Low', className: 'bg-[#dce6e9] text-[#486872] border-[#c4d4d9]', icon: CheckCircle2 },
  };
  return values[severity ?? 'low'] ?? values.low;
}

function StatusBadge({ status }: { status: string }) {
  const resolved = status === 'resolved';
  return (
    <span
      data-testid={`status-change-${status}`}
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 font-mono text-[10px] uppercase tracking-[0.11em] ${
        resolved
          ? 'border-[#bfd6cd] bg-[#e7f0ec] text-[#2f766b]'
          : 'border-[#e7c987] bg-[#fbf0d7] text-[#8a5a12]'
      }`}
    >
      {resolved ? <Check size={12} /> : <Clock3 size={12} />}
      {resolved ? 'Resolved' : 'Needs review'}
    </span>
  );
}

function SeverityBadge({ severity }: { severity: string }) {
  const meta = severityMeta(severity);
  const Icon = meta.icon;
  return (
    <span
      data-testid={`badge-severity-${severity}`}
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 font-mono text-[10px] uppercase tracking-[0.1em] ${meta.className}`}
    >
      <Icon size={12} />
      {meta.label}
    </span>
  );
}

function AnalysisBadge({ status }: { status: ChangeSummary['analysisStatus'] }) {
  const failed = status === 'failed';
  const complete = status === 'complete';
  return (
    <span
      data-testid={`status-analysis-${status}`}
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 font-mono text-[10px] uppercase tracking-[.1em] ${
        failed
          ? 'border-[#e1b8ae] bg-[#f8e5df] text-[#9b463a]'
          : complete
            ? 'border-[#bfd6cd] bg-[#e7f0ec] text-[#2f766b]'
            : 'border-[#e7c987] bg-[#fbf0d7] text-[#8a5a12]'
      }`}
    >
      {failed ? <XCircle size={12} /> : complete ? <Sparkles size={12} /> : <RefreshCw size={12} className={status === 'analyzing' ? 'animate-spin' : ''} />}
      {failed ? 'Analysis failed' : complete ? 'AI analyzed' : status === 'analyzing' ? 'Analyzing' : 'Analysis pending'}
    </span>
  );
}

function ScoreBar({ label, value, color = '#4f9d8d' }: { label: string; value: number; color?: string }) {
  return <div><div className="mb-1.5 flex justify-between text-[11px]"><span className="text-[#74817d]">{label}</span><span className="font-mono text-[#40575a]">{value}/100</span></div><div className="h-2 overflow-hidden rounded-full bg-[#e5e3dc]"><div className="h-full rounded-full transition-all duration-500" style={{ width: `${Math.min(100, value)}%`, backgroundColor: color }} /></div></div>;
}

function EvidenceExcerpt({ text, tone }: { text: string; tone: 'before' | 'after' }) {
  const visiblyTruncated = text.length >= 4_000;
  return (
    <p
      data-testid={`text-${tone}-change`}
      className={`custom-scrollbar mt-3 max-h-[420px] overflow-y-auto whitespace-pre-wrap pr-1 text-[13px] leading-6 [overflow-wrap:anywhere] ${
        tone === 'before' ? 'text-[#6c5c58]' : 'text-[#4d6962]'
      }`}
    >
      {visiblyTruncated && !text.startsWith('…') ? '…' : ''}
      {text}
      {visiblyTruncated && !text.endsWith('…') ? '…' : ''}
    </p>
  );
}

function AnalysisProvenance({
  provider,
  model,
}: {
  provider: ChangeSummary['analysisProvider'];
  model: ChangeSummary['analysisModel'];
}) {
  const providerLabel =
    provider === 'openai' ? 'OpenAI' : provider === 'replicate' ? 'Replicate' : provider;
  const provenance = [providerLabel, model].filter(Boolean).join(' · ');
  if (!provenance) return null;
  return (
    <p data-testid="text-analysis-provenance" className="mt-2 font-mono text-[10px] uppercase tracking-[.1em] text-[#7d8884]">
      Analysis run: <span className="text-[#536c68]">{provenance}</span>
    </p>
  );
}

function analysisFailureMessage(
  analysisError: string | null | undefined,
  isAdmin = false,
) {
  if (!isAdmin) {
    return analysisError && /\b(?:timed out|timeout|timed-out)\b/i.test(analysisError)
      ? 'The AI analysis took too long to finish. Try again; if it continues, contact your workspace administrator.'
      : 'The AI analysis could not be completed. Try again; if it continues, contact your workspace administrator.';
  }
  if (analysisError && /\b(?:timed out|timeout|timed-out)\b/i.test(analysisError)) {
    const duration = analysisError.match(/\bafter\s+(\d+(?:\.\d+)?)\s+seconds\b/i)?.[1];
    return `The AI analysis timed out${duration ? ` after ${duration} seconds` : ''} before a result was returned. Retry the analysis; if it continues, switch providers or verify provider availability.`;
  }
  return analysisError ?? 'The analysis provider did not return a usable result.';
}

function analysisRetryFailureMessage(message: string, isAdmin: boolean) {
  if (isAdmin || /\balready in progress\b/i.test(message)) return message;
  return 'The analysis could not be completed. Try again; if it continues, contact your workspace administrator.';
}
function ExtractedDetail(){
const [reviewer,setReviewer]=useState('');const [reviewNote,setReviewNote]=useState('');const [status,setStatus]=useState('needs_review');const change={...fixture,status};const score=change.score,confidence=change.confidence;const changeId=42;const hasCompletedAnalysis=true,analysisUnavailable=false,isAdmin=false;const meta=severityMeta(change.severity);const analysisRetryError=null;const analysisNow=Date.now();const analysis={isPending:false};const review={isPending:false,isError:false,isSuccess:false};const retryAnalysis=()=>{};const saveReview=(value:string)=>setStatus(value);
  return (
    <div data-testid="page-change-detail">
      <Link href="/app/changes" data-testid="link-back-to-changes" className="mb-6 inline-flex items-center gap-2 text-[12px] font-semibold text-[#5e7775] hover:text-[#2f7b70]"><ArrowLeft size={15} /> Back to change log</Link>
      <div className="flex flex-col justify-between gap-5 lg:flex-row lg:items-end"><div><div className="flex flex-wrap items-center gap-2"><span className="font-mono text-[10px] uppercase tracking-[.15em] text-[#a07638]">{change.vendorName} / {hasCompletedAnalysis ? (change.category ?? change.sourceType) : change.sourceType}</span>{hasCompletedAnalysis && change.severity ? <SeverityBadge severity={change.severity} /> : <AnalysisBadge status={change.analysisStatus} />}<StatusBadge status={change.status} /></div><h1 data-testid="text-detail-title" className="mt-3 max-w-[820px] font-display text-[clamp(30px,4.5vw,52px)] font-semibold leading-[.98] tracking-[-.055em] text-[#1e3037]">{change.title}</h1><p className="mt-4 max-w-[760px] text-[14px] leading-6 text-[#6b7976]">{hasCompletedAnalysis && change.summary ? change.summary : 'The source evidence is captured, but an operational analysis is not available yet.'}</p></div><div className="shrink-0 rounded-[12px] border border-[#dedbd1] bg-[#f8f7f2] p-4 text-right"><p className="font-mono text-[10px] uppercase tracking-[.14em] text-[#8b948d]">Impact score</p><p data-testid="text-detail-score" className={`mt-1 font-display text-[40px] font-semibold leading-none ${hasCompletedAnalysis && score !== null && score >= 75 ? 'text-[#a5483c]' : hasCompletedAnalysis && score !== null && score >= 50 ? 'text-[#9a691d]' : 'text-[#347b70]'}`}>{hasCompletedAnalysis ? (score ?? '—') : '—'}</p><p className="mt-1 font-mono text-[10px] text-[#9a9f96]">confidence {hasCompletedAnalysis && confidence !== null ? `${confidence}%` : '—'}</p></div></div>
      <section data-testid="panel-analysis-status" className={`mt-5 flex flex-col gap-4 rounded-[13px] border p-4 sm:flex-row sm:items-center sm:justify-between ${change.analysisStatus === 'failed' ? 'border-[#e3bdb3] bg-[#fbebe6]' : 'border-[#d6d3c8] bg-[#eeece5]'}`}>
        <div>
          <div className="flex flex-wrap items-center gap-2"><AnalysisBadge status={change.analysisStatus} /><span className="font-mono text-[10px] uppercase tracking-[.11em] text-[#7d8884]">{change.analyzedAt ? `Last analyzed ${formatDate(change.analyzedAt, true)}` : 'Evidence-backed assessment'}</span></div>
          <p className={`mt-2 text-[12px] leading-5 ${change.analysisStatus === 'failed' ? 'text-[#8b5148]' : 'text-[#6f7c78]'}`}>{change.analysisStatus === 'failed' ? analysisFailureMessage(change.analysisError, isAdmin) : change.analysisStatus === 'complete' ? 'Generated from the captured before/after evidence. Operational decision support only; not legal advice.' : 'The evidence is preserved while the operational analysis runs. No placeholder score or recommendation is shown.'}</p>
          {isAdmin && <AnalysisProvenance provider={change.analysisProvider} model={change.analysisModel} />}
          {change.analysisRecoveryReason && <p data-testid="text-analysis-recovery-reason" className="mt-2 text-[11px] leading-5 text-[#8b6b35]">Prior attempt ended: {change.analysisRecoveryReason}</p>}
            {analysisRetryError && <p data-testid="status-analysis-retry-error" className="mt-2 text-[12px] text-[#a5483c]">{analysisRetryFailureMessage(analysisRetryError, isAdmin)}</p>}
        </div>
        {(change.analysisStatus === 'failed' || change.analysisStatus === 'pending' || (change.analysisStatus === 'analyzing' && change.analysisStartedAt && analysisNow - new Date(change.analysisStartedAt).getTime() >= 5 * 60_000)) && <button type="button" data-testid="button-retry-analysis" disabled={analysis.isPending} onClick={retryAnalysis} className="inline-flex shrink-0 items-center justify-center gap-2 rounded-[8px] bg-[#397c70] px-4 py-2.5 text-[12px] font-semibold text-[#eff7f1] transition hover:bg-[#28685f] disabled:cursor-wait disabled:opacity-60"><RefreshCw size={14} className={analysis.isPending ? 'animate-spin' : ''} />{analysis.isPending ? 'Analyzing evidence…' : change.analysisStatus === 'analyzing' ? 'Recover analysis' : change.analysisStatus === 'failed' ? 'Retry analysis' : 'Run analysis'}</button>}
      </section>
      <ChangeImpactPanel changeId={changeId} />
      <div className="mt-7 grid gap-5 xl:grid-cols-[minmax(0,1.25fr)_minmax(320px,.75fr)]">
        <div className="space-y-5">
          <section className="min-w-0 rounded-[15px] border border-[#dedbd1] bg-[#f8f7f2] p-5 sm:p-6" data-testid="panel-evidence"><div className="flex items-center justify-between"><div><p className="font-mono text-[10px] uppercase tracking-[.15em] text-[#8b948d]">Evidence trail</p><h2 className="mt-1 font-display text-[20px] font-semibold text-[#2a3e44]">What changed</h2></div><a href={change.evidenceUrl} target="_blank" rel="noreferrer" data-testid="link-open-evidence" className="inline-flex items-center gap-1.5 rounded-lg border border-[#ccd9d2] bg-[#edf4ef] px-3 py-2 text-[11px] font-semibold text-[#39776e] hover:border-[#9cbeb0]">Open source <ExternalLink size={13} /></a></div><div className="mt-5 grid min-w-0 gap-3 md:grid-cols-2"><div className="min-w-0 overflow-hidden rounded-[11px] border border-[#e1c8bf] bg-[#fbf0ec] p-4"><div className="flex items-center gap-2 font-mono text-[10px] uppercase tracking-[.12em] text-[#a45547]"><ArrowDownRight size={13} /> Before</div><EvidenceExcerpt text={change.beforeText} tone="before" /></div><div className="min-w-0 overflow-hidden rounded-[11px] border border-[#bad8ca] bg-[#eaf3ee] p-4"><div className="flex items-center gap-2 font-mono text-[10px] uppercase tracking-[.12em] text-[#39776e]"><ArrowRight size={13} /> After</div><EvidenceExcerpt text={change.afterText} tone="after" /></div></div><div className="mt-5 border-t border-[#e5e2d9] pt-5"><div className="flex items-center gap-2 font-mono text-[10px] uppercase tracking-[.13em] text-[#8b948d]"><CircleHelp size={14} /> Why it matters</div><p data-testid="text-why-it-matters" className="mt-2 text-[14px] leading-6 text-[#526462]">{hasCompletedAnalysis && change.whyItMatters ? change.whyItMatters : 'Available after the evidence analysis completes.'}</p></div></section>
          <section className="rounded-[15px] border border-[#dedbd1] bg-[#f8f7f2] p-5 sm:p-6" data-testid="panel-recommendation"><div className="flex items-start gap-3"><div className="grid size-9 place-items-center rounded-[10px] bg-[#f3e6c6] text-[#9a691d]"><Zap size={17} /></div><div><p className="font-mono text-[10px] uppercase tracking-[.15em] text-[#a07638]">Suggested next action</p><h2 className="mt-1 font-display text-[20px] font-semibold text-[#2a3e44]">Recommendation</h2></div></div><p data-testid="text-recommendation" className="mt-4 rounded-[10px] border border-[#ebdfc5] bg-[#fbf5e8] p-4 text-[14px] leading-6 text-[#635945]">{hasCompletedAnalysis && change.recommendation ? change.recommendation : 'No recommendation is shown until the analysis provider returns a validated result.'}</p>{hasCompletedAnalysis && (change.impactedAreas?.length ?? 0) > 0 && <div className="mt-5"><p className="font-mono text-[10px] uppercase tracking-[.13em] text-[#8b948d]">Likely impacted areas</p><div className="mt-3 flex flex-wrap gap-2">{change.impactedAreas?.map((area) => <span key={area} data-testid={`tag-impacted-area-${area}`} className="rounded-full border border-[#d4dfd8] bg-[#edf3ee] px-3 py-1.5 text-[11px] text-[#527068]">{area}</span>)}</div></div>}</section>
        </div>
        <div className="space-y-5">
          <section className="rounded-[15px] border border-[#dedbd1] bg-[#f8f7f2] p-5 sm:p-6" data-testid="panel-score-breakdown"><div className="flex items-center justify-between"><div><p className="font-mono text-[10px] uppercase tracking-[.15em] text-[#8b948d]">Decision support</p><h2 className="mt-1 font-display text-[20px] font-semibold text-[#2a3e44]">Score breakdown</h2></div><Gauge size={18} style={{ color: meta.className.includes('f7d9') ? '#a5483c' : '#478c7f' }} /></div>{hasCompletedAnalysis && change.scoreBreakdown ? <><div className="mt-6 space-y-5"><ScoreBar label="Availability" value={change.scoreBreakdown.availability} color="#4f9d8d" /><ScoreBar label="Cost pressure" value={change.scoreBreakdown.cost} color="#c79232" /><ScoreBar label="Lead time" value={change.scoreBreakdown.leadTime} color="#628793" /><ScoreBar label="Confidence" value={change.scoreBreakdown.confidence} color="#a9685b" /></div><div className="mt-5 border-t border-[#e5e2d9] pt-4 text-[11px] leading-5 text-[#84918b]">Weighted against the current team exposure profile.</div></> : <p className="mt-5 rounded-[10px] border border-dashed border-[#d7d3c9] bg-[#efede7] p-4 text-[12px] leading-5 text-[#7b8681]">{analysisUnavailable ? 'No score is available until the evidence analysis completes.' : 'The analysis did not include a score breakdown.'}</p>}</section>
          <section className="rounded-[15px] border border-[#dedbd1] bg-[#f8f7f2] p-5 sm:p-6" data-testid="panel-review-workflow"><div className="flex items-center justify-between"><div><p className="font-mono text-[10px] uppercase tracking-[.15em] text-[#8b948d]">Review workflow</p><h2 className="mt-1 font-display text-[20px] font-semibold text-[#2a3e44]">Close the loop</h2></div><UsersRound size={18} className="text-[#64827d]" /></div><label className="mt-5 block text-[11px] font-semibold text-[#5d706d]">Reviewer<input value={reviewer} onChange={(event) => setReviewer(event.target.value)} data-testid="input-reviewer" placeholder="Name or team alias" className="mt-1.5 w-full rounded-[8px] border border-[#d8d5cb] bg-[#fbfaf6] px-3 py-2.5 text-[12px] text-[#3d5558] placeholder:text-[#a1aaa3]" /></label><label className="mt-4 block text-[11px] font-semibold text-[#5d706d]">Review note<textarea value={reviewNote} onChange={(event) => setReviewNote(event.target.value)} data-testid="input-review-note" rows={4} placeholder="What did the team decide, and why?" className="mt-1.5 w-full resize-none rounded-[8px] border border-[#d8d5cb] bg-[#fbfaf6] px-3 py-2.5 text-[12px] leading-5 text-[#3d5558] placeholder:text-[#a1aaa3]" /></label><div className="mt-4 grid grid-cols-2 gap-2"><button type="button" data-testid="button-mark-needs-review" disabled={review.isPending} onClick={() => saveReview('needs_review')} className={`rounded-[8px] border px-3 py-2.5 text-[11px] font-semibold transition ${change.status === 'needs_review' ? 'border-[#e2c27d] bg-[#fbf0d7] text-[#8a5a12]' : 'border-[#d7d4ca] bg-[#efede7] text-[#687773] hover:border-[#e2c27d]'}`}>Keep in queue</button><button type="button" data-testid="button-mark-resolved" disabled={review.isPending} onClick={() => saveReview('resolved')} className="rounded-[8px] bg-[#397c70] px-3 py-2.5 text-[11px] font-semibold text-[#eff7f1] transition hover:bg-[#28685f] disabled:opacity-60">{review.isPending ? 'Saving…' : 'Mark resolved'}</button></div>{review.isError && <p data-testid="status-review-error" className="mt-3 text-[11px] text-[#a5483c]">Review could not be saved. Try again.</p>}{review.isSuccess && <p data-testid="status-review-success" className="mt-3 inline-flex items-center gap-1.5 text-[11px] text-[#347b70]"><CheckCircle2 size={13} /> Review saved.</p>}<div className="mt-5 border-t border-[#e5e2d9] pt-4 text-[10px] text-[#8a9690]">Detected {formatDate(change.detectedAt)} · Effective {formatDate(change.effectiveDate)}</div></section>
        </div>
      </div>
    </div>
  );
}
export function Current(){return <div className="min-h-screen bg-[#f0eee7] p-5 sm:p-8"><p className="mb-5 text-[11px] text-[#6b7976]">Current page · extracted source · illustrative data only</p><ExtractedDetail/></div>;}
