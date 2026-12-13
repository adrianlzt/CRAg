import asyncio
import base64
import json
import logging
import os
import time
import urllib.request
import uuid
from datetime import datetime
from pathlib import Path
from typing import AsyncGenerator, Dict, List, Optional

import uvicorn
from fastapi import Depends, FastAPI, Form, HTTPException, Request
from starlette.datastructures import UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from sqlalchemy import JSON, Boolean, Column, DateTime, Float, ForeignKey, String, or_, select, text
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine
from sqlalchemy.orm import declarative_base, relationship, sessionmaker
from sqlalchemy.sql import func

# --- Configuration ---
DATABASE_URL = os.environ.get(
    "DATABASE_URL", "sqlite+aiosqlite:///projects.db")
UPLOAD_DIR = Path(os.environ.get("UPLOAD_DIR", "uploads"))
UPLOAD_DIR.mkdir(exist_ok=True)
# Sign-in: the 8a.nu proxy vouches for the 8a.nu user with an Ed25519-signed token (see README, "Accounts").
# AUTH_PUBKEY is the base64 raw public key; without it the key is fetched from AUTH_PUBKEY_URL.
AUTH_PUBKEY = os.environ.get("AUTH_PUBKEY", "")
AUTH_PUBKEY_URL = os.environ.get(
    "AUTH_PUBKEY_URL", "https://8a.adrianlzt.com/_proxy/crag/pubkey")
AUTH_ISSUER = "8anu-proxy"

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)

# --- Database Setup ---
engine = create_async_engine(DATABASE_URL, connect_args={
                             "check_same_thread": False})
async_session = sessionmaker(
    engine, class_=AsyncSession, expire_on_commit=False)
Base = declarative_base()


# --- Database Models ---
class ProjectDB(Base):
    __tablename__ = "projects"
    id = Column(String, primary_key=True, index=True)
    projectName = Column(String, index=True)
    projectDescription = Column(String, nullable=True)
    updatedAt = Column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )
    # 8a.nu user slug of the owner. NULL: saved before accounts existed (anyone with the id can open it, and the
    # first signed-in user who saves it becomes its owner).
    owner = Column(String, nullable=True, index=True)
    ownerName = Column(String, nullable=True)
    # Public: anyone with the link can open it (read only). Private: only its owner.
    public = Column(Boolean, nullable=False, default=False, server_default="0")

    photos = relationship(
        "PhotoDB",
        back_populates="project",
        cascade="all, delete-orphan",
        lazy="selectin",
    )
    annotations = relationship(
        "AnnotationDB",
        back_populates="project",
        cascade="all, delete-orphan",
        lazy="selectin",
    )


class PhotoDB(Base):
    __tablename__ = "photos"
    id = Column(String, primary_key=True, index=True)
    name = Column(String)
    url = Column(String)
    description = Column(String, nullable=True)
    project_id = Column(String, ForeignKey("projects.id"))

    project = relationship("ProjectDB", back_populates="photos")


class AnnotationDB(Base):
    __tablename__ = "annotations"
    id = Column(String, primary_key=True, index=True)
    type = Column(String)
    photoId = Column(String)
    x = Column(Float)
    y = Column(Float)
    data = Column(JSON)
    project_id = Column(String, ForeignKey("projects.id"))

    project = relationship("ProjectDB", back_populates="annotations")


# --- Pydantic Models (from openapi.yaml) ---


class Photo(BaseModel):
    id: str
    name: str
    url: str
    description: Optional[str] = None

    class Config:
        from_attributes = True


class Annotation(BaseModel):
    id: str
    type: str
    photoId: str
    x: float
    y: float
    data: Dict

    class Config:
        from_attributes = True


class Project(BaseModel):
    id: str
    projectName: str
    projectDescription: Optional[str] = None
    photos: List[Photo]
    annotations: List[Annotation]
    updatedAt: datetime
    owner: Optional[str] = None
    ownerName: Optional[str] = None
    public: bool = False
    mine: bool = False

    class Config:
        from_attributes = True


class ProjectSummary(BaseModel):
    id: str
    name: str
    updatedAt: datetime
    owner: Optional[str] = None
    public: bool = False


