import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Button } from './ui/button';
import { X, Folder, ChevronRight, Trash2 } from 'lucide-react';
import { listProjects, deleteProject } from '../lib/api';
import { getUser } from '../lib/auth';

interface ProjectSummary {
  id: string;
  name: string;
  updatedAt: string;
  owner?: string | null;
  public?: boolean;
}

interface ProjectLoaderProps {
  isOpen: boolean;
  onClose: () => void;
  onProjectSelect: (projectId: string) => void;
  /** Called after a project is deleted from the cloud. */
  onProjectDeleted?: (projectId: string) => void;
}

export const ProjectLoader: React.FC<ProjectLoaderProps> = ({ isOpen, onClose, onProjectSelect, onProjectDeleted }) => {
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);

  const handleDelete = async (e: React.MouseEvent, project: ProjectSummary) => {
    e.stopPropagation();
    if (!getUser()) {
      setError('Sign in with your 8a.nu account to delete projects.');
      return;
    }
    if (!window.confirm(`Delete «${project.name}» from the cloud, with its photos? This can't be undone.`)) return;
    setDeleting(project.id);
    setError(null);
    try {
      await deleteProject(project.id);
      setProjects(list => list.filter(p => p.id !== project.id));
      onProjectDeleted?.(project.id);
    } catch (err) {
      setError((err as Error).message || 'Failed to delete the project.');
    } finally {
      setDeleting(null);
    }
  };

  useEffect(() => {
    if (isOpen) {
      const fetchProjects = async () => {
        setIsLoading(true);
        setError(null);
        try {
          const projects = await listProjects();
          setProjects(projects);
        } catch (err) {
          setError((err as Error).message || 'Failed to load projects.');
          console.error(err);
        } finally {
          setIsLoading(false);
        }
      };
      fetchProjects();
    }
  }, [isOpen]);

  if (!isOpen) {
    return null;
  }

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-background/95 p-4 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        className="relative w-full max-w-lg bg-slate-900 border border-slate-700 rounded-xl p-6 text-white"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 className="text-2xl font-semibold mb-4 text-orange-400">Load Project</h2>
        <Button
          variant="ghost"
          size="icon"
          onClick={onClose}
          className="absolute top-4 right-4 h-8 w-8"
        >
          <X className="h-5 w-5" />
          <span className="sr-only">Close</span>
        </Button>

        {error && <p className="text-red-500 mb-4">{error}</p>}

        <div className="max-h-[60vh] overflow-y-auto pr-2 space-y-2">
          {isLoading ? (
            <p className="text-slate-400">Loading projects...</p>
          ) : projects.length > 0 ? (
            projects.map(project => (
              <div
                key={project.id}
                onClick={() => onProjectSelect(project.id)}
                className="flex items-center justify-between p-3 rounded-lg border border-slate-700 hover:bg-slate-800 cursor-pointer transition-colors"
              >
                <div className="flex items-center gap-3">
                  <Folder className="h-5 w-5 text-orange-400" />
                  <div>
                    <p className="font-medium">{project.name}</p>
                    <p className="text-sm text-slate-400">
                      Last updated: {new Date(project.updatedAt).toLocaleDateString()}
                      {' · '}
                      {!project.owner ? 'no owner yet (save it to make it yours)' : project.public ? 'public' : 'private'}
                    </p>
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    title="Delete project"
                    aria-label={`Delete ${project.name}`}
                    disabled={deleting === project.id}
                    onClick={(e) => handleDelete(e, project)}
                    className="rounded-md p-2 text-slate-500 hover:bg-red-500/20 hover:text-red-400 disabled:opacity-40"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                  <ChevronRight className="h-5 w-5 text-slate-500" />
                </div>
              </div>
            ))
          ) : (
            <p className="text-slate-400">No saved projects found.</p>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
};
