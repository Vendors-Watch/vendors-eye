import { useState } from 'react';
import type { KeyboardEvent } from 'react';
import {
  ArrowDownRight,
  ArrowLeft,
  ArrowRight,
  Check,
  CircleHelp,
  Clock3,
  ExternalLink,
  FileText,
  ShieldAlert,
  Sparkles,
  Zap,
} from 'lucide-react';
import { fixture, members, services } from './_fixture';
import './_group.css';
import './DecisionBrief.css';

type Outcome = 'action' | 'monitor' | 'dismiss';
type DismissReason = 'not_affected' | 'no_action';
type SavedDecision = {
  outcome: Outcome;
  reason?: DismissReason;
  owner?: string;
  rationale?: string;
  serviceIds: number[];
  savedAt: string;
};

const paragraphs = (text: string) => text.split(/\n\s*\n/).map((part) => part.trim()).filter(Boolean);

function changedParagraphs(beforeText: string, afterText: string) {
  const before = paragraphs(beforeText);
  const after = paragraphs(afterText);
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start += 1;
  let beforeEnd = before.length - 1;
  let afterEnd = after.length - 1;
  while (beforeEnd >= start && afterEnd >= start && before[beforeEnd] === after[afterEnd]) {
    beforeEnd -= 1;
    afterEnd -= 1;
  }
  return {
    old: before.slice(start, beforeEnd + 1),
    fresh: after.slice(start, afterEnd + 1),
    shared: [...before.slice(0, start), ...before.slice(beforeEnd + 1)],
  };
}

function scoreLabel(score: number) {
  if (score >= 75) return 'Review soon';
  if (score >= 50) return 'Worth a look';
  return 'Lower priority';
}

type DifferencePart = { text: string; changed: boolean };

// Compare exact source tokens: unchanged wording stays plain even inside an edited paragraph.
function wordDifference(before: string, after: string) {
  const oldTokens = before.match(/\s+|\S+/g) ?? [];
  const newTokens = after.match(/\s+|\S+/g) ?? [];
  const lengths = Array.from({ length: oldTokens.length + 1 }, () => new Uint16Array(newTokens.length + 1));
  for (let i = oldTokens.length - 1; i >= 0; i -= 1) {
    for (let j = newTokens.length - 1; j >= 0; j -= 1) {
      lengths[i][j] = oldTokens[i] === newTokens[j]
        ? lengths[i + 1][j + 1] + 1
        : Math.max(lengths[i + 1][j], lengths[i][j + 1]);
    }
  }
  const oldParts: DifferencePart[] = [];
  const newParts: DifferencePart[] = [];
  const append = (parts: DifferencePart[], text: string, changed: boolean) => {
    const last = parts[parts.length - 1];
    if (last?.changed === changed) last.text += text;
    else parts.push({ text, changed });
  };
  let i = 0;
  let j = 0;
  while (i < oldTokens.length || j < newTokens.length) {
    if (i < oldTokens.length && j < newTokens.length && oldTokens[i] === newTokens[j]) {
      append(oldParts, oldTokens[i], false);
      append(newParts, newTokens[j], false);
      i += 1;
      j += 1;
    } else if (i < oldTokens.length && (j === newTokens.length || lengths[i + 1][j] >= lengths[i][j + 1])) {
      append(oldParts, oldTokens[i], true);
      i += 1;
    } else {
      append(newParts, newTokens[j], true);
      j += 1;
    }
  }
  return { old: oldParts, fresh: newParts };
}

