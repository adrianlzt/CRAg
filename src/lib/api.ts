import { AppState, Photo, Annotation } from '../types';
import { authHeaders, signOut } from './auth';

const API_URL = import.meta.env.VITE_API_URL || '/api';

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

async function request(url: string, init: RequestInit, fallback: string) {
  const sent = authHeaders();
  const response = await fetch(url, { ...init, headers: { ...sent, ...(init.headers || {}) } });
  if (!response.ok) {
    const errorData = await response.json().catch(() => ({}));
    // A token that was sent and refused is of no use any more.
    if (response.status === 401 && sent.Authorization) signOut();
    throw new ApiError(errorData.detail || errorData.message || fallback, response.status);
  }
  return response.json();
}

export async function listProjects() {
  return request(`${API_URL}/projects`, {}, 'Failed to fetch projects');
}

export async function getProject(projectId: string) {
  return request(`${API_URL}/projects/${encodeURIComponent(projectId)}`, {}, `Failed to fetch project ${projectId}`);
}

type ProjectPayload = {
  projectName: string;
  projectDescription: string;
  public: boolean;
  photos: (Omit<Photo, 'file' | 'url'> & { url?: string })[];
  annotations: Annotation[];
};

export async function saveProject(state: AppState, projectId: string | null, isPublic = false) {
  const formData = new FormData();

  const newPhotos: Photo[] = [];
  const existingPhotos: (Omit<Photo, 'file' | 'url'> & { url?: string })[] = [];

  state.photos.forEach(photo => {
    // A photo is new if its URL is a local blob URL.
    if (photo.url.startsWith('blob:')) {
      newPhotos.push(photo);
    } else {
      const { file, url, ...rest } = photo;
      existingPhotos.push({ ...rest, url });
    }
  });

  const projectPayload: ProjectPayload = {
    projectName: state.projectName,
    projectDescription: state.projectDescription,
    public: isPublic,
    annotations: state.annotations,
    photos: [
      ...existingPhotos,
      // For new photos, we only send metadata. The file is sent separately.
      ...newPhotos.map(({ file, url, ...rest }) => rest),
    ],
  };

  formData.append('project', JSON.stringify(projectPayload));

  newPhotos.forEach(photo => {
    formData.append(photo.id, photo.file);
  });

  const url = projectId
    ? `${API_URL}/projects/${encodeURIComponent(projectId)}`
    : `${API_URL}/projects`;
  const method = projectId ? 'PUT' : 'POST';

  return request(url, { method, body: formData }, 'Failed to save project');
}