class User(BaseModel):
    slug: str
    name: str = ""


# --- Auth ---
_pubkeys: Dict[str, object] = {"key": None, "at": 0.0}


def _b64url(data: str) -> bytes:
    return base64.urlsafe_b64decode(data + "=" * (-len(data) % 4))


def _load_pubkey(force: bool = False) -> Optional[Ed25519PublicKey]:
    """The proxy's public key: from AUTH_PUBKEY or fetched (and kept) from AUTH_PUBKEY_URL. A failed check
    fetches it again, at most once a minute, in case the proxy has a new key."""
    if AUTH_PUBKEY:
        return Ed25519PublicKey.from_public_bytes(base64.b64decode(AUTH_PUBKEY))
    now = time.time()
    if _pubkeys["key"] is not None and not force:
        return _pubkeys["key"]  # type: ignore[return-value]
    if now - float(_pubkeys["at"]) < 60:  # type: ignore[arg-type]
        return _pubkeys["key"]  # type: ignore[return-value]
    _pubkeys["at"] = now
    try:
        req = urllib.request.Request(
            AUTH_PUBKEY_URL, headers={"user-agent": "crag-backend"})
        with urllib.request.urlopen(req, timeout=10) as r:
            raw = base64.b64decode(r.read(200).strip())
        _pubkeys["key"] = Ed25519PublicKey.from_public_bytes(raw)
    except Exception as e:  # noqa: BLE001
        logger.warning(f"Could not fetch the auth public key: {e}")
    return _pubkeys["key"]  # type: ignore[return-value]


def verify_token(token: str) -> Optional[User]:
    """A compact JWT (EdDSA only) issued by the proxy: {iss, sub: 8a.nu slug, name, exp}."""
    try:
        head_b64, body_b64, sig_b64 = token.split(".")
        head = json.loads(_b64url(head_b64))
        if head.get("alg") != "EdDSA":
            return None
        sig = _b64url(sig_b64)
        signed = f"{head_b64}.{body_b64}".encode()
        for force in (False, True):
            key = _load_pubkey(force)
            if key is None:
                continue
            try:
                key.verify(sig, signed)
                break
            except InvalidSignature:
                continue
        else:
            return None
        body = json.loads(_b64url(body_b64))
        if body.get("iss") != AUTH_ISSUER or not body.get("sub"):
            return None
        if float(body.get("exp", 0)) < time.time():
            return None
        return User(slug=str(body["sub"]), name=str(body.get("name") or ""))
    except Exception:  # noqa: BLE001 — malformed token
        return None


async def current_user(request: Request) -> Optional[User]:
    """The signed-in user, or None. A token that is sent but not valid is a 401, so the app asks to sign in again
    instead of silently acting as anonymous."""
    auth = request.headers.get("authorization", "")
    if not auth.lower().startswith("bearer "):
        return None
    user = await asyncio.to_thread(verify_token, auth[7:].strip())
    if user is None:
        raise HTTPException(
            status_code=401, detail="Your session is not valid any more. Sign in again.")
    return user


async def require_user(user: Optional[User] = Depends(current_user)) -> User:
    if user is None:
        raise HTTPException(
            status_code=401, detail="Sign in with your 8a.nu account to save projects to the cloud.")
    return user


def can_read(project: "ProjectDB", user: Optional[User]) -> bool:
    return project.owner is None or bool(project.public) or (user is not None and project.owner == user.slug)


def to_project(project: "ProjectDB", user: Optional[User]) -> Project:
    out = Project.from_orm(project)
    out.public = bool(project.public)
    out.mine = user is not None and project.owner == user.slug
    return out


