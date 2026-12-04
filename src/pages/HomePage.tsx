/**
 * Home — the project launcher. Hero wordmark, storage-persistence banner,
 * project grid, and entry points for new/opened/demo projects. Selecting or
 * dropping a file opens a saved project or starts one from a dataset.
 */
import { useEffect, useLayoutEffect, useRef, useState, type DragEvent } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Anvil, FlaskConical, FolderOpen, Plus } from 'lucide-react';
import { toast } from 'sonner';
import {
  isProjectFileName,
  PROJECT_FILE_EXTENSION,
  type ProjectFileV1,
} from '@/engine/projectFile';
import { DEFAULT_MODEL_ID } from '@/engine/registry';
import { bulkAddExamples } from '@/lib/db';
import { buildDemoExamples } from '@/lib/demoData';
import { useProjectCounts, useProjects } from '@/lib/hooks';
import {
  createProject,
  importProjectFile,
  summarizeSnapshot,
  type ProjectFileChoice,
  type ProjectFileSummary,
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

type NativeFileState =
  | { kind: 'opening'; file: File }
  | {
      kind: 'conflict';
      file: ProjectFileV1;
      local: ProjectFileSummary;
      incoming: ProjectFileSummary;
      busy: boolean;
    };

type HomeFileState = NativeFileState | { kind: 'dataset'; file: File } | null;

export function HomePage() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const projects = useProjects();
  const counts = useProjectCounts();
  const [newOpen, setNewOpen] = useState(false);
  const [creatingDemo, setCreatingDemo] = useState(false);
  const [fileState, setFileState] = useState<HomeFileState>(null);
  const activeFile = useRef<HomeFileState>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const dragDepth = useRef(0);
  const [dragOver, setDragOver] = useState(false);

  // Claim each file action synchronously, before the buttons and drop target re-render.
  function showFileState(next: HomeFileState) {
    activeFile.current = next;
    setFileState(next);
  }

  useLayoutEffect(() => {
    return () => {
      // A late read must not start a restore; a committed restore must not redirect a new page.
      activeFile.current = null;
    };
  }, []);

  // Deep link: /#/?new=1 opens the create dialog (used by the shell + docs).
  useEffect(() => {
    if (searchParams.get('new') === '1') {
      setNewOpen(true);
      const next = new URLSearchParams(searchParams);
      next.delete('new');
      setSearchParams(next, { replace: true });
    }
  }, [searchParams, setSearchParams]);

  const totalExamples = counts ? Object.values(counts).reduce((sum, n) => sum + n, 0) : undefined;

  const loadDemo = async () => {
    if (creatingDemo || activeFile.current) return;
    setCreatingDemo(true);
    try {
      const project = await createProject({
        name: 'Demo: DataForge tour',
        description:
          'A guided sample covering SFT, DPO, KTO and RL examples. Reasoning traces and tool calls included.',
        datasetType: 'sft',
        targetModelId: DEFAULT_MODEL_ID,
      });
      await bulkAddExamples(buildDemoExamples(project.id));
      toast.success('Demo project ready');
      navigate(projectPath(project.id, 'data'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to create the demo project');
      setCreatingDemo(false);
    }
  };

  const dropEnabled = !newOpen && fileState === null && !creatingDemo;
  const isFileDrag = (e: DragEvent) => e.dataTransfer.types.includes('Files');
  // Events from a project card's modal or menu bubble through Home from a Radix portal.
  const canDropHere = (e: DragEvent) => dropEnabled && e.currentTarget.contains(e.target as Node);
  const isOpening = fileState?.kind === 'opening';
  const conflict = fileState?.kind === 'conflict' ? fileState : null;

  async function restoreProject(
    state: NativeFileState,
    choice: ProjectFileChoice = { kind: 'open' },
  ) {
    const operation = state.kind === 'conflict' ? { ...state, busy: true } : state;
    showFileState(operation);
    try {
      const file = state.kind === 'opening' ? await readProjectFile(state.file) : state.file;
      if (activeFile.current !== operation) return;
      const result = await importProjectFile(file, choice);
      if (activeFile.current !== operation) return;
      if (result.kind === 'opened') {
        navigate(projectPath(result.projectId, 'data'));
        toast.success('Project file opened');
        return;
      }
      showFileState({
        kind: 'conflict',
        file,
        local: result.local,
        incoming: state.kind === 'conflict' ? state.incoming : summarizeSnapshot(file),
        busy: false,
      });
      if (state.kind === 'conflict') {
        toast.info('The local project changed. Review the updated details and choose again.');
      }
    } catch (err) {
      if (activeFile.current !== operation) return;
      showFileState(state.kind === 'conflict' ? state : null);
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
    if (!dropEnabled || activeFile.current || !list?.length) return;
    const file = list[0];
    if (list.length > 1) toast.info(`One file at a time. Opening "${file.name}".`);
    if (isProjectFileName(file.name)) {
      void restoreProject({ kind: 'opening', file });
    } else {
      showFileState({ kind: 'dataset', file });
    }
  };

  function resolveConflict(kind: 'cancel' | 'copy' | 'replace') {
    if (!conflict || conflict.busy || activeFile.current !== conflict) return;
    if (kind === 'cancel') {
      showFileState(null);
      return;
    }
    void restoreProject(conflict, kind === 'replace' ? { kind, local: conflict.local } : { kind });
  }

  const actionButtons = (
    <>
      <Button variant="solid" onClick={() => setNewOpen(true)} disabled={!dropEnabled}>
        <Plus /> New project
      </Button>
      <Button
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
                  <ProjectCard project={p} exampleCount={counts?.[p.id]} />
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

      <NewProjectDialog open={newOpen} onOpenChange={setNewOpen} />
      <OpenFileDialog
        file={fileState?.kind === 'dataset' ? fileState.file : null}
        onClose={() => showFileState(null)}
      />
      {conflict && (
        <ProjectFileConflictDialog
          local={conflict.local}
          incoming={conflict.incoming}
          busy={conflict.busy}
          onCancel={() => resolveConflict('cancel')}
          onChoose={resolveConflict}
        />
      )}
    </div>
  );
}
