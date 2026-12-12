import { type ReactNode } from 'react';
import { RefreshCw } from 'lucide-react';

export interface ConfirmModalProps {
  open: boolean;
  title: string;
  description: ReactNode;
  confirmText?: string;
  intent?: 'primary' | 'danger';
  pending?: boolean;
  confirmDisabled?: boolean;
  error?: string | null;
  onConfirm: () => void;
  onCancel: () => void;
}

export function ConfirmModal({ open, title, description, confirmText = 'Confirm', intent = 'primary', pending, confirmDisabled, error, onConfirm, onCancel }: ConfirmModalProps) {
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#162b34]/30 backdrop-blur-[2px] p-4">
      <div className="w-full max-w-[420px] rounded-[16px] border border-[#dedbd1] bg-[#f8f7f2] p-6 shadow-[0_22px_50px_rgba(47,54,47,.12)] rise-in">
        <h3 className="font-display text-[20px] font-semibold tracking-[-.025em] text-[#1e3037]">{title}</h3>
        <div className="mt-2 text-[13px] leading-5 text-[#6a7776]">{description}</div>
        {error && (
          <div className="mt-4 rounded-[8px] bg-[#fcf2ed] border border-[#e8c8bf] p-3 text-[12px] text-[#a74b3e]" data-testid="modal-error">
            {error}
          </div>
        )}
        <div className="mt-7 flex justify-end gap-3">
          <button type="button" onClick={onCancel} disabled={pending} className="rounded-lg px-4 py-2 text-[12px] font-semibold text-[#5d706d] transition hover:bg-[#e6e3db]">Cancel</button>
          <button type="button" onClick={onConfirm} disabled={pending || confirmDisabled} className={`inline-flex items-center gap-2 rounded-lg px-4 py-2 text-[12px] font-semibold transition disabled:opacity-60 ${intent === 'danger' ? 'bg-[#a74b3e] text-[#fff6f0] hover:bg-[#8e3f35]' : 'bg-[#397c70] text-[#eff7f1] hover:bg-[#28685f]'}`}>
            {pending && <RefreshCw size={14} className="animate-spin" />}
            {confirmText}
          </button>
        </div>
      </div>
    </div>
  );
}

export function AdminTable({ headers, children }: { headers: string[], children: ReactNode }) {
  return (
    <div className="w-full overflow-x-auto rounded-[11px] border border-[#dfdcd2] bg-[#fbfaf6]">
      <table className="w-full text-left text-[12px]">
        <thead>
          <tr className="border-b border-[#dfdcd2] bg-[#eeece6]">
            {headers.map((h, i) => (
              <th key={i} className="whitespace-nowrap px-4 py-3 font-mono text-[10px] font-semibold uppercase tracking-[.1em] text-[#657474]">{h}</th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-[#efede5]">
          {children}
        </tbody>
      </table>
    </div>
  );
}