async def read_project_payload(request: Request):
    """The project JSON and the form with the uploaded photos. A JSON body (no photos) is accepted too."""
    if request.headers.get("content-type", "").startswith("application/json"):
        try:
            data = await request.json()
        except json.JSONDecodeError:
            raise HTTPException(status_code=400, detail="Invalid project JSON.")
        if not isinstance(data, dict) or not data.get("projectName"):
            raise HTTPException(status_code=400, detail="Invalid project JSON.")
        return data, {}
    form = await request.form()
    project_json = form.get("project")
    if not project_json or not isinstance(project_json, str):
        raise HTTPException(
            status_code=400, detail="Missing or invalid 'project' form field."
        )
    try:
        data = json.loads(project_json)
    except json.JSONDecodeError:
        logger.error(f"Failed to parse project JSON: {project_json}")
        raise HTTPException(status_code=400, detail="Invalid project JSON.")
    if not isinstance(data, dict) or not data.get("projectName"):
        raise HTTPException(status_code=400, detail="Invalid project JSON.")
    return data, form


# --- FastAPI App ---
app = FastAPI(
    title="Climbing Route Editor API",
    version="1.0.0",
)


@app.on_event("startup")
async def startup():
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
        # create_all doesn't add columns to a table that already exists.
        cols = {row[1] for row in await conn.execute(text("PRAGMA table_info(projects)"))}
        for col, ddl in (("owner", "VARCHAR"), ("ownerName", "VARCHAR"), ("public", "BOOLEAN NOT NULL DEFAULT 0")):
            if col not in cols:
                await conn.execute(text(f'ALTER TABLE projects ADD COLUMN "{col}" {ddl}'))
                logger.info(f"projects: column {col} added")


# --- Database Dependency ---
async def get_db() -> AsyncGenerator[AsyncSession, None]:
    async with async_session() as session:
        yield session


# --- CORS Middleware ---
# Allow all origins for development
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# --- Static File Serving ---
app.mount("/uploads", StaticFiles(directory=UPLOAD_DIR), name="uploads")


# --- Helper Functions ---
def get_base_url(request: Request) -> str:
    scheme = request.headers.get("x-forwarded-proto", request.url.scheme)
    host = request.headers.get("host", request.url.netloc)
    return f"{scheme}://{host}"


# --- API Endpoints ---


@app.get("/api/projects", response_model=List[ProjectSummary])
async def list_projects(
    db: AsyncSession = Depends(get_db), user: Optional[User] = Depends(current_user)
):
    """The projects of the signed-in user, plus the ones without an owner (saved before accounts existed).
    Public projects of other users are not listed: they are opened by link."""
    mine = ProjectDB.owner.is_(None)
    if user is not None:
        mine = or_(mine, ProjectDB.owner == user.slug)
    result = await db.execute(select(ProjectDB).where(mine).order_by(ProjectDB.updatedAt.desc()))
    projects = result.scalars().all()
    return [
        ProjectSummary(id=p.id, name=p.projectName, updatedAt=p.updatedAt, owner=p.owner, public=bool(p.public))
        for p in projects
    ]


@app.get("/api/me", response_model=Optional[User])
async def me(user: Optional[User] = Depends(current_user)):
    """Who the token says you are (null when not signed in)."""
    return user


