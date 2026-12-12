import { useMemo, type ReactNode } from 'react';
import { Link } from 'wouter';
import { ArrowDownRight, ArrowLeft, ArrowRight, Download, ExternalLink, FileText, Sparkles, Zap } from 'lucide-react';
import type { ChangeDetail } from '@workspace/api-client-react';
import { buildExcerptComparison, type DifferencePart } from '@/lib/evidence-diff';
import './ChangeDetailBrief.css';

export function scoreLabel(score: number) {
  return score >= 75 ? 'Review soon' : score >= 50 ? 'Worth a look' : 'Lower priority';
}

function hasAssessment(change: ChangeDetail) {
  return change.analysisStatus === 'complete' ||
    (change.analyzedAt !== null && change.summary !== null);
}

const bands = [
  { range: '0–49', label: 'Lower priority', width: '50%' },
  { range: '50–74', label: 'Worth a look', width: '25%' },
  { range: '75–100', label: 'Review soon', width: '25%' },
];

export function PriorityAssessment({ change }: { change: ChangeDetail }) {
  const assessmentAvailable = hasAssessment(change);
  const score = assessmentAvailable && change.score !== null && Number.isFinite(change.score) ? change.score : null;
  const boundedScore = score === null ? null : Math.max(0, Math.min(100, score));
  const breakdown = assessmentAvailable ? change.scoreBreakdown : null;
  const impactSignals = breakdown ? [
    ['Availability', breakdown.availability, '/100'],
    ['Cost pressure', breakdown.cost, '/100'],
    ['Lead time', breakdown.leadTime, '/100'],
  ] as const : [];
  const unsupportedHighPriority = score !== null && score >= 50 &&
    breakdown !== null && breakdown.availability === 0 &&
    breakdown.cost === 0 && breakdown.leadTime === 0;
  const signals = breakdown ? [
    ...(unsupportedHighPriority ? [] : impactSignals),
    ['Analysis confidence', breakdown.confidence, '%'],
  ] as const : [];
  return <aside className="db-score" aria-labelledby="db-score-heading" data-testid="panel-score-breakdown">
    <div className="db-score-main">
      <div className="db-score-heading">
        <div><div className="db-score-eyebrow">Automated priority score</div><h2 id="db-score-heading" className="db-score-title">{score === null ? 'Assessment not available yet' : 'Review order—not outage odds'}</h2></div>
        <div className="db-score-value-row"><span className="db-score-num" data-testid="text-detail-score">{score ?? '—'}</span><span className="db-score-unit">/ 100</span></div>
      </div>
      <p className="db-score-copy">{score === null
        ? assessmentAvailable ? 'The last completed assessment did not return a score. No priority value is inferred from the source evidence.'
          : 'Captured evidence is available below. A score will appear only after the analysis completes successfully.'
        : score === 0
          ? 'A score of 0 means no evidence-backed operational impact was confirmed for your workspace from the available evidence and exposure profile. It is not a guarantee of no risk or a statement that the change has no potential value.'
        : 'Higher means sooner in the review queue. It does not mean a higher probability of failure or confirm your systems or services are affected.'}</p>
      {boundedScore !== null && score !== null && <div className="db-score-track" role="meter" aria-label="Review priority score"
        aria-valuemin={0} aria-valuemax={100} aria-valuenow={boundedScore}
        aria-valuetext={`${score} out of 100, ${scoreLabel(score)}; orders review, not outage likelihood`}>
        <div className="db-score-rail" aria-hidden="true"><span className="db-score-band db-band-low" /><span className="db-score-band db-band-mid" /><span className="db-score-band db-band-high" /><span className="db-score-marker" style={{ left: `${boundedScore}%` }} /></div>
        <div className="db-score-legend" aria-hidden="true">{bands.map(band => <div className="db-score-band-label" key={band.range} style={{ flexBasis: band.width }} data-active={scoreLabel(score) === band.label}><span>{band.range}</span><strong>{band.label}</strong></div>)}</div>
      </div>}
    </div>
    <div className="db-score-signals">
      <div className="db-signals-heading"><strong>What the analysis returned</strong><span>Reported signals</span></div>
      {signals.length ? <div className="db-signal-grid">{signals.map(([label, value, unit]) => <div className="db-signal" key={label}><span>{label}</span><strong>{value}<small>{unit}</small></strong></div>)}</div>
        : <p className="db-score-copy">{assessmentAvailable ? 'No signal breakdown was included.' : 'No signals are shown while analysis is pending or failed.'}</p>}
      {unsupportedHighPriority && <div className="db-score-unavailable" role="note" data-testid="status-score-breakdown-unavailable">
        <strong>Supporting breakdown unavailable</strong>
        <p>This assessment is {score}/100, but availability, cost pressure, and lead time all returned 0. Those values do not explain the priority score.</p>
        {change.whyItMatters?.trim()
          ? <p className="db-score-rationale"><strong>Assessment rationale, not independently verified:</strong> {change.whyItMatters}</p>
          : <p className="db-score-rationale">No concrete rationale was returned. Treat this priority as unsubstantiated until reviewed.</p>}
      </div>}
      <p className="db-score-footnote">Analysis confidence describes how strongly the captured evidence supports the assessment; it is not the likelihood that your services are affected. These are analysis signals, not points to add up{score === null ? '' : ` to ${score}`}. Priority is assessed against the workspace exposure profile; the response does not include signal weights or a scoring formula. Any impact on your systems or services still needs confirmation.</p>
    </div>
  </aside>;
}

