import { useEffect, useId, useRef } from 'react';
import type { ProjectFileSummary } from '@/lib/mutations';
import { fmtNum } from '@/lib/utils';
import { Button } from '@/components/ui/Button';
import { Spinner } from '@/components/ui/Controls';
import { Dialog, DialogContent } from '@/components/ui/Dialog';

function VersionSummary({ label, summary }: { label: string; summary: ProjectFileSummary }) {
  const modified = new Date(summary.modifiedAt).toLocaleString('en-US', {
    dateStyle: 'medium',
    timeStyle: 'long',
  });

  return (
    <section className="border-hairline bg-surface-2 min-w-0 space-y-1 rounded-(--radius-control) border p-3">
      <h3 className="tech-label">{label}</h3>
      <p className="text-ink text-sm font-semibold break-words">{summary.name}</p>
      <p className="text-ink-dim text-xs">Modified {modified}</p>
      <p className="text-ink-dim text-xs tabular-nums">
        {fmtNum(summary.exampleCount)} {summary.exampleCount === 1 ? 'example' : 'examples'}
      </p>
    </section>
  );
}

export function ProjectFileConflictDialog({
  local,
  incoming,
  busy,
  onCancel,
  onChoose,
  onReturnFocus,
}: {
  local: ProjectFileSummary;
  incoming: ProjectFileSummary;
  busy: boolean;
  onCancel: () => void;
  onChoose: (kind: 'copy' | 'replace') => void;
  onReturnFocus: () => void;
}) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const lossWarningId = useId();

  // A stale replacement can return a new comparison while this dialog stays mounted.
  useEffect(() => {
    if (!busy) cancelRef.current?.focus();
  }, [local, busy]);

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onCancel()}>
      <DialogContent
        title="Project already exists on this device"
        description="Keep both to open the file as an independent copy, or replace the local project."
        className="max-w-xl"
        aria-busy={busy}
        closeDisabled={busy}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          cancelRef.current?.focus();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          onReturnFocus();
        }}
      >
        <div className="grid gap-2 sm:grid-cols-2">
          <VersionSummary label="Local project" summary={local} />
          <VersionSummary label="File version" summary={incoming} />
        </div>
        <p id={lossWarningId} className="text-danger mt-3 text-[13px]">
          Replacing removes local examples and edits that are not in the file.
        </p>
        {busy && (
          <p role="status" className="text-ink-dim mt-3 flex items-center gap-2 text-[13px]">
            <Spinner /> Importing project file…
          </p>
        )}
        <footer className="mt-4 flex flex-wrap justify-end gap-2">
          <Button ref={cancelRef} variant="ghost" disabled={busy} onClick={onCancel}>
            Cancel
          </Button>
          <Button variant="outline" disabled={busy} onClick={() => onChoose('copy')}>
            Keep both
          </Button>
          <Button
            variant="danger"
            disabled={busy}
            aria-describedby={lossWarningId}
            onClick={() => onChoose('replace')}
          >
            Replace local project
          </Button>
        </footer>
      </DialogContent>
    </Dialog>
  );
}