@app.post("/api/projects", response_model=Project, status_code=201)
async def create_project(
    request: Request,
    db: AsyncSession = Depends(get_db),
    user: User = Depends(require_user),
):
    """Create a new project, owned by the signed-in user (private unless it says public)."""
    logger.info("--- create_project endpoint called ---")
    project_data, form = await read_project_payload(request)
    logger.info(f"Form fields received: {list(form.keys())}")

    project_id = f"proj_{uuid.uuid4()}"
    base_url = get_base_url(request)

    new_project_db = ProjectDB(
        id=project_id,
        projectName=project_data["projectName"],
        projectDescription=project_data.get("projectDescription"),
        owner=user.slug,
        ownerName=user.name,
        public=bool(project_data.get("public", False)),
    )

    photo_meta_map = {p["id"]: p for p in project_data.get("photos", [])}
    logger.info(f"Photo metadata from JSON: {list(photo_meta_map.keys())}")
    temp_to_new_photo_id = {}

    file_upload_count = 0
    for key, value in form.items():
        if isinstance(value, UploadFile):
            file_upload_count += 1
            file = value
            temp_id = key
            logger.info(
                f"Processing uploaded file. Form key (temp_id): {temp_id}, Filename: {
                    file.filename
                }"
            )

            photo_id = f"photo_{uuid.uuid4()}"
            temp_to_new_photo_id[temp_id] = photo_id

            original_filename = photo_meta_map.get(temp_id, {}).get(
                "name", file.filename or ""
            )
            file_extension = Path(original_filename).suffix
            file_path = UPLOAD_DIR / f"{photo_id}{file_extension}"
            logger.info(f"Saving file to: {file_path}")

            try:
                with open(file_path, "wb") as buffer:
                    content = await file.read()
                    buffer.write(content)
                logger.info(
                    f"Successfully saved {file_path}, size: {
                        len(content)} bytes."
                )
            except Exception as e:
                logger.error(f"Error saving file {file_path}: {e}")
                raise HTTPException(
                    status_code=500, detail=f"Could not save file {original_filename}."
                )

            photo_meta = photo_meta_map.get(temp_id, {})
            new_photo_db = PhotoDB(
                id=photo_id,
                name=original_filename,
                url=f"{base_url}/uploads/{file_path.name}",
                description=photo_meta.get("description"),
                project_id=project_id,
            )
            new_project_db.photos.append(new_photo_db)

    if file_upload_count == 0:
        logger.warning("No new files were found in the form to upload.")

    for annotation_data in project_data.get("annotations", []):
        temp_photo_id = annotation_data.get("photoId")
        if temp_photo_id in temp_to_new_photo_id:
            annotation_data["photoId"] = temp_to_new_photo_id[temp_photo_id]

        new_annotation_db = AnnotationDB(
            project_id=project_id, **annotation_data)
        new_project_db.annotations.append(new_annotation_db)

    db.add(new_project_db)
    await db.commit()
    await db.refresh(new_project_db)

    logger.info(
        f"--- create_project finished successfully for project {
            project_id} ---"
    )
    return to_project(new_project_db, user)


@app.get("/api/projects/{project_id}", response_model=Project)
async def get_project_by_id(
    project_id: str, db: AsyncSession = Depends(get_db), user: Optional[User] = Depends(current_user)
):
    """Get a single project by ID: its owner, or anyone if it is public (or has no owner)."""
    result = await db.execute(select(ProjectDB).where(ProjectDB.id == project_id))
    project = result.scalar_one_or_none()
    if not project:
        raise HTTPException(status_code=404, detail="Project not found.")
    if not can_read(project, user):
        if user is None:
            raise HTTPException(
                status_code=401, detail="This project is private. Sign in with the 8a.nu account that owns it.")
        raise HTTPException(status_code=403, detail="This project is private and belongs to another user.")
    return to_project(project, user)


