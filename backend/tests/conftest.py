from __future__ import annotations

from collections.abc import Iterator
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine

from fixtures.database import initialize_test_database
from ndr import application_settings
from ndr.app import create_app
from ndr.config import Settings
from ndr.storage.engine import create_db_engine
from ndr.storage.migrate import run_migrations


@pytest.fixture(scope="session", autouse=True)
def isolate_saved_settings(tmp_path_factory: pytest.TempPathFactory) -> Iterator[None]:
    """书库路径不会改变启动配置位置，普通用例也不能继承开发机保存的选项。"""
    path = tmp_path_factory.mktemp("settings") / "application-settings.json"
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(application_settings, "settings_path", lambda: path)
        yield


@pytest.fixture()
def tmp_settings(tmp_path: Path) -> Settings:
    """隔离的数据目录，避免测试触碰真实书库。"""

    # 测试绝不触碰真实的系统凭据库：显式使用会话凭据后端。
    return Settings(
        _env_file=None, data_dir=tmp_path / "data",
        credential_backend="session", allow_fake_provider=False,
    )


@pytest.fixture()
def migrated_settings(tmp_settings: Settings, migrated_database_template: Path) -> Settings:
    """已迁移到 head 的隔离数据库配置。"""

    initialize_test_database(tmp_settings, migrated_database_template)
    return tmp_settings


@pytest.fixture(scope="session")
def migrated_database_template(tmp_path_factory: pytest.TempPathFactory) -> Path:
    """One real migration per pytest process; clients never write to this database."""
    settings = Settings(_env_file=None, data_dir=tmp_path_factory.mktemp("migrated-template"),
                        credential_backend="session")
    run_migrations(settings)
    return settings.database_path


@pytest.fixture()
def engine(tmp_settings: Settings) -> Iterator[Engine]:
    db = create_db_engine(tmp_settings)
    try:
        yield db
    finally:
        db.dispose()


@pytest.fixture()
def migrated_engine(migrated_settings: Settings) -> Iterator[Engine]:
    db = create_db_engine(migrated_settings)
    try:
        yield db
    finally:
        db.dispose()


@pytest.fixture()
def client(tmp_settings: Settings) -> Iterator[TestClient]:
    app = create_app(tmp_settings)
    with TestClient(app) as test_client:
        yield test_client


@pytest.fixture()
def migrated_client(migrated_settings: Settings) -> Iterator[TestClient]:
    app = create_app(migrated_settings)
    with TestClient(app) as test_client:
        yield test_client


@pytest.fixture()
def fake_provider_client(
    tmp_settings: Settings, migrated_database_template: Path,
) -> Iterator[TestClient]:
    """只为当前客户端启用离线 FakeProvider，不改变其他夹具的配置。"""

    settings = tmp_settings.model_copy(update={"allow_fake_provider": True})
    initialize_test_database(settings, migrated_database_template)
    with TestClient(create_app(settings)) as test_client:
        yield test_client