function ExcerptParts({ parts, removed }: { parts: DifferencePart[]; removed: boolean }) {
  return <p className="db-excerpt">{parts.length ? parts.map((part, index) => part.changed
    ? <mark key={index}>{removed ? <del>{part.text}</del> : <ins className="no-underline">{part.text}</ins>}</mark>
    : <span key={index}>{part.text}</span>) : <span>{removed ? '— No previous wording —' : '— Removed in this version —'}</span>}</p>;
}

function displayDate(value: string | null | undefined) {
  if (!value) return 'Not recorded';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : new Intl.DateTimeFormat('en', { dateStyle: 'medium' }).format(date);
}

function SecurityAdvisoryEvidence({ change }: { change: ChangeDetail }) {
  const advisory = change.securityAdvisory;
  if (!advisory) return <section className="rounded-[13px] border border-[#e7c987] bg-[#fbf0d7] p-4 sm:p-5" data-testid="panel-security-advisory-evidence">
    <p className="font-mono text-[10px] uppercase tracking-[.14em] text-[#80632d]">Applicability unknown</p>
    <p className="mt-2 text-[12px] leading-5 text-[#725f3c]">Structured source evidence is unavailable for this advisory. Do not treat it as confirmed to affect this workspace.</p>
  </section>;
  return <section className="rounded-[13px] border border-[#ded5c2] bg-[#f8f5ed] p-4 sm:p-5" data-testid="panel-security-advisory-evidence">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div>
        <p className="font-mono text-[10px] uppercase tracking-[.14em] text-[#88734b]">{advisory.publisher} security advisory</p>
        <h2 className="mt-1 font-display text-[17px] font-semibold text-[#344849]">Provider evidence, not a confirmed exposure</h2>
      </div>
      <span className={`rounded-full border px-2.5 py-1 font-mono text-[10px] uppercase tracking-[.08em] ${advisory.applicability === 'mapped' ? 'border-[#bfd6cd] bg-[#e7f0ec] text-[#2f766b]' : 'border-[#e7c987] bg-[#fbf0d7] text-[#8a5a12]'}`}>
        {advisory.applicability === 'mapped' ? 'Product mapping found' : 'Applicability unknown'}
      </span>
    </div>
    <p className="mt-2 text-[12px] leading-5 text-[#697772]">
      {advisory.applicabilityEvidence
        ? `${advisory.applicabilityEvidence}. This mapping does not confirm that your deployment is affected.`
        : 'The bulletin does not match a known provider, service, or model mapping. Its relevance to this workspace is unknown.'}
    </p>
    <dl className="mt-4 grid gap-3 sm:grid-cols-2">
      <div className="rounded-[9px] border border-[#e4dfd3] bg-[#fbfaf6] p-3">
        <dt className="font-mono text-[9px] uppercase tracking-[.1em] text-[#8b948d]">Published</dt>
        <dd className="mt-1 text-[11px] text-[#425653]" data-testid="text-advisory-published">{displayDate(advisory.publishedAt)}</dd>
      </div>
      <div className="rounded-[9px] border border-[#e4dfd3] bg-[#fbfaf6] p-3">
        <dt className="font-mono text-[9px] uppercase tracking-[.1em] text-[#8b948d]">Updated</dt>
        <dd className="mt-1 text-[11px] text-[#425653]" data-testid="text-advisory-updated">{displayDate(advisory.updatedAt)}</dd>
      </div>
      {advisory.severity && <div className="rounded-[9px] border border-[#e4dfd3] bg-[#fbfaf6] p-3">
        <dt className="font-mono text-[9px] uppercase tracking-[.1em] text-[#8b948d]">Provider severity</dt>
        <dd className="mt-1 text-[11px] capitalize text-[#425653]" data-testid="text-advisory-severity">{advisory.severity}</dd>
      </div>}
      <div className="rounded-[9px] border border-[#e4dfd3] bg-[#fbfaf6] p-3">
        <dt className="font-mono text-[9px] uppercase tracking-[.1em] text-[#8b948d]">Bulletin ID</dt>
        <dd className="mt-1 break-all font-mono text-[10px] text-[#425653]" data-testid="text-advisory-id">{advisory.identity}</dd>
      </div>
    </dl>
    {advisory.cves.length > 0 && <div className="mt-4" data-testid="list-advisory-cves">
      <h3 className="font-mono text-[9px] uppercase tracking-[.1em] text-[#8b948d]">CVE identifiers</h3>
      <div className="mt-2 flex flex-wrap gap-2">{advisory.cves.map((cve) => <span key={cve} className="rounded-md border border-[#e1d6c0] bg-[#fbfaf6] px-2 py-1 font-mono text-[10px] text-[#66583c]">{cve}</span>)}</div>
    </div>}
    {advisory.products.length > 0 && <div className="mt-4" data-testid="list-advisory-products">
      <h3 className="font-mono text-[9px] uppercase tracking-[.1em] text-[#8b948d]">Products and versions named by the source</h3>
      <ul className="mt-2 space-y-1.5 text-[11px] text-[#425653]">
        {advisory.products.map((product, index) => <li key={`${product.name}-${index}`}>
          <strong>{product.name}</strong>
          {product.versions.length > 0 && <span className="ml-1 text-[#71807a]">· {product.versions.join('; ')}</span>}
        </li>)}
      </ul>
    </div>}
    {advisory.revisions.length > 0 && <div className="mt-4 rounded-[9px] border border-[#e4dfd3] bg-[#fbfaf6] p-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-[11px] font-semibold text-[#526560]" data-testid="text-advisory-revision-count">Captured bulletin revisions ({advisory.revisions.length})</p>
        <a className="inline-flex items-center gap-1.5 rounded-[7px] border border-[#cbd9d1] bg-[#eff4ef] px-2.5 py-1.5 text-[10px] font-semibold text-[#43756c] hover:bg-[#e3eee7]" href={`/api/changes/${change.id}/advisory/revisions.csv`} data-testid="link-download-advisory-revisions">
          <Download size={12} aria-hidden="true" /> Download CSV
        </a>
      </div>
      {advisory.revisions.length > 1 && <details className="mt-3">
      <summary className="cursor-pointer text-[11px] font-semibold text-[#526560]" data-testid="button-show-advisory-revisions">View revisions</summary>
      <ol className="mt-3 space-y-3">
        {[...advisory.revisions].reverse().map((revision, index) => <li key={`${revision.fingerprint}-${index}`} className="border-t border-[#e8e4da] pt-2">
          <p className="font-mono text-[9px] text-[#8b948d]">Captured {displayDate(revision.observedAt)}{revision.updatedAt ? ` · provider update ${displayDate(revision.updatedAt)}` : ''}</p>
          <p className="mt-1 text-[11px] font-semibold text-[#425653]">{revision.title}</p>
          <p className="mt-1 whitespace-pre-wrap text-[10px] leading-4 text-[#71807a]">{revision.description}</p>
          {revision.sourceUrl && <a className="mt-1 inline-flex items-center gap-1 text-[10px] font-semibold text-[#2f766b] underline underline-offset-2" href={revision.sourceUrl} target="_blank" rel="noreferrer" data-testid="link-advisory-revision-source">
            Open revision source <ExternalLink size={10} aria-hidden="true" />
          </a>}
        </li>)}
      </ol>
      </details>}
    </div>}
    <p className="mt-4 border-t border-[#e6e0d3] pt-3 text-[10px] leading-4 text-[#7b8178]">Vendors Eye does not scan customer infrastructure, repositories, dependencies, or deployed models. No remediation deadline or customer action is inferred.</p>
  </section>;
}

