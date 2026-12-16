import logging
import os
import signal
import subprocess
import time
import uuid
from pathlib import Path
from fastapi import FastAPI, UploadFile, File, BackgroundTasks, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
import laspy

app = FastAPI(title="Point Cloud Processing API")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

BASE_DATA_DIR = Path(os.getenv("DATA_DIR", "./data"))
UPLOAD_DIR = BASE_DATA_DIR / "uploads"
TILESET_DIR = BASE_DATA_DIR / "tilesets"
MAX_UPLOAD_BYTES = 200 * 1024 * 1024
UPLOAD_CHUNK_BYTES = 1024 * 1024
CONVERSION_TIMEOUT_SECONDS = 120
LARGE_CLOUD_POINT_COUNT = 10_000_000
UPLOAD_SIZE_ERROR = "Размер файла превышает лимит текущей конфигурации (200 МБ)"
CRS_ERROR = "В файле отсутствует информация о системе координат (CRS/SRS)! Позиционирование невозможно."
CONVERSION_TIMEOUT_ERROR = "Превышен таймаут обработки. Файл слишком плотный для текущей конфигурации."

UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
TILESET_DIR.mkdir(parents=True, exist_ok=True)

tasks_status = {}

app.mount("/tilesets", StaticFiles(directory=str(TILESET_DIR)), name="tilesets")

def run_converter(command, **options):
    if os.name != "posix":
        subprocess.run(command, **options, timeout=CONVERSION_TIMEOUT_SECONDS, check=True)
        return

    # py3dtiles starts child processes. Stop the whole group on timeout.
    with subprocess.Popen(command, start_new_session=True, **options) as process:
        try:
            _, stderr = process.communicate(timeout=CONVERSION_TIMEOUT_SECONDS)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            process.communicate()
            raise
        if process.returncode:
            raise subprocess.CalledProcessError(process.returncode, command, stderr=stderr)

def convert_las_to_3dtiles(task_id: str, input_path: Path, output_path: Path):
    """Фоновый воркер конвертации"""
    task = tasks_status[task_id]
    task.update(status="processing", message="Идёт нарезка тайлов…", started_at=time.monotonic())
    try:
        jobs = 4 if task.get("point_count", 0) >= LARGE_CLOUD_POINT_COUNT else 2
        # py3dtiles already runs workers in parallel. Limit numerical libraries
        # to one thread per process to avoid competing for the same CPU cores.
        worker_env = dict(os.environ, OPENBLAS_NUM_THREADS="1", OMP_NUM_THREADS="1", NUMBA_NUM_THREADS="1")
        cmd = [
            "py3dtiles", "convert",
            str(input_path),
            "--out", str(output_path),
            "--srs_out", "4978",
            "--jobs", str(jobs),
            "--overwrite"
        ]
        
        run_converter(
            cmd,
            env=worker_env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            text=True,
        )
        
        if not (output_path / "tileset.json").is_file():
            raise RuntimeError("Конвертер не создал tileset.json")
        task.update(
            status="success",
            message="Конвертация успешно завершена",
            tileset_url=f"/tilesets/{task_id}/tileset.json",
        )
    except subprocess.TimeoutExpired:
        task.update(status="error", message=CONVERSION_TIMEOUT_ERROR)
    except Exception:
        logging.getLogger(__name__).exception("Ошибка конвертации %s", task_id)
        task.update(status="error", message="Не удалось преобразовать файл в 3D Tiles.")

@app.post("/api/clouds/upload")
def upload_cloud(background_tasks: BackgroundTasks, file: UploadFile = File(...)):
    """Загрузка, валидация и подсчет точек"""
    extension = Path(file.filename or "").suffix.lower()
    if extension not in {".las", ".laz"}:
        raise HTTPException(status_code=400, detail="Поддерживаются только форматы .las и .laz")
    if file.size is not None and file.size > MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=413, detail=UPLOAD_SIZE_ERROR)

    task_id = str(uuid.uuid4())
    temp_file_path = UPLOAD_DIR / f"{task_id}{extension}"
    out_folder = TILESET_DIR / task_id
    try:
        bytes_written = 0
        with temp_file_path.open("wb") as buffer:
            while chunk := file.file.read(UPLOAD_CHUNK_BYTES):
                bytes_written += len(chunk)
                if bytes_written > MAX_UPLOAD_BYTES:
                    raise HTTPException(status_code=413, detail=UPLOAD_SIZE_ERROR)
                buffer.write(chunk)

        try:
            with laspy.open(temp_file_path) as las_file:
                crs = las_file.header.parse_crs()
                point_count = int(las_file.header.point_count)
        except Exception as err:
            raise HTTPException(status_code=400, detail="Некорректный LAS-файл. Проверьте целостность файла.") from err
        if crs is None:
            raise HTTPException(status_code=400, detail=CRS_ERROR)

        out_folder.mkdir(parents=True, exist_ok=True)
    except Exception:
        temp_file_path.unlink(missing_ok=True)
        raise

    tasks_status[task_id] = {
        "status": "queued",
        "message": "В очереди",
        "filename": file.filename,
        "point_count": point_count,
        "tileset_url": None
    }

    background_tasks.add_task(convert_las_to_3dtiles, task_id, temp_file_path, out_folder)

    return {"task_id": task_id, "status": "queued"}

@app.get("/api/clouds/status/{task_id}")
async def get_status(task_id: str):
    if task_id not in tasks_status:
        raise HTTPException(status_code=404, detail="Задача не найдена")
    task = tasks_status[task_id].copy()
    started_at = task.pop("started_at", None)
    if task["status"] == "success":
        task["progress"] = 100
    elif task["status"] == "processing":
        # Утилита не сообщает долю выполненной работы. Оценка основана на лимите времени.
        elapsed = time.monotonic() - started_at
        task["progress"] = max(0, min(95, int(elapsed * 100 / CONVERSION_TIMEOUT_SECONDS)))
    elif task["status"] == "queued":
        task["progress"] = 0
    return task
