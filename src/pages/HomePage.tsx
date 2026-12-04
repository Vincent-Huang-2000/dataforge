/**
 * Home — the project launcher. Hero wordmark, storage-persistence banner,
 * project grid, and entry points for new/opened/demo projects. Selecting or
 * dropping a file opens a saved project or starts one from a dataset.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type DragEvent } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Anvil, FlaskConical, FolderOpen, Plus } from 'lucide-react';
import { toast } from 'sonner';
import { isProjectFileName, PROJECT_FILE_EXTENSION } from '@/engine/projectFileSchema';
import { DEFAULT_MODEL_ID } from '@/engine/registry';
import { bulkAddExamples } from '@/lib/db';
import { buildDemoExamples } from '@/lib/demoData';
import {
  importAfterRead,
  newProjectAction,
  type HomeAction,
  type NativeFileAction,
} from '@/lib/homeLauncher';
import { useProjectCounts, useProjects } from '@/lib/hooks';
import {
  createProject,
  importProjectFile,
  summarizeSnapshot,
  type ProjectFileChoice,
} from '@/lib/mutations';
import { projectPath } from '@/lib/projectRoute';
import { cn, fmtNum, isQuotaError } from '@/lib/utils';
import { readProjectFile } from '@/lib/workerClient';
import { SiteHeader } from '@/components/layout/SiteHeader';
import { ACCEPT_EXTENSIONS } from '@/components/import/fileTypes';
import { NewProjectDialog } from '@/components/home/NewProjectDialog';
import { OpenFileDialog } from '@/components/home/OpenFileDialog';
import { ProjectCard } from '@/components/home/ProjectCard';
import { ProjectFileConflictDialog } from '@/components/home/ProjectFileConflictDialog';
import { StorageBanner } from '@/components/home/StorageBanner';
import { Button } from '@/components/ui/Button';
import { Spinner } from '@/components/ui/Controls';
import { EmptyState } from '@/components/ui/EmptyState';

// Project cards own their rename/delete dialogs; the command palette closes before navigating.
function hasOpenDialog() {
  return document.querySelector('[role="dialog"][data-state="open"]') !== null;
}

export function HomePage() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const projects = useProjects();
  const counts = useProjectCounts();
  const [action, setAction] = useState<HomeAction>(null);
  const activeAction = useRef<HomeAction>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const openFileButtonRef = useRef<HTMLButtonElement>(null);
  const dragDepth = useRef(0);
  const [dragOver, setDragOver] = useState(false);

  // Claim the launcher synchronously, before the buttons and drop target re-render.
  const showAction = useCallback((next: HomeAction) => {
    activeAction.current = next;
    setAction(next);
  }, []);

  useLayoutEffect(() => {
    return () => {
      // A late read must not start a restore; a committed restore must not redirect a new page.
      activeAction.current = null;
    };
  }, []);

  const requestNewProject = useCallback(() => {
    const current = activeAction.current;
    const next = newProjectAction(current, hasOpenDialog());
    if (current !== next) showAction(next);
  }, [showAction]);

  // A palette command can change the query without unmounting Home.
  useEffect(() => {
    if (searchParams.get('new') === '1') {
      requestNewProject();
      const next = new URLSearchParams(searchParams);
      next.delete('new');
      setSearchParams(next, { replace: true });
    }
  }, [searchParams, setSearchParams, requestNewProject]);

  const totalExamples = counts ? Object.values(counts).reduce((sum, n) => sum + n, 0) : undefined;

  const loadDemo = async () => {
    if (activeAction.current) return;
    const operation = { kind: 'demo' } as const;
    showAction(operation);
    try {
      const project = await createProject({
        name: 'Demo: DataForge tour',
        description:
          'A guided sample covering SFT, DPO, KTO and RL examples. Reasoning traces and tool calls included.',
        datasetType: 'sft',
        targetModelId: DEFAULT_MODEL_ID,
      });
      await bulkAddExamples(buildDemoExamples(project.id));
      if (activeAction.current !== operation) return;
      toast.success('Demo project ready');
      navigate(projectPath(project.id, 'data'));
    } catch (err) {
      if (activeAction.current !== operation) return;
      toast.error(err instanceof Error ? err.message : 'Failed to create the demo project');
      showAction(null);
    }
  };

  const dropEnabled = action === null;
  const creatingDemo = action?.kind === 'demo';
  const isFileDrag = (e: DragEvent) => e.dataTransfer.types.includes('Files');
  // Events from a project card's modal or menu bubble through Home from a Radix portal.
  const canDropHere = (e: DragEvent) => dropEnabled && e.currentTarget.contains(e.target as Node);
  const isOpening = action?.kind === 'reading' || action?.kind === 'importing';
  const conflict = action?.kind === 'conflict' ? action : null;

  async function restoreProject(
    state: NativeFileAction,
    choice: ProjectFileChoice = { kind: 'open' },
  ) {
    let operation: HomeAction = state.kind === 'conflict' ? { ...state, busy: true } : state;
    showAction(operation);
    try {
      const file = state.kind === 'reading' ? await readProjectFile(state.file) : state.file;
      if (state.kind === 'reading') {
        operation = importAfterRead(activeAction.current, state);
        if (!operation) return;
        showAction(operation);
      }
      const result = await importProjectFile(file, choice);
      if (activeAction.current !== operation) return;
      if (result.kind === 'opened') {
        navigate(projectPath(result.projectId, 'data'));
        toast.success('Project file opened');
        return;
      }
      showAction({
        kind: 'conflict',
        file: { project: file.project, examples: file.examples },
        local: result.local,
        incoming: state.kind === 'conflict' ? state.incoming : summarizeSnapshot(file),
        busy: false,
      });
      if (state.kind === 'conflict') {
        toast.info('The local project changed. Review the updated details and choose again.');
      }
    } catch (err) {
      if (activeAction.current !== operation) return;
      showAction(state.kind === 'conflict' ? state : null);
      toast.error(
        isQuotaError(err)
          ? 'Not enough browser storage. Free space in Settings, then retry.'
          : err instanceof Error
            ? err.message
            : 'Failed to open the project file',
      );
    }
  }

  const openFiles = (list: FileList | null) => {
    if (!dropEnabled || activeAction.current || hasOpenDialog() || !list?.length) return;
    const file = list[0];
    if (list.length > 1) toast.info(`One file at a time. Opening "${file.name}".`);
    if (isProjectFileName(file.name)) {
      void restoreProject({ kind: 'reading', file });
    } else {
      showAction({ kind: 'dataset', file });
    }
  };

  function resolveConflict(kind: 'cancel' | 'copy' | 'replace') {
    if (!conflict || conflict.busy || activeAction.current !== conflict) return;
    if (kind === 'cancel') {
      showAction(null);
      return;
    }
    void restoreProject(conflict, kind === 'replace' ? { kind, local: conflict.local } : { kind });
  }

  const actionButtons = (
    <>
      <Button variant="solid" onClick={requestNewProject} disabled={!dropEnabled}>
        <Plus /> New project
      </Button>
      <Button
        ref={openFileButtonRef}
        variant="outline"
        onClick={() => fileInputRef.current?.click()}
        disabled={!dropEnabled}
      >
        {isOpening ? <Spinner /> : <FolderOpen />}
        {isOpening ? 'Opening project file…' : 'Open file'}
      </Button>
      <Button variant="outline" onClick={loadDemo} disabled={!dropEnabled}>
        {creatingDemo ? <Spinner /> : <FlaskConical />} Load demo project
      </Button>
    </>
  );

  return (
    <div
      className="min-h-screen"
      onDragEnter={(e) => {
        if (!isFileDrag(e) || !canDropHere(e)) return;
        dragDepth.current += 1;
        setDragOver(true);
      }}
      onDragLeave={() => {
        if (dragDepth.current === 0) return;
        dragDepth.current -= 1;
        if (dragDepth.current === 0) setDragOver(false);
      }}
      onDragOver={(e) => {
        if (!isFileDrag(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = canDropHere(e) ? 'copy' : 'none';
      }}
      onDrop={(e) => {
        if (!isFileDrag(e)) return;
        e.preventDefault();
        dragDepth.current = 0;
        setDragOver(false);
        if (canDropHere(e)) openFiles(e.dataTransfer.files);
      }}
    >
      <SiteHeader />

      <main className="mx-auto w-full max-w-5xl space-y-5 px-4 pt-5 pb-16">
        <StorageBanner />

        <section className="texture-brushed animate-rise border-hairline rounded-(--radius-panel) border px-6 py-10 text-center">
          <h1 className="text-ink text-2xl font-semibold tracking-tight">DataForge Studio</h1>
          <p className="text-ink-dim mx-auto mt-2 max-w-md text-sm leading-relaxed">
            The fine-tuning dataset workbench. 100% local. Your data never leaves this browser.
          </p>
          <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
            <span className="border-hairline bg-surface/70 inline-flex items-center gap-2 rounded-(--radius-control) border px-2.5 py-1">
              <span className="tech-label">Projects</span>
              <span className="text-ink font-mono text-[13px] tabular-nums">
                {fmtNum(projects?.length)}
              </span>
            </span>
            <span className="border-hairline bg-surface/70 inline-flex items-center gap-2 rounded-(--radius-control) border px-2.5 py-1">
              <span className="tech-label">Examples</span>
              <span className="text-ink font-mono text-[13px] tabular-nums">
                {fmtNum(totalExamples)}
              </span>
            </span>
          </div>
        </section>

        {projects && projects.length === 0 ? (
          <EmptyState
            icon={Anvil}
            title="Forge your first dataset"
            description={`Open a saved project file (${PROJECT_FILE_EXTENSION}) to resume editing. To start a dataset, create a project, open a dataset file or load the demo.`}
            className="animate-rise"
            action={
              <div className="flex flex-wrap items-center justify-center gap-2">
                {actionButtons}
              </div>
            }
          />
        ) : projects ? (
          <section className="animate-rise space-y-3" aria-label="Projects">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="tech-label">Projects · {fmtNum(projects.length)}</h2>
              <div className="flex flex-wrap items-center gap-2">{actionButtons}</div>
            </div>
            <p className="text-ink-dim text-[13px]">
              Open a saved project file ({PROJECT_FILE_EXTENSION}) to resume editing, or a dataset
              file to start a new project.
            </p>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {projects.map((p, i) => (
                <div
                  key={p.id}
                  className="animate-rise"
                  style={{ animationDelay: `${Math.min(i, 9) * 35}ms` }}
                >
                  <ProjectCard
                    project={p}
                    exampleCount={counts?.[p.id]}
                    actionsDisabled={!dropEnabled}
                  />
                </div>
              ))}
            </div>
          </section>
        ) : null}
      </main>

      <input
        ref={fileInputRef}
        type="file"
        accept={[...ACCEPT_EXTENSIONS, PROJECT_FILE_EXTENSION].join(',')}
        disabled={!dropEnabled}
        className="sr-only"
        tabIndex={-1}
        aria-label="Project or dataset file to open"
        onChange={(e) => {
          openFiles(e.target.files);
          e.target.value = ''; // allow picking the same file again
        }}
      />

      <div
        aria-hidden="true"
        className={cn(
          'border-accent bg-ember-500/5 pointer-events-none fixed inset-3 z-40 flex items-center justify-center rounded-(--radius-panel) border-2 border-dashed transition-opacity duration-100',
          dragOver && dropEnabled ? 'opacity-100' : 'opacity-0',
        )}
      >
        <p className="bg-surface text-ink border-hairline rounded-(--radius-control) border px-4 py-2 text-sm font-medium shadow-lg">
          Drop a project file ({PROJECT_FILE_EXTENSION}) or a dataset file to open it
        </p>
      </div>

      <NewProjectDialog
        open={action?.kind === 'new'}
        onOpenChange={(open) => {
          if (open) requestNewProject();
          else if (activeAction.current?.kind === 'new') showAction(null);
        }}
      />
      <OpenFileDialog
        file={action?.kind === 'dataset' ? action.file : null}
        onClose={() => {
          if (activeAction.current?.kind === 'dataset') showAction(null);
        }}
      />
      {conflict && (
        <ProjectFileConflictDialog
          local={conflict.local}
          incoming={conflict.incoming}
          busy={conflict.busy}
          onCancel={() => resolveConflict('cancel')}
          onChoose={resolveConflict}
          onReturnFocus={() => {
            if (activeAction.current === null && !hasOpenDialog()) {
              openFileButtonRef.current?.focus();
            }
          }}
        />
      )}
    </div>
  );
}
