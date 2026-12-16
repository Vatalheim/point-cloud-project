import io
import subprocess

import laspy
import numpy as np
import pytest
from fastapi.staticfiles import StaticFiles
from fastapi.testclient import TestClient
from pyproj import CRS
import main
from main import app

client = TestClient(app)

def test_api_docs_accessible():
    """Проверка доступности Swagger документации"""
    response = client.get("/docs")
    assert response.status_code == 200

def test_upload_invalid_extension():
    """CHK-UP-04: Реджект неподдерживаемых расширений (.txt)"""
    file_content = b"fake point cloud data"
    files = {"file": ("test.txt", io.BytesIO(file_content), "text/plain")}
    response = client.post("/api/clouds/upload", files=files)
    
    assert response.status_code == 400
    assert response.json()["detail"] == "Поддерживаются только форматы .las и .laz"

def test_upload_corrupted_empty_file():
    """CHK-UP-05: Реджект пустого/битого файла .las"""
    empty_file = io.BytesIO(b"")
    files = {"file": ("empty.las", empty_file, "application/octet-stream")}
    response = client.post("/api/clouds/upload", files=files)
    
    assert response.status_code == 400
    assert "Некорректный LAS-файл" in response.json()["detail"]

def test_status_non_existent_task():
    """Проверка 404 для неизвестной задачи"""
    response = client.get("/api/clouds/status/non-existent-uuid-1234")
    assert response.status_code == 404
    assert response.json()["detail"] == "Задача не найдена"


@pytest.mark.parametrize("extra_bytes, expected_status", [(0, 200), (1, 413)])
def test_upload_size_boundary(tmp_path, monkeypatch, extra_bytes, expected_status):
    header = laspy.LasHeader()
    header.add_crs(CRS.from_epsg(32645))
    payload = io.BytesIO()
    laspy.LasData(header).write(payload)
    monkeypatch.setattr(main, "MAX_UPLOAD_BYTES", payload.tell())
    monkeypatch.setattr(main, "UPLOAD_CHUNK_BYTES", 128)
    monkeypatch.setattr(main, "UPLOAD_DIR", tmp_path)
    monkeypatch.setattr(main, "TILESET_DIR", tmp_path / "tilesets")
    converted = []

    def record_conversion(task_id, input_path, output_path):
        converted.append(task_id)
        assert input_path.suffix == ".las"
        assert input_path.read_bytes() == payload.getvalue()
        assert output_path.is_dir()

    monkeypatch.setattr(main, "convert_las_to_3dtiles", record_conversion)
    monkeypatch.setattr(main, "tasks_status", {})

    response = client.post(
        "/api/clouds/upload",
        files={"file": ("sample.LAS", payload.getvalue() + b"x" * extra_bytes)},
    )

    assert response.status_code == expected_status
    if extra_bytes:
        assert "200 МБ" in response.json()["detail"]
        assert list(tmp_path.iterdir()) == []
        assert not main.tasks_status
        assert not converted
    else:
        assert converted == [response.json()["task_id"]]


def test_upload_missing_crs_removes_temporary_file(tmp_path, monkeypatch):
    payload = io.BytesIO()
    laspy.LasData(laspy.LasHeader()).write(payload)
    monkeypatch.setattr(main, "UPLOAD_DIR", tmp_path)

    response = client.post(
        "/api/clouds/upload",
        files={"file": ("missing-crs.las", payload.getvalue())},
    )

    assert response.status_code == 400
    assert "CRS/SRS" in response.json()["detail"]
    assert list(tmp_path.iterdir()) == []


@pytest.fixture
def cloud_storage(tmp_path, monkeypatch):
    uploads = tmp_path / "uploads"
    tilesets = tmp_path / "tilesets"
    uploads.mkdir()
    tilesets.mkdir()
    monkeypatch.setattr(main, "UPLOAD_DIR", uploads)
    monkeypatch.setattr(main, "TILESET_DIR", tilesets)
    monkeypatch.setattr(main, "tasks_status", {})
    mount = next(route for route in app.routes if route.name == "tilesets")
    monkeypatch.setattr(mount, "app", StaticFiles(directory=tilesets))
    return tilesets


