"""书籍、版本、章节、内容节点与资源。"""

from __future__ import annotations

from sqlalchemy import Boolean, ForeignKey, Index, Integer, String, Text, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from ...domain.enums import BookFormat, ContentNodeType, ImportStatus, ReadingMode
from ..base import Base, IdMixin, TimestampMixin, VersionMixin, enum_type


class Book(IdMixin, TimestampMixin, VersionMixin, Base):
    """书籍元数据；导入状态与推理状态分离，阅读位置不触发模型调用。"""

    __tablename__ = "books"
    __table_args__ = (Index("ix_books_created_at_id", "created_at", "id"),)

    title: Mapped[str] = mapped_column(String(512), nullable=False)
    format: Mapped[BookFormat] = mapped_column(
        enum_type(BookFormat, name="book_format"), nullable=False
    )
    source_sha256: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    # 逻辑引用 book_versions.id。SQLite 下与 book_versions 互为引用，SQLAlchemy/Alembic
    # 会报循环依赖且 SQLite 不支持 ADD CONSTRAINT，因此这里不建外键约束。
    active_version_id: Mapped[str | None] = mapped_column(String(36), nullable=True)
    import_status: Mapped[ImportStatus] = mapped_column(
        enum_type(ImportStatus, name="import_status"),
        nullable=False,
        default=ImportStatus.PENDING,
    )
    read_position_cp: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    # 最后阅读位置所属版本（逻辑引用 book_versions.id；与 active_version_id 同理不建外键）。
    read_position_version_id: Mapped[str | None] = mapped_column(String(36), nullable=True)
    # 纯图片章节可能共用同一个字符位置。与位置版本一起校验和更新。
    read_position_chapter_id: Mapped[str | None] = mapped_column(String(36), nullable=True)
    # 阅读模式：initial（初读，只用读到的证据）或 reread（重读，可用后文证据）。
    reading_mode: Mapped[ReadingMode] = mapped_column(
        enum_type(ReadingMode, name="reading_mode"),
        nullable=False,
        default=ReadingMode.INITIAL,
        # server_default 让“已有数据的库升级”不会因 NOT NULL 新列失败。
        server_default=ReadingMode.INITIAL.value,
    )


class BookVersion(IdMixin, TimestampMixin, Base):
    """原文版本：正文不可变。封面等派生展示信息可在重复导入时补齐。"""

    __tablename__ = "book_versions"
    __table_args__ = (
        UniqueConstraint(
            "book_id",
            "canonical_sha256",
            "parser_version",
            "normalization_version",
            name="uq_book_versions_identity",
        ),
    )

    book_id: Mapped[str] = mapped_column(
        ForeignKey("books.id", ondelete="CASCADE"), nullable=False
    )
    source_path: Mapped[str | None] = mapped_column(String(1024), nullable=True)
    encoding: Mapped[str] = mapped_column(String(64), nullable=False)
    parser_version: Mapped[str] = mapped_column(String(64), nullable=False)
    normalization_version: Mapped[str] = mapped_column(String(64), nullable=False)
    canonical_sha256: Mapped[str] = mapped_column(String(64), nullable=False)
    canonical_length_cp: Mapped[int] = mapped_column(Integer, nullable=False)
    # 规范化全文的相对路径（位于数据目录内）；原始文件路径见 source_path。
    canonical_path: Mapped[str | None] = mapped_column(String(1024), nullable=True)
    warnings_json: Mapped[str] = mapped_column(Text, nullable=False, default="[]")
    toc_json: Mapped[str | None] = mapped_column(Text, nullable=True)
    # 同版本 Resource.resource_id 的逻辑引用；通过已加载版本读取，无需单独索引。
    cover_resource_id: Mapped[str | None] = mapped_column(String(128), nullable=True)


class Chapter(IdMixin, TimestampMixin, Base):
    """章节：ordinal 在同一个书籍版本内唯一且按阅读顺序。"""

    __tablename__ = "chapters"
    __table_args__ = (
        UniqueConstraint("book_version_id", "ordinal", name="uq_chapters_book_version_id_ordinal"),
    )

    book_version_id: Mapped[str] = mapped_column(
        ForeignKey("book_versions.id", ondelete="CASCADE"), nullable=False
    )
    ordinal: Mapped[int] = mapped_column(Integer, nullable=False)
    title: Mapped[str | None] = mapped_column(String(512), nullable=True)
    start_cp: Mapped[int] = mapped_column(Integer, nullable=False)
    end_cp: Mapped[int] = mapped_column(Integer, nullable=False)
    source_href: Mapped[str | None] = mapped_column(String(1024), nullable=True)
    dialogue_processed: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    processing_status_override: Mapped[bool | None] = mapped_column(Boolean, nullable=True)


class ContentNode(IdMixin, TimestampMixin, Base):
    """统一文档树节点；非正文节点可以没有正文范围。"""

    __tablename__ = "content_nodes"
    __table_args__ = (
        UniqueConstraint("chapter_id", "node_id", name="uq_content_nodes_chapter_id_node_id"),
        Index("ix_content_nodes_chapter_start_ordinal", "chapter_id", "start_cp", "ordinal"),
    )

    chapter_id: Mapped[str] = mapped_column(
        ForeignKey("chapters.id", ondelete="CASCADE"), nullable=False
    )
    node_id: Mapped[str] = mapped_column(String(128), nullable=False)
    node_type: Mapped[ContentNodeType] = mapped_column(
        enum_type(ContentNodeType, name="content_node_type"), nullable=False
    )
    ordinal: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    tree_json: Mapped[str] = mapped_column(Text, nullable=False)
    start_cp: Mapped[int | None] = mapped_column(Integer, nullable=True)
    end_cp: Mapped[int | None] = mapped_column(Integer, nullable=True)


class Resource(IdMixin, TimestampMixin, Base):
    """登记过的书籍资源；只允许读取书籍目录内的登记项。"""

    __tablename__ = "resources"
    __table_args__ = (
        UniqueConstraint(
            "book_version_id", "resource_id", name="uq_resources_book_version_id_resource_id"
        ),
    )

    book_version_id: Mapped[str] = mapped_column(
        ForeignKey("book_versions.id", ondelete="CASCADE"), nullable=False
    )
    resource_id: Mapped[str] = mapped_column(String(128), nullable=False)
    media_type: Mapped[str] = mapped_column(String(128), nullable=False)
    relative_path: Mapped[str] = mapped_column(String(1024), nullable=False)
    sha256: Mapped[str] = mapped_column(String(64), nullable=False)
