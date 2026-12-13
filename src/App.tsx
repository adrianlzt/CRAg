import React, { useState, useCallback, useRef, useEffect } from 'react';
import { PhotoUpload } from './components/PhotoUpload';
import { PhotoViewer } from './components/PhotoViewer';
import { HoldSelector } from './components/HoldSelector';
import { DrawingTools } from './components/DrawingTools';
import { ExportImport } from './components/ExportImport';
import { Header } from './components/Header';
import { RouteDescription } from './components/RouteDescription';
import { ProjectImporter } from './components/ProjectImporter';
import { ProjectLoader } from './components/ProjectLoader';
import { Button } from './components/ui/button';
import { Switch } from './components/ui/switch';
import { Upload, Redo, Undo, FilePlus, Menu, Save, FolderOpen, LogIn, LogOut, Link2 } from 'lucide-react';
import { get, set, del } from 'idb-keyval';
import { useAppState } from './hooks/useAppState';
import { exportAsImage } from './lib/image-export';
import { saveProject, getProject, ApiError } from './lib/api';
import { useToast } from './hooks/use-toast';
import { consumeTokenFromUrl, getUser, signIn, signOut, CragUser } from './lib/auth';
import { Photo, Annotation, HoldType } from './types';
import './index.css';

// The cloud project the local work belongs to, kept across reloads (so saving again updates it instead of creating
// a duplicate) and mirrored in the URL (?project=<id>), which is the permanent link to it.
const CLOUD_KEY = 'cloud-project';
interface CloudMeta {
  id: string;
  public: boolean;
  owner: string | null;
}

function setUrlProject(id: string | null) {
  const url = new URL(window.location.href);
  if (id) url.searchParams.set('project', id); else url.searchParams.delete('project');
  window.history.replaceState({}, document.title, url.pathname + url.search + url.hash);
}

consumeTokenFromUrl();

// Where a save to the cloud is: sending the photos (with how much is left) or waiting for the server and the reload.
type SaveProgress = { percent: number; label: string };

function timeLeft(seconds: number) {
  if (seconds < 60) return `about ${Math.max(1, Math.round(seconds / 5) * 5)} s left`;
  return `about ${Math.round(seconds / 60)} min left`;
}

function megabytes(bytes: number) {
  return `${(bytes / 1e6).toFixed(bytes < 1e7 ? 1 : 0)} MB`;
}