export default function ChangeDetailBrief({ change, badges, analysisPanel, children }: {
  change: ChangeDetail;
  badges: ReactNode;
  analysisPanel: ReactNode;
  children: ReactNode;
}) {
  const before = change.beforeText ?? '';
  const after = change.afterText ?? '';
  const diff = useMemo(() => buildExcerptComparison(before, after), [before, after]);
  const assessmentAvailable = hasAssessment(change);
  const isSecurityAdvisory = change.sourceType === 'security_advisory';
  const shortened = before.length >= 4000 || after.length >= 4000;
  return <main className="db-page" data-testid="page-change-detail">
    <Link href="/app/changes" className="db-back" data-testid="link-back-to-changes"><ArrowLeft size={14} /> Back to change log</Link>
    <header className="db-header">
      <div className="db-overline">
        <span>{change.vendorName} / {assessmentAvailable ? change.category ?? change.sourceType : change.sourceType}</span>
        {change.modelId?.trim() && <span className="db-model-pill" data-testid="text-detail-model-id"><span>Vendor model ID</span><code>{change.modelId}</code></span>}
        {badges}
      </div>
      <h1 className="db-title" data-testid="text-detail-title">{change.title}</h1>
        <p className="db-summary">{isSecurityAdvisory ? (change.securityAdvisory?.description ?? 'A provider security advisory was captured.') : assessmentAvailable && change.summary ? change.summary : 'The source evidence is captured, but an operational analysis is not available yet.'}</p>
    </header>
    {isSecurityAdvisory ? <SecurityAdvisoryEvidence change={change} /> : <><PriorityAssessment change={change} />{analysisPanel}</>}
    {assessmentAvailable && change.whyItMatters && <div className="db-callout">
      <div className="db-callout-head"><Sparkles size={13} /> Why your team may care</div>
      <p data-testid="text-why-it-matters">{change.whyItMatters}</p>
    </div>}
    <div className="db-main">
      <section className="db-panel" data-testid="panel-evidence">
        <div className="db-evidence-head">
          <div><div className="db-section-eyebrow">Source evidence</div><h2 className="db-section-title">What changed</h2><p className="db-section-desc">Only changed wording is highlighted. Unchanged context is tucked away below.</p></div>
          <a className="db-source" href={change.evidenceUrl} target="_blank" rel="noreferrer" data-testid="link-open-evidence">Open source <ExternalLink size={12} /></a>
        </div>
        {shortened && <p className="db-section-desc" role="note">These captured excerpts may be shortened. Open the source for the complete current document.</p>}
        <div className="db-diff" aria-label="Before and after comparison" data-testid="panel-evidence-diff">
          <div className="db-diff-caption"><span>Captured source comparison</span><span>Before → After</span></div>
          {diff.rows.length ? diff.rows.map((row, index) => <div className="db-change" key={index}>
            <div className="db-change-col db-old"><div className="db-change-label"><ArrowDownRight size={12} /> Removed / replaced</div><ExcerptParts parts={row.old} removed /></div>
            <div className="db-change-col db-new"><div className="db-change-label"><ArrowRight size={12} /> Added / updated</div><ExcerptParts parts={row.fresh} removed={false} /></div>
          </div>) : <p className="db-excerpt p-4">{before || after ? 'No textual differences in the captured excerpts. Check the source for non-text changes.' : 'No source text was captured for this change.'}</p>}
          {diff.shared.length > 0 && <details className="db-context"><summary data-testid="button-show-evidence-context">Show unchanged context ({diff.shared.length} passages)</summary>{diff.shared.map((paragraph, index) => <p key={index}>{paragraph}</p>)}</details>}
        </div>
        {!isSecurityAdvisory && <div className="db-recommend" data-testid="panel-recommendation">
          <div className="db-recommend-label"><Zap size={13} /> Suggested next step</div>
          <p data-testid="text-recommendation">{assessmentAvailable && change.recommendation ? change.recommendation : 'No recommendation is shown until a validated analysis is available.'}</p>
          {assessmentAvailable && change.sourceType === 'policy' && change.evidenceBasis && <div className="db-policy-basis" data-testid="panel-policy-basis">
            <div className="db-policy-basis-title">Policy wording behind this recommendation</div>
            <div className="db-policy-basis-grid">
              <div className="db-policy-quote db-policy-before">
                <span>Before</span>
                <a href={change.evidenceUrl} target="_blank" rel="noreferrer" aria-label="Open source evidence for the previous policy wording">
                  “{change.evidenceBasis.before}” <ExternalLink size={12} aria-hidden="true" />
                </a>
              </div>
              <div className="db-policy-quote db-policy-after">
                <span>After</span>
                <a href={change.evidenceUrl} target="_blank" rel="noreferrer" aria-label="Open source evidence for the updated policy wording">
                  “{change.evidenceBasis.after}” <ExternalLink size={12} aria-hidden="true" />
                </a>
              </div>
            </div>
            <p className="db-policy-source-note">Both excerpts are copied from the captured source evidence.</p>
          </div>}
        </div>}
        {!isSecurityAdvisory && assessmentAvailable && (change.impactedAreas?.length ?? 0) > 0 && <>
          <div className="db-impact-label">Possible areas to check—not confirmed impact</div>
          <div className="db-tags">{change.impactedAreas?.map(area => <span className="db-tag" key={area} data-testid={`tag-impacted-area-${area}`}>{area}</span>)}</div>
        </>}
        <div className="db-secondary">
          <details><summary data-testid="button-show-source-snapshots"><FileText size={12} className="inline-block mr-1" /> View captured source snapshots</summary><div className="db-snapshot"><div><b>PREVIOUS VERSION</b><pre data-testid="text-before-change">{before || 'Not captured'}</pre></div><div><b>CURRENT VERSION</b><pre data-testid="text-after-change">{after || 'Not captured'}</pre></div></div></details>
          <details><summary data-testid="button-show-analysis-details">Assessment and source details</summary>
            <p>Analysis: {change.analysisStatus}. {change.analyzedAt ? `Last analyzed ${displayDate(change.analyzedAt)}.` : 'No completed analysis recorded.'} Automated decision support; not legal advice.</p>
            <p>Assessment confidence: {assessmentAvailable && change.confidence !== null ? `${change.confidence}%` : 'Not available'}. This describes evidence support for the analysis, not the likelihood that your services are affected.</p>
            <p>Detected {displayDate(change.detectedAt)} · Effective {displayDate(change.effectiveDate)}</p>
            {(change.reviewer || change.reviewNote) && <div data-testid="text-previous-review"><p>Earlier review{change.reviewer ? ` by ${change.reviewer}` : ''}</p><p>{change.reviewNote || 'No note recorded.'}</p></div>}
          </details>
        </div>
      </section>
      {children}
    </div>
  </main>;
}