export function DecisionBrief() {
  const change = fixture;
  const diff = changedParagraphs(change.beforeText, change.afterText);
  const changedRows = Array.from({ length: Math.max(diff.old.length, diff.fresh.length) }, (_, index) =>
    wordDifference(diff.old[index] ?? '', diff.fresh[index] ?? ''),
  );
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [reason, setReason] = useState<DismissReason | ''>('');
  const [selectedServices, setSelectedServices] = useState<number[]>([]);
  const [owner, setOwner] = useState('');
  const [rationale, setRationale] = useState('');
  const [saved, setSaved] = useState<SavedDecision | null>(null);
  const [history, setHistory] = useState<SavedDecision[]>([]);
  const [error, setError] = useState('');
  const [announcement, setAnnouncement] = useState('');
  const options: { value: Outcome; title: string; detail: string }[] = [
    { value: 'action', title: 'Take action', detail: 'Plan a migration or mitigation with an owner.' },
    { value: 'monitor', title: 'Monitor', detail: 'Keep this open and check back before the date.' },
    { value: 'dismiss', title: 'Dismiss', detail: 'Close this when no follow-up is needed.' },
  ];
  const visibleServiceChoices = outcome === 'action' || outcome === 'monitor';
  const canSave = outcome !== null
    && (outcome !== 'action' || (owner.trim().length > 0 && rationale.trim().length > 0))
    && (outcome !== 'dismiss' || reason !== '');

  function changeOutcome(next: Outcome) {
    setOutcome(next);
    setError('');
    setAnnouncement(`${options.find((option) => option.value === next)?.title} selected. Complete any relevant details, then save once.`);
  }

  function chooseWithArrow(event: KeyboardEvent<HTMLButtonElement>, currentIndex: number) {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowRight' && event.key !== 'ArrowUp' && event.key !== 'ArrowLeft') return;
    event.preventDefault();
    const direction = event.key === 'ArrowDown' || event.key === 'ArrowRight' ? 1 : -1;
    const next = (currentIndex + direction + options.length) % options.length;
    changeOutcome(options[next].value);
    document.getElementById(`decision-option-${options[next].value}`)?.focus();
  }

  function saveDecision() {
    if (!outcome) {
      setError('Choose what to do before saving.');
      return;
    }
    if (outcome === 'dismiss' && !reason) {
      setError('Choose whether this is not affected or no action is needed.');
      return;
    }
    if (outcome === 'action' && !owner.trim()) {
      setError('Choose an owner for this action.');
      return;
    }
    if (outcome === 'action' && !rationale.trim()) {
      setError('Add a short next step or rationale for this action.');
      return;
    }
    const savedValue: SavedDecision = {
      outcome,
      ...(outcome === 'dismiss' && reason ? { reason } : {}),
      ...(outcome === 'action' ? { owner: owner.trim(), rationale: rationale.trim() } : {}),
      ...(outcome === 'monitor' && rationale.trim() ? { rationale: rationale.trim() } : {}),
      serviceIds: visibleServiceChoices ? selectedServices : [],
      savedAt: new Date().toLocaleString(),
    };
    setSaved(savedValue);
    setHistory((previous) => [savedValue, ...previous]);
    setError('');
    const label = outcome === 'action' ? 'Action saved; this change stays open.'
      : outcome === 'monitor' ? 'Monitoring decision saved; this change stays open.'
        : `Dismissal saved as ${reason === 'not_affected' ? 'Not affected' : 'No action'}; this change is closed.`;
    setAnnouncement(`${label} This is local prototype state only.`);
  }

  const statusLabel = saved?.outcome === 'dismiss' ? 'Resolved' : 'Needs review';
  const statusIcon = saved?.outcome === 'dismiss' ? <Check size={12} /> : <Clock3 size={12} />;
  const boundedScore = Math.max(0, Math.min(100, change.score));
  const barItems = [
    ['Availability', change.scoreBreakdown.availability, '/100'],
    ['Cost pressure', change.scoreBreakdown.cost, '/100'],
    ['Lead time', change.scoreBreakdown.leadTime, '/100'],
    ['Analysis confidence', change.scoreBreakdown.confidence, '%'],
  ] as const;
  const scoreBands = [
    { range: '0–49', label: 'Lower priority', width: '50%' },
    { range: '50–74', label: 'Worth a look', width: '25%' },
    { range: '75–100', label: 'Review soon', width: '25%' },
  ];

  return (
    <div className="db-wrap">
      <main className="db-page" data-testid="page-change-detail-decision-brief">
        <div className="db-prototype">Prototype · example data · saves locally</div>
        <a className="db-back" href="/app/changes" onClick={(event) => event.preventDefault()}>
          <ArrowLeft size={14} /> Back to change log
        </a>

        <header className="db-header">
          <div>
            <div className="db-overline">
              <span>{change.vendorName} / {change.category}</span>
              <span className="db-pill"><ShieldAlert size={12} /> High priority</span>
              <span className={`db-pill db-status ${saved?.outcome === 'dismiss' ? 'db-closed' : ''}`}>{statusIcon}{statusLabel}</span>
            </div>
            <h1 className="db-title">{change.title}</h1>
            <p className="db-summary">{change.summary}</p>
          </div>
        </header>

        <aside className="db-score" aria-labelledby="db-score-heading">
          <div className="db-score-main">
            <div className="db-score-heading">
              <div>
                <div className="db-score-eyebrow">Automated priority score</div>
                <h2 id="db-score-heading" className="db-score-title">Review order—not outage odds</h2>
              </div>
              <div className="db-score-value-row">
                <span className="db-score-num">{change.score}</span>
                <span className="db-score-unit">/ 100</span>
              </div>
            </div>
            <p className="db-score-copy">Higher means sooner in the review queue. It does not mean a higher probability of failure or confirm your services are affected.</p>
            <div
              className="db-score-track"
              role="meter"
              aria-label="Review priority score"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={boundedScore}
              aria-valuetext={`${change.score} out of 100, ${scoreLabel(change.score)} band ${scoreBands.find((band) => scoreLabel(change.score) === band.label)?.range}; orders review, not outage likelihood`}
            >
              <div className="db-score-rail" aria-hidden="true">
                <span className="db-score-band db-band-low" />
                <span className="db-score-band db-band-mid" />
                <span className="db-score-band db-band-high" />
                <span className="db-score-marker" style={{ left: `${boundedScore}%` }} />
              </div>
              <div className="db-score-legend" aria-hidden="true">
                {scoreBands.map((band) => (
                  <div className="db-score-band-label" style={{ flexBasis: band.width }} key={band.range} data-active={scoreLabel(change.score) === band.label}>
                    <span>{band.range}</span>
                    <strong>{band.label}</strong>
                  </div>
                ))}
              </div>
            </div>
          </div>
          <div className="db-score-signals">
            <div className="db-signals-heading">
              <strong>What the analysis returned</strong>
              <span>Reported signals</span>
            </div>
            <div className="db-signal-grid">
              {barItems.map(([label, value, unit]) => (
                <div className="db-signal" key={label}>
                  <span>{label}</span>
                  <strong>{value}<small>{unit}</small></strong>
                </div>
              ))}
            </div>
            <p className="db-score-footnote">The system does not expose each signal’s weight or the scoring formula. These are not points to add up to 88—and they do not confirm service impact.</p>
          </div>
        </aside>

        <div className="db-callout">
          <div className="db-callout-head"><Sparkles size={13} /> The change in plain language</div>
          <p>The legacy completion model now retires <strong>30 November 2026</strong>, one month earlier than the previous date. Requests must use <code>completion-v2</code> after retirement; continuing to call <code>legacy-completion-v1</code> will return <code>model_not_found</code>. The source does not confirm that any of your services are affected.</p>
        </div>

        <div className="db-main">
          <section className="db-panel" data-testid="panel-evidence">
            <div className="db-evidence-head">
              <div>
                <div className="db-section-eyebrow">Source evidence</div>
                <h2 className="db-section-title">What changed</h2>
                <p className="db-section-desc">Changed wording is shown side by side. Unchanged passages are tucked away below.</p>
              </div>
              <a className="db-source" href={change.evidenceUrl} target="_blank" rel="noreferrer">
                Open source <ExternalLink size={12} />
              </a>
            </div>

            <div className="db-diff" aria-label="Before and after comparison">
              <div className="db-diff-caption"><span>Change excerpt</span><span>Before → After</span></div>
              {changedRows.map((row, index) => (
                <div className="db-change" key={`change-${index}`}>
                  <div className="db-change-col db-old">
                    <div className="db-change-label"><ArrowDownRight size={12} /> Removed / replaced</div>
                    <p className="db-excerpt">{row.old.length ? row.old.map((part, partIndex) => part.changed
                      ? <mark key={partIndex}><del>{part.text}</del></mark>
                      : <span key={partIndex}>{part.text}</span>) : <span>— No previous wording —</span>}</p>
                  </div>
                  <div className="db-change-col db-new">
                    <div className="db-change-label"><ArrowRight size={12} /> Added / updated</div>
                    <p className="db-excerpt">{row.fresh.length ? row.fresh.map((part, partIndex) => part.changed
                      ? <mark key={partIndex}><ins className="no-underline">{part.text}</ins></mark>
                      : <span key={partIndex}>{part.text}</span>) : <span>— Removed in this version —</span>}</p>
                  </div>
                </div>
              ))}
              <details className="db-context">
                <summary>Show unchanged context ({diff.shared.length} passages)</summary>
                {diff.shared.map((paragraph, index) => <p key={`context-${index}`}>{paragraph}</p>)}
              </details>
            </div>

            <div className="db-why">
              <div className="db-why-title"><CircleHelp size={13} /> Why your team may care</div>
              <p>{change.whyItMatters}</p>
            </div>
            <div className="db-recommend">
              <div className="db-recommend-label"><Zap size={13} /> Suggested next step</div>
              <p>{change.recommendation}</p>
            </div>
            <div className="db-impact-label">Possible areas to check</div>
            <div className="db-tags">{change.impactedAreas.map((area) => <span className="db-tag" key={area}>{area}</span>)}</div>

            <div className="db-secondary">
              <details>
                <summary><FileText size={12} className="inline-block" style={{ verticalAlign: 'middle', marginRight: 5 }} /> View full source snapshots</summary>
                <div className="db-snapshot">
                  <div><b>PREVIOUS VERSION</b><pre>{change.beforeText}</pre></div>
                  <div><b>CURRENT VERSION</b><pre>{change.afterText}</pre></div>
                </div>
              </details>
              <details>
                <summary>Assessment and source details</summary>
                <p>Analyzed {new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(change.analyzedAt))}. Priority score and recommendation are automated decision support based on the captured source evidence.</p>
                <p>Detected {new Intl.DateTimeFormat('en', { dateStyle: 'medium' }).format(new Date(change.detectedAt))} · Effective {new Intl.DateTimeFormat('en', { dateStyle: 'medium' }).format(new Date(`${change.effectiveDate}T12:00:00`))}</p>
              </details>
            </div>
          </section>

          <aside className="db-panel db-decision" data-testid="panel-decision">
            <div className="db-section-eyebrow">Your decision</div>
            <h2 className="db-section-title">What should happen next?</h2>
            <p className="db-section-desc">Choose one outcome. Nothing is selected until you decide.</p>

            <div className="db-options" role="radiogroup" aria-label="Choose a decision">
              {options.map((option, index) => (
                <button
                  id={`decision-option-${option.value}`}
                  key={option.value}
                  type="button"
                  className="db-option"
                  role="radio"
                  aria-checked={outcome === option.value}
                  tabIndex={outcome === option.value || (!outcome && index === 0) ? 0 : -1}
                  onClick={() => changeOutcome(option.value)}
                  onKeyDown={(event) => chooseWithArrow(event, index)}
                >
                  <span className="db-radio" aria-hidden="true" />
                  <span><strong>{option.title}</strong><small>{option.detail}</small></span>
                </button>
              ))}
            </div>

            {outcome === 'dismiss' && (
              <div className="db-form-fields">
                <label className="db-field" htmlFor="dismiss-reason">Close as
                  <select id="dismiss-reason" value={reason} onChange={(event) => setReason(event.target.value as DismissReason | '')}>
                    <option value="">Choose a reason</option>
                    <option value="not_affected">Not affected</option>
                    <option value="no_action">No action needed</option>
                  </select>
                  <small>This closes the change. The reason is stored with this local example.</small>
                </label>
              </div>
            )}

            {visibleServiceChoices && (
              <div className="db-form-fields">
                {outcome === 'action' && (
                  <label className="db-field" htmlFor="decision-owner">Action owner <small>· needed to take action</small>
                    <select id="decision-owner" required={outcome === 'action'} value={owner} onChange={(event) => setOwner(event.target.value)}>
                      <option value="">Choose a teammate</option>
                      {members.map((member) => <option key={member.userId} value={member.userId}>{member.displayName || member.userId}</option>)}
                    </select>
                  </label>
                )}
                <fieldset className="db-candidates">
                  <legend>Confirmed affected services <small>· optional</small></legend>
                  <p>Dependencies suggest possible exposure, not confirmed impact. Select only services your team has confirmed are affected.</p>
                  {services.map((service) => (
                    <label className="db-service" key={service.id}>
                      <input
                        type="checkbox"
                        checked={selectedServices.includes(service.id)}
                        onChange={() => {
                          setSelectedServices((current) => current.includes(service.id) ? current.filter((id) => id !== service.id) : [...current, service.id]);
                        }}
                      />
                      <span><strong>{service.name}</strong><small>{service.description}</small></span>
                    </label>
                  ))}
                </fieldset>
                <label className="db-field" htmlFor="decision-rationale">
                  {outcome === 'action' ? 'Next step or rationale' : 'Monitoring note'} <small>{outcome === 'action' ? '· required' : '· optional'}</small>
                  <textarea id="decision-rationale" value={rationale} onChange={(event) => setRationale(event.target.value)} maxLength={1000} placeholder={outcome === 'action' ? 'What will be done before 30 November?' : 'When should the team check back?'} />
                </label>
              </div>
            )}

            {error && <p role="alert" className="db-saved" style={{ color: '#a5483c' }}>{error}</p>}
            <div className="db-save-row">
              <span className="db-save-note">One save · local prototype state</span>
              <button type="button" className="db-save" onClick={saveDecision} disabled={!canSave} data-testid="button-save-decision">
                <Check size={13} /> Save decision
              </button>
            </div>
            {saved && (
              <div role="status" className="db-saved" data-testid="status-decision-saved">
                <strong>Last saved: {saved.outcome === 'action' ? 'Take action' : saved.outcome === 'monitor' ? 'Monitor' : 'Dismiss'}.</strong>
                {' '}{saved.outcome === 'dismiss' ? 'This change is now closed.' : 'This change remains open for follow-up.'}
                {saved.owner && <div>Owner: {members.find((member) => member.userId === saved.owner)?.displayName || saved.owner}</div>}
                {saved.serviceIds.length > 0 && <div>Confirmed affected: {services.filter((service) => saved.serviceIds.includes(service.id)).map((service) => service.name).join(', ')}</div>}
                <div>Saved locally at {saved.savedAt}.</div>
              </div>
            )}
            <details className="db-history">
              <summary>Decision history ({history.length})</summary>
              {history.length
                ? <ol>{history.map((entry, index) => <li className="db-history-entry" key={index}>
                  <p>{entry.savedAt} · {entry.outcome === 'action' ? 'Take action' : entry.outcome === 'monitor' ? 'Monitor' : entry.reason === 'not_affected' ? 'Dismiss · Not affected' : 'Dismiss · No action'}</p>
                  {entry.owner && <p>Owner: {members.find((member) => member.userId === entry.owner)?.displayName || entry.owner}</p>}
                  {entry.rationale && <p>{entry.rationale}</p>}
                </li>)}</ol>
                : <p>No saved decisions in this example yet. Your choice will appear here after saving.</p>}
            </details>
          </aside>
        </div>
        <div className="db-announcer" role="status" aria-live="polite" aria-atomic="true">{announcement}</div>
      </main>
    </div>
  );
}

export default DecisionBrief;