@app.put("/api/projects/{project_id}", response_model=Project)
async def update_project(
    project_id: str,
    request: Request,
    db: AsyncSession = Depends(get_db),
    user: User = Depends(require_user),
):
    """Update an existing project. Only its owner; one without an owner becomes the caller's."""
    logger.info(
        f"--- update_project endpoint called for project_id: {project_id} ---")
    result = await db.execute(select(ProjectDB).where(ProjectDB.id == project_id))
    project_db = result.scalar_one_or_none()
    if not project_db:
        logger.error(f"Project with id {project_id} not found.")
        raise HTTPException(status_code=404, detail="Project not found.")
    if project_db.owner is not None and project_db.owner != user.slug:
        raise HTTPException(
            status_code=403, detail="This project belongs to another user. Use «Save as a copy» to keep your own.")

    project_data, form = await read_project_payload(request)
    logger.info(f"Form fields received: {list(form.keys())}")
    if project_db.owner is None:
        project_db.owner = user.slug
    project_db.ownerName = user.name
    if "public" in project_data:
        project_db.public = bool(project_data["public"])

    base_url = get_base_url(request)

    # Update project fields
    project_db.projectName = project_data["projectName"]
    project_db.projectDescription = project_data.get("projectDescription")
    project_db.updatedAt = datetime.now()

    # Sync photos
    client_photo_map = {p["id"]: p for p in project_data.get("photos", [])}
    db_photo_map = {p.id: p for p in project_db.photos}
    logger.info(f"Client photo IDs: {list(client_photo_map.keys())}")
    logger.info(f"DB photo IDs: {list(db_photo_map.keys())}")

    # Delete photos not in client data
    photos_to_remove = [
        p for p_id, p in db_photo_map.items() if p_id not in client_photo_map
    ]
    for photo_db in photos_to_remove:
        logger.info(f"Removing photo {photo_db.id} ({photo_db.url})")
        project_db.photos.remove(photo_db)
        try:
            file_to_delete = UPLOAD_DIR / Path(photo_db.url).name
            logger.info(f"Deleting file from disk: {file_to_delete}")
            file_to_delete.unlink(missing_ok=True)
        except Exception as e:
            logger.error(f"Error deleting file {photo_db.url}: {e}")
            print(f"Error deleting file {photo_db.url}: {e}")

    temp_to_new_photo_id = {}

    file_upload_count = 0
    # Add new photos
    for key, value in form.items():
        if isinstance(value, UploadFile):
            file_upload_count += 1
            file = value
            temp_id = key
            logger.info(
                f"Processing uploaded file. Form key (temp_id): {temp_id}, Filename: {
                    file.filename
                }"
            )

            if temp_id in db_photo_map:
                # Already stored: after a reload the app only has its local copy of the photo and sends it again.
                logger.info(f"Photo {temp_id} is already in the project; not stored again.")
                continue

            photo_id = f"photo_{uuid.uuid4()}"
            temp_to_new_photo_id[temp_id] = photo_id

            original_filename = client_photo_map.get(temp_id, {}).get(
                "name", file.filename or ""
            )
            file_extension = Path(original_filename).suffix
            file_path = UPLOAD_DIR / f"{photo_id}{file_extension}"
            logger.info(f"Saving file to: {file_path}")

            try:
                with open(file_path, "wb") as buffer:
                    content = await file.read()
                    buffer.write(content)
                logger.info(
                    f"Successfully saved {file_path}, size: {
                        len(content)} bytes."
                )
            except Exception as e:
                logger.error(f"Error saving file {file_path}: {e}")
                raise HTTPException(
                    status_code=500, detail=f"Could not save file {original_filename}."
                )

            photo_meta = client_photo_map.get(temp_id, {})
            new_photo_db = PhotoDB(
                id=photo_id,
                name=original_filename,
                url=f"{base_url}/uploads/{file_path.name}",
                description=photo_meta.get("description"),
                project_id=project_id,
            )
            project_db.photos.append(new_photo_db)

    if file_upload_count == 0:
        logger.warning("No new files were found in the form to upload.")

    # Sync annotations (delete all and re-add)
    project_db.annotations.clear()
    for annotation_data in project_data.get("annotations", []):
        temp_photo_id = annotation_data.get("photoId")
        if temp_photo_id in temp_to_new_photo_id:
            annotation_data["photoId"] = temp_to_new_photo_id[temp_photo_id]

        new_annotation_db = AnnotationDB(
            project_id=project_id, **annotation_data)
        project_db.annotations.append(new_annotation_db)

    await db.commit()
    await db.refresh(project_db)

    logger.info(
        f"--- update_project finished successfully for project {
            project_id} ---"
    )
    return to_project(project_db, user)


@app.delete("/api/projects/{project_id}", status_code=204)
async def delete_project(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    user: User = Depends(require_user),
):
    """Delete a project with its photos. Only its owner; one without an owner, any signed-in user (as with saving)."""
    result = await db.execute(select(ProjectDB).where(ProjectDB.id == project_id))
    project_db = result.scalar_one_or_none()
    if not project_db:
        raise HTTPException(status_code=404, detail="Project not found.")
    if project_db.owner is not None and project_db.owner != user.slug:
        raise HTTPException(status_code=403, detail="This project belongs to another user.")
    files = [UPLOAD_DIR / Path(p.url).name for p in project_db.photos if p.url]
    await db.delete(project_db)
    await db.commit()
    # The files go once the project is gone for sure.
    for path in files:
        try:
            path.unlink(missing_ok=True)
        except OSError as e:
            logger.error(f"Error deleting file {path}: {e}")
    logger.info(f"Project {project_id} deleted by {user.slug} ({len(files)} photos)")


if __name__ == "__main__":
    uvicorn.run(app, host="0.0.0.0", port=8000)