function App() {
  const {
    state,
    isLoading,
    updateState,
    addPhotos,
    removePhoto,
    reorderPhotos,
    handleProjectDescriptionChange,
    addAnnotation,
    updateAnnotation,
    removeAnnotation,
    undo,
    redo,
    handleProjectImport,
    handleNewProject,
  } = useAppState();

  const { toast } = useToast();
  const sidebarRef = useRef<HTMLDivElement>(null);
  const [isMenuOpen, setIsMenuOpen] = useState(false);
  const [isProjectLoaderOpen, setIsProjectLoaderOpen] = useState(false);
  const [projectId, setProjectId] = useState<string | null>(null);
  const [isPublic, setIsPublic] = useState(false);
  const [cloudOwner, setCloudOwner] = useState<string | null>(null);
  const [user, setUser] = useState<CragUser | null>(() => getUser());
  const [isSaving, setIsSaving] = useState(false);
  const [saveProgress, setSaveProgress] = useState<SaveProgress | null>(null);
  const startedRef = useRef(false);

  const rememberCloud = useCallback((meta: CloudMeta | null) => {
    setProjectId(meta ? meta.id : null);
    setIsPublic(meta ? meta.public : false);
    setCloudOwner(meta ? meta.owner : null);
    setUrlProject(meta ? meta.id : null);
    (meta ? set(CLOUD_KEY, meta) : del(CLOUD_KEY)).catch((e) => console.error('Could not remember the cloud project', e));
  }, []);

  const loadProjectDataIntoState = useCallback(async (projectData: any) => {
    const photosWithFiles = await Promise.all(projectData.photos.map(async (p: Omit<Photo, 'file'> & { url: string }) => {
      const response = await fetch(p.url);
      const blob = await response.blob();
      const file = new File([blob], p.name, { type: blob.type });
      return { ...p, file };
    }));

    handleProjectImport({
      projectName: projectData.projectName,
      photos: photosWithFiles,
      annotations: projectData.annotations,
    });
    updateState({ projectDescription: projectData.projectDescription || '' });
    rememberCloud({ id: projectData.id, public: !!projectData.public, owner: projectData.owner ?? null });
  }, [handleProjectImport, updateState, rememberCloud]);

  // Opens a cloud project. A private one needs its owner signed in: offers the round trip to 8a.nu.
  const openCloudProject = useCallback(async (id: string): Promise<boolean> => {
    try {
      const projectData = await getProject(id);
      await loadProjectDataIntoState(projectData);
      return true;
    } catch (error) {
      setUser(getUser());
      if (error instanceof ApiError && error.status === 401) {
        if (window.confirm(`${error.message}\n\nSign in with 8a.nu now?`)) signIn();
      } else {
        toast({ title: 'Error Loading Project', description: (error as Error).message, variant: 'destructive' });
      }
      return false;
    }
  }, [loadProjectDataIntoState]);

  // On startup: the project in the URL (?project=<id>) if it isn't the one already on this device; otherwise the
  // local work goes on, linked to the cloud project it was saved as.
  useEffect(() => {
    if (isLoading || startedRef.current) return;
    startedRef.current = true;
    (async () => {
      const meta: CloudMeta | undefined = await get(CLOUD_KEY).catch(() => undefined);
      const wanted = new URLSearchParams(window.location.search).get('project');
      if (wanted && (!meta || meta.id !== wanted)) {
        const replace = state.photos.length === 0 ||
          window.confirm('Open the linked project? It replaces the one on this device: save or export it first if you want to keep it.');
        if (replace && await openCloudProject(wanted)) return;
        if (!replace) setUrlProject(meta ? meta.id : null);
      }
      if (meta) {
        setProjectId(meta.id);
        setIsPublic(!!meta.public);
        setCloudOwner(meta.owner ?? null);
        if (!wanted) setUrlProject(meta.id);
      }
    })();
  }, [isLoading]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleSaveProject = async (publicOverride?: boolean) => {
    const me = getUser();
    setUser(me);
    if (!me) {
      if (window.confirm('Saving to the cloud needs your 8a.nu account. Sign in now? Your work stays on this device meanwhile.')) signIn();
      return;
    }
    // Somebody else's public project: it can't be overwritten, a copy of your own is saved instead.
    const foreign = !!projectId && !!cloudOwner && cloudOwner !== me.slug;
    if (foreign && !window.confirm('This project belongs to another user. Save your own copy?')) return;
    const makePublic = foreign ? false : (publicOverride ?? isPublic);
    setIsSaving(true);
    setSaveProgress({ percent: 0, label: 'Preparing…' });
    try {
      const processedPhotos = await Promise.all(state.photos.map(async (photo) => {
        // A copy uploads every photo again.
        if (foreign && !photo.url.startsWith('blob:')) {
          return { ...photo, url: URL.createObjectURL(photo.file) };
        }
        // If photo url is a relative path, it's a sample photo that needs to be uploaded.
        // Fetch it, create a blob and a file, and generate a blob URL.
        if (!photo.url.startsWith('blob:') && !photo.url.startsWith('http')) {
          const response = await fetch(photo.url);
          const blob = await response.blob();
          const file = new File([blob], photo.name, { type: blob.type });
          return { ...photo, file, url: URL.createObjectURL(file) };
        }
        return photo;
      }));
      const stateToSave = { ...state, photos: processedPhotos };

      const startedAt = Date.now();
      const savedProject = await saveProject(stateToSave, foreign ? null : projectId, makePublic, ({ loaded, total }) => {
        if (loaded >= total) {
          setSaveProgress({ percent: 100, label: 'Uploaded. Finishing…' });
          return;
        }
        const elapsed = (Date.now() - startedAt) / 1000;
        // The first second says little about the speed of the connection.
        const eta = elapsed > 1 && loaded > 0 ? ` · ${timeLeft((total - loaded) * elapsed / loaded)}` : '';
        setSaveProgress({
          percent: Math.round(loaded / total * 100),
          label: `Uploading ${megabytes(loaded)} of ${megabytes(total)}${eta}`,
        });
      });
      setSaveProgress({ percent: 100, label: 'Uploaded. Finishing…' });
      await loadProjectDataIntoState(savedProject);
      toast({
        title: "Project Saved",
        description: savedProject.public
          ? "Saved to the cloud. Public: anyone with the link can see it."
          : "Saved to the cloud. Private: only you can open it.",
      });
    } catch (error) {
      setUser(getUser());
      if (error instanceof ApiError && error.status === 401) {
        if (window.confirm(`${error.message}\n\nSign in with 8a.nu now?`)) signIn();
      } else {
        toast({
          title: "Error Saving Project",
          description: (error as Error).message,
          variant: "destructive",
        });
      }
    } finally {
      setIsSaving(false);
      setSaveProgress(null);
    }
  };

  const handleLoadProject = async (id: string) => {
    if (await openCloudProject(id)) setIsProjectLoaderOpen(false);
  };

  const handlePublicChange = (value: boolean) => {
    setIsPublic(value);
    // An already saved project changes right away; a new one, when it is first saved.
    if (projectId && state.photos.length > 0) handleSaveProject(value);
  };

  const handleCopyLink = async () => {
    const link = `${window.location.origin}${window.location.pathname}?project=${projectId}`;
    try {
      await navigator.clipboard.writeText(link);
      toast({ title: 'Link copied', description: isPublic ? 'Anyone with it can see this project.' : 'The project is private: only you can open it.' });
    } catch {
      window.prompt('Link to this project', link);
    }
  };

  const isForeign = !!projectId && !!cloudOwner && !!user && cloudOwner !== user.slug;

  const handleExportAsImage = useCallback(async () => {
    await exportAsImage(state, toast);
  }, [state, toast]);

  const currentPhoto = state.photos[state.currentPhotoIndex];
  const currentPhotoAnnotations = state.annotations.filter(
    a => a.photoId === currentPhoto?.id
  );

  if (isLoading) {
    return (
      <div className="h-screen w-screen flex items-center justify-center bg-gradient-to-br from-slate-900 via-slate-800 to-slate-900 text-white">
        <div className="text-center">
          <div className="text-6xl mb-4 animate-spin">🧗‍♂️</div>
          <h2 className="text-2xl font-bold text-slate-300">Loading Project...</h2>
        </div>
      </div>
    );
  }

  return (
    <div className="h-screen bg-gradient-to-br from-slate-900 via-slate-800 to-slate-900 text-white overflow-hidden flex flex-col">
      <Header
        isVisible={true}
        projectName={state.projectName}
        onProjectNameChange={(name) => updateState({ projectName: name })}
      />

      <div className={`flex-1 flex overflow-hidden transition-all duration-300 ease-in-out pt-[73px] lg:pt-0`}>
        {isMenuOpen && (
          <div
            className="fixed inset-0 bg-black/60 z-40 lg:hidden touch-manipulation"
            onClick={() => setIsMenuOpen(false)}
          />
        )}
        {/* Sidebar - Tools and Controls */}
        <div
          ref={sidebarRef}
          className={`fixed lg:static inset-y-0 left-0 z-50 w-80 bg-slate-900/95 backdrop-blur-md border-r border-slate-700/50 p-4 overflow-y-auto transition-transform duration-300 ease-in-out touch-manipulation ${isMenuOpen ? 'translate-x-0' : '-translate-x-full'
            } lg:translate-x-0`}
        >
          <div className="space-y-6">
            {/* Photo Upload Section */}
            <div className="bg-slate-800/50 rounded-xl p-4 border border-slate-700/50">
              <h2 className="text-lg font-semibold mb-4 text-orange-400">Photos</h2>
              <PhotoUpload
                photos={state.photos}
                onPhotosAdd={addPhotos}
                onPhotoRemove={removePhoto}
                onPhotosReorder={reorderPhotos}
                currentPhotoIndex={state.currentPhotoIndex}
                onPhotoSelect={(index) => {
                  updateState({ currentPhotoIndex: index });
                  setIsMenuOpen(false);
                }}
              />
            </div>

            {/* Tools Section */}
            {currentPhoto && (
              <>
                <div className="bg-slate-800/50 rounded-xl p-4 border border-slate-700/50">
                  <h2 className="text-lg font-semibold mb-4 text-orange-400">Annotation Tools</h2>
                  <DrawingTools
                    selectedTool={state.selectedTool}
                    onToolSelect={(tool) => {
                      updateState({ selectedTool: tool });
                      setIsMenuOpen(false);
                    }}
                  />
                  <div className="flex space-x-2 mt-4">
                    <button
                      onClick={undo}
                      disabled={!(state.historyIndex > 0)}
                      className={`flex-1 p-3 rounded-lg border transition-all duration-200 flex items-center justify-center space-x-2 ${state.historyIndex > 0
                        ? 'border-slate-600 hover:border-slate-500 hover:bg-slate-700/30 text-slate-300'
                        : 'border-slate-700 text-slate-600 cursor-not-allowed'
                        }`}
                      title="Undo last action"
                    >
                      <Undo className="h-4 w-4" />
                      <span className="text-sm">Undo</span>
                    </button>

                    <button
                      onClick={redo}
                      disabled={!(state.historyIndex < state.history.length - 1)}
                      className={`flex-1 p-3 rounded-lg border transition-all duration-200 flex items-center justify-center space-x-2 ${state.historyIndex < state.history.length - 1
                        ? 'border-slate-600 hover:border-slate-500 hover:bg-slate-700/30 text-slate-300'
                        : 'border-slate-700 text-slate-600 cursor-not-allowed'
                        }`}
                      title="Redo last action"
                    >
                      <Redo className="h-4 w-4" />
                      <span className="text-sm">Redo</span>
                    </button>
                  </div>
                </div>


                <div className="bg-slate-800/50 rounded-xl p-4 border border-slate-700/50">
                  <h2 className="text-lg font-semibold mb-4 text-orange-400">Route Description</h2>
                  <RouteDescription
                    photo={currentPhoto}
                    description={state.projectDescription}
                    onDescriptionChange={handleProjectDescriptionChange}
                  />
                </div>

                <div className="bg-slate-800/50 rounded-xl p-4 border border-slate-700/50">
                  <h2 className="text-lg font-semibold mb-4 text-orange-400">Export / Import</h2>
                  <ExportImport
                    projectName={state.projectName}
                    projectDescription={state.projectDescription}
                    photos={state.photos}
                    annotations={state.annotations}
                    onProjectImport={(data) => {
                      const { projectDescription, ...rest } = data;
                      handleProjectImport(rest);
                      if (projectDescription) {
                        updateState({ projectDescription });
                      }
                      rememberCloud(null);
                    }}
                    onExportAsImage={handleExportAsImage}
                  />
                  <Button
                    variant="destructive"
                    className="w-full mt-4"
                    onClick={() => {
                      handleNewProject();
                      rememberCloud(null);
                    }}
                  >
                    <FilePlus className="mr-2 h-4 w-4" />
                    New Project
                  </Button>
                </div>

              </>
            )}

            <div className="bg-slate-800/50 rounded-xl p-4 border border-slate-700/50">
              <h2 className="text-lg font-semibold mb-4 text-orange-400">Cloud Storage</h2>
              <div className="flex flex-col space-y-2">
                {user ? (
                  <div className="flex items-center justify-between text-sm text-slate-300">
                    <span className="truncate">Signed in as <b>{user.name}</b></span>
                    <button
                      className="ml-2 flex items-center text-slate-400 hover:text-white"
                      title="Sign out"
                      onClick={() => { signOut(); setUser(null); }}
                    >
                      <LogOut className="h-4 w-4" />
                    </button>
                  </div>
                ) : (
                  <Button variant="secondary" onClick={() => signIn()}>
                    <LogIn className="mr-2 h-4 w-4" /> Sign in with 8a.nu
                  </Button>
                )}
                <Button
                  onClick={() => handleSaveProject()}
                  disabled={!currentPhoto || isSaving}
                >
                  <Save className="mr-2 h-4 w-4" /> {isSaving ? 'Saving…' : isForeign ? 'Save as my copy' : 'Save Project'}
                </Button>
                {saveProgress && (
                  <div role="status" aria-live="polite">
                    <div className="h-2 w-full overflow-hidden rounded-full bg-slate-700">
                      <div
                        className="h-full rounded-full bg-orange-500 transition-all duration-300"
                        style={{ width: `${Math.max(saveProgress.percent, 3)}%` }}
                      />
                    </div>
                    <p className="mt-1 text-xs text-slate-400">
                      {saveProgress.label}
                      {saveProgress.percent > 0 && saveProgress.percent < 100 ? ` (${saveProgress.percent}%)` : ''}
                    </p>
                  </div>
                )}
                <Button
                  variant="secondary"
                  onClick={() => setIsProjectLoaderOpen(true)}
                >
                  <FolderOpen className="mr-2 h-4 w-4" /> Load Project
                </Button>
                {!isForeign && (
                  <div className="flex items-center justify-between pt-2 text-sm text-slate-300">
                    <span>
                      Public
                      <span className="block text-xs text-slate-400">
                        {isPublic ? 'Anyone with the link can see it.' : 'Private: only you can open it.'}
                      </span>
                    </span>
                    <Switch
                      checked={isPublic}
                      onCheckedChange={handlePublicChange}
                      disabled={isSaving}
                      className="data-[state=checked]:bg-orange-500 data-[state=unchecked]:bg-slate-600"
                    />
                  </div>
                )}
                {isForeign && (
                  <p className="text-xs text-slate-400">A public project of another user: saving keeps your own copy.</p>
                )}
                {projectId && (
                  <Button variant="ghost" className="justify-start px-0 text-slate-300" onClick={handleCopyLink}>
                    <Link2 className="mr-2 h-4 w-4" /> Copy link to this project
                  </Button>
                )}
              </div>
            </div>

            {currentPhoto && (
                <div className="bg-slate-800/50 rounded-xl p-4 border border-slate-700/50">
                  <h2 className="text-lg font-semibold mb-4 text-orange-400">Instructions</h2>
                  <div className="text-sm text-slate-300 space-y-2">
                    <ul className="list-disc list-inside space-y-1 pl-2">
                      <li>To add a hold, text or draw a line, select the appropiate tool and touch, or drag for lines, in the image.</li>
                      <li>Long press to select holds or text to move, resize or rotate.</li>
                      <li>Use the trash button (or Delete key) to remove the selected annotation.</li>
                      <li>Double tap to edit texts or delete holds and lines.</li>
                      <li>Pinch to zoom.</li>
                    </ul>
                  </div>
                </div>
            )}
          </div>
        </div>

        {/* Main Content - Photo Viewer */}
        <div className="flex-1 relative">
          <Button
            variant="ghost"
            size="icon"
            className="absolute top-4 left-4 z-30 lg:hidden bg-slate-900/70 hover:bg-slate-800/80 text-white rounded-full"
            onClick={() => setIsMenuOpen(true)}
          >
            <Menu className="h-6 w-6" />
          </Button>
          {currentPhoto ? (
            <PhotoViewer
              photo={currentPhoto}
              annotations={currentPhotoAnnotations}
              selectedTool={state.selectedTool}
              selectedHoldType={state.selectedHoldType}
              selectedHandColor={state.selectedHandColor}
              selectedFootColor={state.selectedFootColor}
              selectedKneeColor={state.selectedKneeColor}
              selectedLineColor={state.selectedLineColor}
              selectedLineWidth={state.selectedLineWidth}
              onAnnotationAdd={addAnnotation}
              onAnnotationUpdate={updateAnnotation}
              onAnnotationRemove={removeAnnotation}
            />
          ) : (
            <div className="h-full flex items-center justify-center bg-slate-800/30">
              <div className="text-center p-8">
                <div className="text-6xl mb-4">🧗‍♂️</div>
                <h2 className="text-2xl font-bold mb-2 text-slate-300">Ready to Annotate Routes</h2>
                <p className="text-slate-400 mb-6">Upload photos or import an existing project to get started.</p>
                <div className="flex justify-center gap-4">
                  <ProjectImporter onProjectImport={(data) => {
                    const { projectDescription, ...rest } = data;
                    handleProjectImport(rest);
                    if (projectDescription) {
                      updateState({ projectDescription });
                    }
                    rememberCloud(null);
                  }}>
                    {(importProject) => (
                      <Button onClick={importProject} variant="secondary">
                        <Upload className="mr-2 h-4 w-4" />
                        Import Project
                      </Button>
                    )}
                  </ProjectImporter>
                  <Button
                    variant="secondary"
                    onClick={() => setIsProjectLoaderOpen(true)}
                  >
                    <FolderOpen className="mr-2 h-4 w-4" /> Load Project
                  </Button>
                </div>
              </div>
            </div>
          )}
          {currentPhoto && state.selectedTool === 'hold' && (
            <div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-20 w-full max-w-sm px-4 lg:max-w-md touch-manipulation">
              <div className="bg-slate-900/80 backdrop-blur-sm rounded-xl p-2 lg:p-4 border border-slate-700/50">
                <HoldSelector
                  selectedHoldType={state.selectedHoldType}
                  selectedHandColor={state.selectedHandColor}
                  selectedFootColor={state.selectedFootColor}
                  selectedKneeColor={state.selectedKneeColor}
                  onHoldTypeSelect={(holdType) => updateState({ selectedHoldType: holdType, selectedTool: 'hold' })}
                  onHandColorSelect={(color) => updateState({ selectedHandColor: color })}
                  onFootColorSelect={(color) => updateState({ selectedFootColor: color })}
                  onKneeColorSelect={(color) => updateState({ selectedKneeColor: color })}
                />
              </div>
            </div>
          )}
          {currentPhoto && state.selectedTool === 'line' && (
            <div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-20 w-full max-w-sm px-4 lg:max-w-md touch-manipulation">
              <div className="bg-slate-900/80 backdrop-blur-sm rounded-xl p-2 lg:p-4 border border-slate-700/50 flex items-center justify-center gap-6">
                {/* Line Color Selection */}
                <div className="flex flex-wrap gap-2">
                  {[
                    '#f97316', // orange
                    '#ef4444', // red
                    '#10b981', // green
                    '#3b82f6', // blue
                    '#eab308', // yellow
                    '#ec4899', // pink
                  ].map(color => (
                    <button
                      key={color}
                      onClick={() => updateState({ selectedLineColor: color })}
                      className={`w-8 h-8 rounded-md border-2 transition-all ${state.selectedLineColor === color
                        ? `border-white`
                        : 'border-slate-600 hover:border-slate-400'
                        }`}
                      style={{ backgroundColor: color }}
                    />
                  ))}
                </div>

                {/* Line Width Selection */}
                <div className="flex items-center gap-2">
                  {[3, 5, 8, 12].map((width) => (
                    <button
                      key={width}
                      onClick={() => updateState({ selectedLineWidth: width })}
                      title={`${width}px`}
                      className={`w-8 h-8 rounded-md border-2 flex items-center justify-center transition-all ${state.selectedLineWidth === width
                        ? "border-white"
                        : "border-slate-600 hover:border-slate-400"
                        }`}
                    >
                      <div
                        className="bg-white rounded-full"
                        style={{ width: `${width}px`, height: `${width}px` }}
                      ></div>
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
      <ProjectLoader
        isOpen={isProjectLoaderOpen}
        onClose={() => setIsProjectLoaderOpen(false)}
        onProjectSelect={handleLoadProject}
        onProjectDeleted={(id) => {
          // The work on this device stays; saving it again creates a new cloud project.
          if (id === projectId) rememberCloud(null);
          toast({ title: 'Project deleted', description: 'Removed from the cloud, with its photos.' });
        }}
      />
    </div>
  );
}

export default App;