@pytest.mark.parametrize("extension", ["las", "laz"], ids=["REQ-02-LAS", "REQ-02-LAZ"])
def test_valid_cloud_converts_and_is_served(extension, cloud_storage, tmp_path):
    """UC-01, UC-02 / REQ-02–05 / TC-01: реальный файл, конвертер и HTTP-выдача."""
    header = laspy.LasHeader(point_format=3, version="1.2")
    header.add_crs(CRS.from_epsg(32645))
    header.offsets = np.array([500_000, 6_200_000, 0])
    points = laspy.LasData(header)
    points.x = np.array([500_000, 500_001, 500_003, 500_007])
    points.y = np.array([6_200_000, 6_200_002, 6_200_007, 6_200_008])
    points.z = np.array([100, 103, 105, 108])
    sample = tmp_path / f"valid.{extension}"
    points.write(sample)

    with sample.open("rb") as file:
        upload = client.post("/api/clouds/upload", files={"file": (sample.name, file)})
    assert upload.status_code == 200
    job = upload.json()
    assert job["status"] == "queued"

    response = client.get(f"/api/clouds/status/{job['task_id']}")
    assert response.status_code == 200
    result = response.json()
    assert result["status"] == "success", result
    assert result["progress"] == 100
    assert result["point_count"] == 4
    assert result["filename"] == sample.name

    manifest_response = client.get(result["tileset_url"])
    assert manifest_response.status_code == 200
    manifest = manifest_response.json()
    assert manifest["asset"]["version"]
    assert manifest["root"]["boundingVolume"]
    output = cloud_storage / job["task_id"]
    tiles = list(output.rglob("*.pnts"))
    assert tiles
    tile_response = client.get(f"/tilesets/{job['task_id']}/{tiles[0].relative_to(output).as_posix()}")
    assert tile_response.status_code == 200
    assert tile_response.content.startswith(b"pnts")


def test_status_progress_and_timeout(cloud_storage, monkeypatch):
    """UC-02 A1 / REQ-05: очередь, прогресс и терминальная ошибка таймаута."""
    task_id = "timeout"
    source = main.UPLOAD_DIR / "source.las"
    output = cloud_storage / task_id
    main.tasks_status[task_id] = {"status": "queued", "tileset_url": None}
    monkeypatch.setattr(main, "time", type("Clock", (), {"monotonic": staticmethod(lambda: 100.0)}))

    path = f"/api/clouds/status/{task_id}"
    assert client.get(path).json()["progress"] == 0

    def time_out(command, **kwargs):
        main.tasks_status[task_id]["started_at"] -= 60
        processing = client.get(path).json()
        assert processing["status"] == "processing"
        assert processing["progress"] == 50
        assert "started_at" not in processing
        assert main.CONVERSION_TIMEOUT_SECONDS == 120
        assert ["--srs_out", "4978"] == command[command.index("--srs_out"):][:2]
        raise subprocess.TimeoutExpired(command, main.CONVERSION_TIMEOUT_SECONDS)

    monkeypatch.setattr(main, "run_converter", time_out)
    main.convert_las_to_3dtiles(task_id, source, output)
    result = client.get(path).json()
    assert result["status"] == "error"
    assert "Превышен таймаут обработки" in result["message"]
    assert result["tileset_url"] is None


def test_worker_without_manifest_does_not_report_success(cloud_storage, monkeypatch):
    """UC-02 / REQ-04: завершение процесса без тайлсета считается ошибкой."""
    task_id = "missing-manifest"
    main.tasks_status[task_id] = {"status": "queued", "tileset_url": None}
    monkeypatch.setattr(main, "run_converter", lambda *args, **kwargs: None)
    main.convert_las_to_3dtiles(task_id, main.UPLOAD_DIR / "source.las", cloud_storage / task_id)
    result = client.get(f"/api/clouds/status/{task_id}").json()
    assert result["status"] == "error"
    assert result["tileset_url"] is None
